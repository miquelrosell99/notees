/**
 * Live read-only E2EE share viewer (envelope v4 subtree capability links).
 *
 * Unlike the snapshot viewer (a single sealed HTML artifact), a LIVE share
 * carries:
 *   - `artifact`: a sealed JSON bundle `{ v: 1, rootNodeId, html, nodes }`
 *     encrypted under the subtree key (`iv(12) ‖ tag(16) ‖ ct`, AES-256-GCM,
 *     no AAD — `encryptBytes` in packages/protocol/src/crypto.ts);
 *   - `keyId`: the clear subtree routing id (`b64u(SHA-256(key))[0..32]`);
 *   - `artifactSeq`: the relay seq watermark the bundle's render covers.
 *
 * The decryption key travels ONLY in the URL `#fragment` — it never reaches
 * any route, log, or Referer header. The viewer renders the bundle's initial
 * HTML immediately, pages `/api/shares/:token/catch-up` (which serves ONLY
 * envelopes stamped with this `keyId`), then subscribes to the read-only SSE
 * stream `/api/shares/:token/events`. Every incoming envelope is opened
 * locally with AES-256-GCM (AAD `${id}.${workspaceId}.${keyEpoch}.${keyId}`),
 * checked against the shared subtree closure, and re-rendered in place.
 * Revocation or key rotation stops new updates on the next request.
 */

export interface LiveShareViewerInput {
  token: string;
  workspaceId: string;
  keyId: string;
  artifact: string;
  artifactSeq: number;
}

export function renderLiveShareViewer(input: LiveShareViewerInput): string {
  const config = JSON.stringify({
    token: input.token,
    workspaceId: input.workspaceId,
    keyId: input.keyId,
    artifact: input.artifact,
    artifactSeq: input.artifactSeq,
  }).replace(/</g, "\\u003c");

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Shared page · Live</title>
<style>
  :root { color-scheme: light; }
  html, body { margin: 0; padding: 0; height: 100%; background: #ffffff; }
  #view { display: block; width: 100%; height: 100%; border: 0; }
  #err { display: none; max-width: 34rem; margin: 16vh auto 0; padding: 0 1.5rem;
         font: 400 0.9375rem/1.6 system-ui, sans-serif; color: #444; }
  #err h1 { font-size: 1.1rem; margin: 0 0 0.5rem; color: #222; }
  #badge { position: fixed; right: 0.85rem; bottom: 0.85rem; z-index: 2;
           font: 500 0.72rem/1.4 system-ui, sans-serif; color: #2e5e46;
           background: rgba(255,255,255,0.92); border: 1px solid rgba(46,94,70,0.22);
           border-radius: 999px; padding: 0.2rem 0.65rem; pointer-events: none;
           box-shadow: 0 1px 4px rgba(0,0,0,0.06); }
  #badge[data-state="off"] { color: #777; border-color: rgba(0,0,0,0.14); }
</style>
</head>
<body>
<div id="err" role="alert"><h1>Couldn't open this live share</h1><p id="errmsg"></p></div>
<iframe id="view" title="Shared page (live)" sandbox=""></iframe>
<div id="badge" data-state="connecting">Connecting…</div>
<script>
(function () {
  "use strict";
  var CFG = ${config};
  var err = document.getElementById("err");
  var errmsg = document.getElementById("errmsg");
  var view = document.getElementById("view");
  var badge = document.getElementById("badge");
  var nodes = new Map();
  var seen = new Set();
  var rootNodeId = null;
  var source = null;

  function fail(message) {
    if (source !== null) source.close();
    view.style.display = "none";
    badge.style.display = "none";
    errmsg.textContent = message;
    err.style.display = "block";
    document.title = "Share unavailable";
  }

  function setBadge(text, off) {
    badge.textContent = text;
    badge.setAttribute("data-state", off ? "off" : "live");
  }

  function b64uDecode(text) {
    var padded = text.replace(/-/g, "+").replace(/_/g, "/");
    var binary = atob(padded + "=".repeat((4 - (padded.length % 4)) % 4));
    var bytes = new Uint8Array(binary.length);
    for (var i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }

  function escapeHtml(value) {
    return String(value == null ? "" : value)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }

  function renderInline(tokens) {
    if (!Array.isArray(tokens)) return "";
    var out = "";
    for (var i = 0; i < tokens.length; i++) {
      var t = tokens[i];
      if (!t || typeof t !== "object") continue;
      var inner = t.children ? renderInline(t.children) : escapeHtml(t.text || t.label || "");
      var marks = Array.isArray(t.marks) ? t.marks : [];
      for (var m = 0; m < marks.length; m++) {
        var mark = marks[m];
        var kind = typeof mark === "string" ? mark : mark && mark.type;
        if (kind === "bold" || kind === "strong") inner = "<strong>" + inner + "</strong>";
        else if (kind === "italic" || kind === "em") inner = "<em>" + inner + "</em>";
        else if (kind === "code") inner = "<code>" + inner + "</code>";
        else if (kind === "strike" || kind === "strikethrough") inner = "<s>" + inner + "</s>";
        else if (kind === "underline") inner = "<u>" + inner + "</u>";
        else if (kind === "link" && mark && typeof mark.href === "string" && /^https?:\\/\\//i.test(mark.href)) {
          inner = "<a href=\\"" + escapeHtml(mark.href) + "\\" rel=\\"noopener noreferrer nofollow\\" target=\\"_blank\\">" + inner + "</a>";
        }
      }
      if (t.type === "mention" || t.type === "class_link" || t.type === "embed_ref") {
        out += "<span style=\\"color:#2e5e46;font-weight:500\\">" + (inner || "@page") + "</span>";
      } else if (t.type === "hard_break" || t.type === "br") {
        out += "<br>";
      } else {
        out += inner;
      }
    }
    return out;
  }

  function renderBlocks(list) {
    var out = "";
    for (var i = 0; i < list.length; i++) {
      var n = list[i];
      var text = renderInline(n.contentAst);
      var style = n.listStyle === "numbered" ? "list-style-type:decimal" :
                  n.listStyle === "alpha" ? "list-style-type:lower-alpha" :
                  n.listStyle === "roman" ? "list-style-type:lower-roman" : "";
      if (n.isEmbedded === false) {
        out += "<h2 style=\\"font-size:1.05rem;margin:0.9em 0 0.35em\\">" + (text || "<em>Untitled</em>") + "</h2>";
      } else {
        out += "<div style=\\"margin:0.2em 0\\">• " + text + "</div>";
      }
      var kids = childrenOf(n.id);
      if (kids.length > 0) {
        out += "<div style=\\"margin-left:1.1rem;border-left:1px solid #eee;padding-left:0.65rem\\">" +
               renderBlocks(kids) + "</div>";
      }
    }
    return out;
  }

  function childrenOf(parentId) {
    var out = [];
    nodes.forEach(function (n) {
      if (n.parentId === parentId && n.isActive !== false) out.push(n);
    });
    out.sort(function (a, b) {
      return String(a.position || "").localeCompare(String(b.position || "")) || a.id.localeCompare(b.id);
    });
    return out;
  }

  function inSubtree(id) {
    var cur = id;
    for (var hops = 0; cur && hops < 64; hops++) {
      if (cur === rootNodeId) return true;
      var n = nodes.get(cur);
      cur = n ? n.parentId : null;
    }
    return false;
  }

  var LIVE_CSS = "body{font:400 15px/1.65 system-ui,-apple-system,sans-serif;color:#1c1a16;max-width:46rem;margin:0 auto;padding:2rem 1.25rem;}code{background:#f4f2ee;padding:0.08em 0.3em;border-radius:4px;font-size:0.9em;}a{color:#2e5e46;}";

  function paint() {
    var doc = view.contentDocument;
    if (!doc) return;
    var scrollY = view.contentWindow ? view.contentWindow.scrollY : 0;
    var root = nodes.get(rootNodeId);
    var bodyHtml = renderBlocks(root ? [root] : childrenOf(null));
    doc.open();
    doc.write("<!doctype html><html><head><meta charset=\\"utf-8\\"><style>" + LIVE_CSS + "</style></head><body>" + bodyHtml + "</body></html>");
    doc.close();
    if (view.contentWindow) view.contentWindow.scrollTo(0, scrollY);
  }

  function applyEnvelope(env, plain) {
    if (env.keyId !== CFG.keyId) return false;
    var p = plain.payload || {};
    var op = plain.opType;
    var changed = false;
    if (op === "object.create" && typeof p.objectId === "string") {
      if (p.parentId !== rootNodeId && !inSubtree(p.parentId)) return false;
      var existing = nodes.get(p.objectId);
      if (existing && existing.hlc && existing.hlc > plain.hlc.physical) return false;
      nodes.set(p.objectId, {
        id: p.objectId,
        parentId: typeof p.parentId === "string" ? p.parentId : null,
        contentAst: Array.isArray(p.contentAst) ? p.contentAst : [],
        isEmbedded: p.isEmbedded !== false,
        isActive: p.active !== false,
        listStyle: typeof p.listStyle === "string" ? p.listStyle : null,
        position: typeof p.position === "string" ? p.position : "",
        hlc: plain.hlc.physical
      });
      changed = true;
    } else if (op === "object.update" && typeof p.objectId === "string" && nodes.has(p.objectId)) {
      if (!inSubtree(p.objectId)) return false;
      var cur = nodes.get(p.objectId);
      if (cur.hlc && cur.hlc > plain.hlc.physical) return false;
      if ("contentAst" in p) cur.contentAst = Array.isArray(p.contentAst) ? p.contentAst : [];
      if ("isEmbedded" in p) cur.isEmbedded = p.isEmbedded !== false;
      if ("active" in p) cur.isActive = p.active !== false;
      if ("listStyle" in p) cur.listStyle = typeof p.listStyle === "string" ? p.listStyle : null;
      if (typeof p.parentId === "string" && inSubtree(p.parentId)) cur.parentId = p.parentId;
      cur.hlc = plain.hlc.physical;
      changed = true;
    } else if (op === "object.move" && typeof p.objectId === "string" && nodes.has(p.objectId)) {
      if (!inSubtree(p.objectId) || !inSubtree(p.parentId)) return false;
      nodes.get(p.objectId).parentId = p.parentId;
      changed = true;
    } else if (op === "object.delete" && typeof p.objectId === "string") {
      if (!inSubtree(p.objectId)) return false;
      if (p.permanent === true) nodes.delete(p.objectId);
      else if (nodes.has(p.objectId)) nodes.get(p.objectId).isActive = false;
      changed = true;
    } else if (op === "object.restore" && typeof p.objectId === "string" && nodes.has(p.objectId)) {
      if (!inSubtree(p.objectId)) return false;
      nodes.get(p.objectId).isActive = true;
      changed = true;
    }
    return changed;
  }

  async function openEnvelope(key, env) {
    if (seen.has(env.id)) return false;
    seen.add(env.id);
    var aad = env.id + "." + env.workspaceId + "." + (env.keyEpoch || 0) + "." + (env.keyId || "");
    var iv = b64uDecode(env.payload.$e.iv);
    var raw = b64uDecode(env.payload.$e.ct);
    var tag = raw.slice(0, 16);
    var ct = raw.slice(16);
    var sealed = new Uint8Array(ct.length + 16);
    sealed.set(ct, 0);
    sealed.set(tag, ct.length);
    var plainBuf = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: iv, additionalData: new TextEncoder().encode(aad) },
      key,
      sealed
    );
    var plain = JSON.parse(new TextDecoder().decode(plainBuf));
    return applyEnvelope(env, plain);
  }

  async function catchUp(key) {
    var after = CFG.artifactSeq || 0;
    for (;;) {
      var res = await fetch("/api/shares/" + encodeURIComponent(CFG.token) + "/catch-up", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ afterSeq: after, limit: 1000 })
      });
      if (res.status === 404) throw new Error("revoked");
      if (!res.ok) throw new Error("catch-up failed (" + res.status + ")");
      var page = await res.json();
      var dirty = false;
      for (var i = 0; i < page.envelopes.length; i++) {
        if (await openEnvelope(key, page.envelopes[i])) dirty = true;
      }
      if (dirty) paint();
      if (!page.hasMore || page.nextAfterSeq === null || page.nextAfterSeq <= after) break;
      after = page.nextAfterSeq;
    }
  }

  function subscribeLive(key) {
    source = new EventSource("/api/shares/" + encodeURIComponent(CFG.token) + "/events");
    source.addEventListener("ops", function (event) {
      var frame;
      try { frame = JSON.parse(event.data); } catch (_) { return; }
      var list = Array.isArray(frame.envelopes) ? frame.envelopes : [];
      (async function () {
        var dirty = false;
        for (var i = 0; i < list.length; i++) {
          try {
            if (await openEnvelope(key, list[i])) dirty = true;
          } catch (_) { /* one undecryptable frame never kills the stream */ }
        }
        if (dirty) {
          paint();
          setBadge("Live · updated " + new Date().toLocaleTimeString(), false);
        }
      })();
    });
    source.onopen = function () { setBadge("Live · connected", false); };
    source.onerror = function () { setBadge("Reconnecting…", true); };
  }

  async function main() {
    var keyText = location.hash.replace(/^#/, "");
    if (keyText === "") {
      return fail("This link is missing its key — the part after the # was dropped when it was copied. Ask the sender for the full link.");
    }
    try {
      var keyBytes = b64uDecode(keyText);
      if (keyBytes.length !== 32) throw new Error("bad key length");
      var key = await crypto.subtle.importKey("raw", keyBytes, "AES-GCM", false, ["decrypt"]);
      var raw = b64uDecode(CFG.artifact);
      var iv = raw.slice(0, 12);
      var tag = raw.slice(12, 28);
      var ct = raw.slice(28);
      var sealed = new Uint8Array(ct.length + 16);
      sealed.set(ct, 0);
      sealed.set(tag, ct.length);
      var plainBuf = await crypto.subtle.decrypt({ name: "AES-GCM", iv: iv }, key, sealed);
      var bundle = JSON.parse(new TextDecoder().decode(plainBuf));
      if (bundle.v !== 1 || !Array.isArray(bundle.nodes)) throw new Error("unsupported bundle");
      rootNodeId = bundle.rootNodeId;
      for (var i = 0; i < bundle.nodes.length; i++) nodes.set(bundle.nodes[i].id, bundle.nodes[i]);
      view.srcdoc = bundle.html;
      await catchUp(key);
      subscribeLive(key);
    } catch (e) {
      if (e && e.message === "revoked") {
        fail("This share link has been revoked or has expired.");
      } else {
        fail("The key in this link doesn't match this share, or the content could not be decrypted.");
      }
    }
  }

  main();
})();
</script>
</body>
</html>`;
}
