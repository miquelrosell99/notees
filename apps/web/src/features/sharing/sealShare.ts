/**
 * Key-in-fragment share publishing.
 *
 * The publisher renders the shared subtree to self-contained HTML, seals it
 * with a FRESH random 256-bit share key, and the server stores ONLY the
 * ciphertext — the key never leaves this device except in the link's
 * `#fragment`. Sealed artifact format (the viewer in apps/server's
 * share-viewer.ts is the other half): random 12-byte IV, blob
 * iv(12) ‖ tag(16) ‖ ct, b64u when carried.
 *
 * Asset tokens render as placeholders in the artifact (the export
 * serializer never embeds bytes) — a sealed share is text-only by
 * construction, so nothing but the rendered subtree can leak.
 */

import { b64uEncode, encryptBytes } from "@notees/protocol";

import { currentMasterKey, ensureSubtreeKeyForRoot, getWorkspaceKeyring } from "../../core/crypto-custody.js";
import { blobBytes } from "../../core/workspace-client/asset-transport.js";
import type { AnyClient } from "../../ui/app/clients.js";
import { exportSubtreeFile, freshSubtreeSurface, type ExportClient } from "../export/exportSubtree.js";
import { createShare, resealShare, type ShareEntry } from "./shareApi.js";
import { encodeShareArtifact, shareArtifactAad, type ShareArtifactContext } from "./shareArtifact.js";

export interface SealedShare {
  entry: ShareEntry;
  /** The full link — server origin + urlPath + `#<b64u key>`. */
  url: string;
  /** The raw 32-byte key (for tests; the modal only needs the URL). */
  keyBytes: Uint8Array;
}

/** Seal one self-contained HTML document; returns the artifact (b64u iv‖tag‖ct) and the key. */
export async function sealShareHtml(
  html: Uint8Array,
  keyBytes: Uint8Array = crypto.getRandomValues(new Uint8Array(32)),
  additionalData?: Uint8Array,
): Promise<{ artifact: string; keyBytes: Uint8Array }> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await crypto.subtle.importKey("raw", keyBytes as BufferSource, "AES-GCM", false, ["encrypt"]);
  const sealed = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: iv as BufferSource, ...(additionalData !== undefined ? { additionalData: additionalData as BufferSource } : {}) },
      key,
      html as BufferSource,
    ),
  );
  // WebCrypto's seal is ct ‖ tag; the artifact layout is iv ‖ tag ‖ ct.
  const ct = sealed.slice(0, sealed.length - 16);
  const tag = sealed.slice(sealed.length - 16);
  const artifact = new Uint8Array(12 + 16 + ct.length);
  artifact.set(iv, 0);
  artifact.set(tag, 12);
  artifact.set(ct, 28);
  return { artifact: b64uEncode(artifact), keyBytes };
}

export async function sealShareArtifact(
  html: Uint8Array,
  context: ShareArtifactContext,
  keyBytes?: Uint8Array,
): Promise<{ artifact: string; keyBytes: Uint8Array }> {
  const sealed = await sealShareHtml(html, keyBytes, shareArtifactAad(context));
  return { artifact: encodeShareArtifact(sealed.artifact, context), keyBytes: sealed.keyBytes };
}

export async function shareArtifactContext(client: ExportClient, nodeUuid: string): Promise<ShareArtifactContext> {
  const root = await client.getNodeFresh(nodeUuid);
  if (root === undefined || !root.isActive) throw new Error("Share root is missing or trashed.");
  return {
    workspaceId: root.workspaceId,
    nodeId: nodeUuid,
    sourceRevision: client.revision,
    sealedAt: Date.now(),
  };
}

/**
 * Render and seal locally before one atomic publish request, then return the
 * `#key` link. `render` is injectable for tests.
 */
export async function publishSealedShare(
  client: ExportClient,
  serverUrl: string,
  token: string,
  nodeUuid: string,
  render: (client: ExportClient, nodeUuid: string) => Promise<Uint8Array> = defaultRender,
  policy: { expiresAt?: number; maxAccesses?: number } = {},
): Promise<SealedShare> {
  const html = await render(client, nodeUuid);
  const context = await shareArtifactContext(client, nodeUuid);
  const { artifact, keyBytes } = await sealShareArtifact(html, context);
  const { share } = await createShare(serverUrl, token, {
    nodeId: nodeUuid,
    artifact,
    sourceRevision: context.sourceRevision,
    sealedAt: context.sealedAt,
    ...(policy.expiresAt !== undefined ? { expiresAt: policy.expiresAt } : {}),
    ...(policy.maxAccesses !== undefined ? { maxAccesses: policy.maxAccesses } : {}),
  });
  return {
    entry: share,
    url: `${serverUrl.replace(/\/$/, "")}${share.urlPath}#${b64uEncode(keyBytes)}`,
    keyBytes,
  };
}

/**
 * Publish a LIVE read-only E2EE share: registers (or reuses) the subtree
 * capability key for `nodeUuid`, binds it in the sealed log via
 * `workspace.capability.set`, seals the `{ v: 1, rootNodeId, html, nodes }`
 * bundle under the subtree key, and atomically mints a `mode: "live"` link
 * whose `#fragment` carries the subtree key. The viewer at `/s/:token`
 * decrypts locally and streams live updates over `/api/shares/:token/events`.
 */
export async function publishLiveShare(
  client: AnyClient,
  serverUrl: string,
  token: string,
  nodeUuid: string,
  render: (client: ExportClient, nodeUuid: string) => Promise<Uint8Array> = defaultRender,
  policy: { expiresAt?: number; maxAccesses?: number } = {},
): Promise<SealedShare> {
  const master = currentMasterKey();
  if (master === null) {
    throw new Error("Live shares need the account master key — sign in with your email and password.");
  }
  const workspaceId = client.getWorkspaceId();
  const { keyId, subtreeKeyBytes } = await ensureSubtreeKeyForRoot(
    serverUrl,
    token,
    workspaceId,
    master,
    nodeUuid,
    { role: "edit" },
  );
  const keyring = getWorkspaceKeyring(workspaceId);
  if (keyring !== null) await client.updateWorkspaceKeyring(keyring);
  await client.setWorkspaceCapability(keyId, nodeUuid, "edit");
  await client.sync();

  const [html, nodes] = await Promise.all([
    render(client, nodeUuid),
    collectLiveBundleNodes(client, nodeUuid),
  ]);
  const bundle = JSON.stringify({
    v: 1,
    rootNodeId: nodeUuid,
    html: new TextDecoder().decode(html),
    nodes,
  });
  const sealedBytes = await encryptBytes(
    await crypto.subtle.importKey("raw", subtreeKeyBytes as BufferSource, "AES-GCM", false, ["encrypt"]),
    new TextEncoder().encode(bundle),
  );
  const { share } = await createShare(serverUrl, token, {
    nodeId: nodeUuid,
    artifact: b64uEncode(sealedBytes),
    mode: "live",
    keyId,
    ...(policy.expiresAt !== undefined ? { expiresAt: policy.expiresAt } : {}),
    ...(policy.maxAccesses !== undefined ? { maxAccesses: policy.maxAccesses } : {}),
  });
  return {
    entry: share,
    url: `${serverUrl.replace(/\/$/, "")}${share.urlPath}#${b64uEncode(subtreeKeyBytes)}`,
    keyBytes: subtreeKeyBytes,
  };
}

interface LiveBundleNode {
  id: string;
  parentId: string | null;
  contentAst: unknown;
  isEmbedded: boolean;
  isClass: boolean;
  isActive: boolean;
  listStyle: string | null;
  position: string;
}

function collectLiveBundleNodes(client: AnyClient, rootNodeId: string): LiveBundleNode[] {
  const out: LiveBundleNode[] = [];
  const walk = (id: string, position: string): void => {
    const node = client.getNode(id);
    if (node === undefined || out.some((n) => n.id === id)) return;
    out.push({
      id: node.id,
      parentId: node.parentId,
      contentAst: node.contentAst,
      isEmbedded: node.isEmbedded,
      isClass: node.isClass,
      isActive: node.isActive,
      listStyle: node.listStyle,
      position,
    });
    const children = client.getChildren(id);
    for (let i = 0; i < children.length; i += 1) {
      walk(children[i]!.id, String(i).padStart(6, "0"));
    }
  };
  walk(rootNodeId, "000000");
  return out;
}

export async function renderShareHtml(client: ExportClient, nodeUuid: string): Promise<Uint8Array> {
  const root = await client.getNodeFresh(nodeUuid);
  if (root === undefined || !root.isActive) throw new Error("Share root is missing or trashed.");
  if (root.isClass) throw new Error("Classes are not shareable — share a page or a block.");
  const surface = await freshSubtreeSurface(client, [nodeUuid]);
  const exported = await exportSubtreeFile(surface, nodeUuid, {
    format: "html",
    refAccessGate: (id) => surface.subtreeNodeIds.has(id),
  });
  return blobBytes(exported.blob);
}

async function defaultRender(client: ExportClient, nodeUuid: string): Promise<Uint8Array> {
  return renderShareHtml(client, nodeUuid);
}

/**
 * The sealed-only migration's client half: re-render the live subtree,
 * seal a REPLACEMENT artifact, and rotate the share — the server mints the
 * replacement link and revokes the legacy plaintext predecessor (the server
 * never reseals content itself). Returns the full `#key` URL of the
 * replacement — shown once, like any mint.
 */
export async function resealLegacyShare(
  client: ExportClient,
  serverUrl: string,
  token: string,
  nodeUuid: string,
  shareId: string,
  render: (client: ExportClient, nodeUuid: string) => Promise<Uint8Array> = defaultRender,
): Promise<{ url: string; replacementId: string }> {
  const html = await render(client, nodeUuid);
  const context = await shareArtifactContext(client, nodeUuid);
  const { artifact, keyBytes } = await sealShareArtifact(html, context);
  const { share } = await resealShare(serverUrl, token, shareId, artifact, undefined, context);
  return {
    url: `${serverUrl.replace(/\/$/, "")}${share.urlPath}#${b64uEncode(keyBytes)}`,
    replacementId: share.id,
  };
}
