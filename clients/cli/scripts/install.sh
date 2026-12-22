#!/usr/bin/env bash
# Install the `notees` CLI from a release bundle.
#
#   curl -fsSL https://raw.githubusercontent.com/miquelrosell99/notees/main/clients/cli/scripts/install.sh | bash
#   curl -fsSL https://raw.githubusercontent.com/miquelrosell99/notees/main/clients/cli/scripts/install.sh | bash -s -- 4.6.0
#
# The CLI lives in the Notees monorepo and releases under `cli-v*` tags (the
# monorepo publishes every component from one repo). The script resolves the
# stable release (the signed release index on the repo's releases branch
# first, the releases API as fallback), downloads the tag's `cli.mjs` bundle,
# verifies its sha256 + minisign release signature, places it as `notees.mjs`
# in the install dir,
# and symlinks `notees` next to it. It also always writes a `notees.cmd`
# shim next to it so cmd/PowerShell can invoke the CLI on Windows (a
# unix-shebang extensionless script is not executable there). Requires bash,
# curl, and node (>= 22) on PATH.
#
# Since the local-first rewrite the bundle needs the NATIVE better-sqlite3
# module at runtime (the per-workspace derived store) — it cannot be bundled.
# The installer provisions it into a `node_modules` beside `notees.mjs` with
# npm (a prebuilt binary is fetched for the host platform; no build toolchain
# needed). Set NOTEES_SKIP_SQLITE=1 to skip (only safe when something else
# already provides the module).
#
# Flags:
#   --add-to-path       ensure the install dir is on PATH (default on Windows)
#   --no-add-to-path    skip the Windows user-PATH update
#
# Env overrides:
#   NOTEES_INSTALL_DIR    where `notees` lands (default: ~/.local/bin)
#   NOTEES_VERSION        release to install when no argument is given
#   NOTEES_RELEASE_BASE   download base (default: this repo's GitHub releases;
#                         override for mirrors or file-based testing)
#   NOTEES_RELEASE_INDEX  release-manifest URL (default: the releases branch)
#   NOTEES_RELEASE_API    releases-list fallback URL (default: the GitHub API)
set -euo pipefail

REPO="miquelrosell99/notees"

log() { printf 'notees-install: %s\n' "$*" >&2; }
die() { log "$*"; exit 1; }

ADD_TO_PATH="auto"
VERSION_ARG=""
for arg in "$@"; do
  case "$arg" in
    --add-to-path) ADD_TO_PATH="yes" ;;
    --no-add-to-path) ADD_TO_PATH="no" ;;
    *) [ -z "$VERSION_ARG" ] && VERSION_ARG="$arg" || die "unexpected argument: $arg" ;;
  esac
done

VERSION="${VERSION_ARG:-${NOTEES_VERSION:-latest}}"
case "$VERSION" in
  latest) ;;
  cli-v*) ;;
  v*) VERSION="cli-$VERSION" ;;
  *) VERSION="cli-v$VERSION" ;;
esac

INSTALL_DIR="${NOTEES_INSTALL_DIR:-$HOME/.local/bin}"
RELEASE_BASE="${NOTEES_RELEASE_BASE:-https://github.com/$REPO/releases/download}"

command -v curl >/dev/null 2>&1 || die "curl is required on PATH"
command -v node >/dev/null 2>&1 || die "node (>= 22) is required on PATH"
node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 22 ? 0 : 1)' \
  || die "node >= 22 is required (found $(node --version))"

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

if [ "$VERSION" = "latest" ]; then
  # Manifest-first: the signed release index on the orphan releases branch is
  # the authority for what the stable channel names; the releases API is only
  # the fallback for when the manifest is unreachable or invalid. A manifest
  # that lags the API still names a real signed release — the checksum and
  # signature checks below gate the install, not the resolution source. node
  # is already a hard requirement of this installer, so the JSON parse rides
  # on it (no jq).
  RELEASE_INDEX_URL="${NOTEES_RELEASE_INDEX:-https://raw.githubusercontent.com/$REPO/releases/release-index.json}"
  resolved=""
  manifest_json=""
  if manifest_json="$(curl -fsSL --max-time 10 "$RELEASE_INDEX_URL" 2>/dev/null)"; then
    resolved="$(printf '%s' "$manifest_json" | NOTEES_MANIFEST_DIR="$TMP" node -e '
      let body = "";
      process.stdin.on("data", (chunk) => { body += chunk; });
      process.stdin.on("end", () => {
        try {
          const fs = require("node:fs");
          const idx = JSON.parse(body);
          const stable = idx && typeof idx === "object" && idx.schema === 1
            && idx.components && idx.components.cli ? idx.components.cli.stable : null;
          const tag = stable ? stable.tag : null;
          if (typeof tag !== "string" || !/^cli-v\d+\.\d+\.\d+$/.test(tag)) process.exit(1);
          const dir = process.env.NOTEES_MANIFEST_DIR || "";
          const sha = stable.sha256;
          if (dir && typeof sha === "string" && /^[0-9a-fA-F]{64}$/.test(sha)) {
            fs.writeFileSync(dir + "/manifest.sha256", sha.toLowerCase() + "  cli.mjs\n");
          }
          const sig = stable.signature;
          if (dir && typeof sig === "string" && sig.indexOf("untrusted comment: ") === 0) {
            fs.writeFileSync(dir + "/manifest.minisign", sig.endsWith("\n") ? sig : sig + "\n");
          }
          process.stdout.write(tag);
        } catch { process.exit(1); }
      });
      process.stdin.on("error", () => process.exit(1));
    ')" || resolved=""
  fi
  if [ -z "$resolved" ]; then
    # The monorepo publishes every component, so /releases/latest no longer
    # resolves to a CLI release — list the releases and pick the maximum
    # cli-v* version. GitHub release-list order is NOT guaranteed (observed
    # shuffled after platform incidents): never take the first cli-v* tag.
    resolved="$(
      curl -fsSL "${NOTEES_RELEASE_API:-https://api.github.com/repos/$REPO/releases?per_page=100}" \
        | node -e '
          let body = "";
          process.stdin.on("data", (chunk) => { body += chunk; });
          process.stdin.on("end", () => {
            const releases = JSON.parse(body);
            let best = null;
            let bestParts = null;
            for (const release of Array.isArray(releases) ? releases : []) {
              const m = /^cli-v(\d+)\.(\d+)\.(\d+)$/.exec(release.tag_name ?? "");
              if (m === null) continue;
              const parts = [Number(m[1]), Number(m[2]), Number(m[3])];
              if (
                bestParts === null ||
                parts[0] > bestParts[0] ||
                (parts[0] === bestParts[0] && parts[1] > bestParts[1]) ||
                (parts[0] === bestParts[0] && parts[1] === bestParts[1] && parts[2] > bestParts[2])
              ) {
                best = release.tag_name;
                bestParts = parts;
              }
            }
            if (best === null) process.exit(1);
            process.stdout.write(best);
          });
          process.stdin.on("error", () => process.exit(1));
        '
    )" || die "cannot resolve the latest CLI release (network or repo unreachable)"
  fi
  VERSION="$resolved"
fi
[ -n "$VERSION" ] && [ "$VERSION" != "latest" ] || die "could not resolve a release version"

BASE="$RELEASE_BASE/$VERSION"

log "downloading $VERSION from $BASE"
curl -fsSL "$BASE/cli.mjs" -o "$TMP/cli.mjs" || die "no cli.mjs bundle for $VERSION (release assets missing?)"

# Sidecars: prefer the ones the signed manifest carried (resolution stashed
# them in TMP) over the per-release asset files — the manifest signature
# chain is what makes them trustworthy. Fall back to the assets when the
# manifest was unreachable, invalid, or from before inline sidecars.
if [ -s "$TMP/manifest.sha256" ]; then
  cp "$TMP/manifest.sha256" "$TMP/cli.mjs.sha256"
else
  curl -fsSL "$BASE/cli.mjs.sha256" -o "$TMP/cli.mjs.sha256" || die "no cli.mjs.sha256 checksum for $VERSION"
fi

# Authenticity: verify the minisign-compatible release signature against the
# embedded release key (the checksum alone only catches corruption). A release
# predating signing has no .minisign asset — warn and proceed on checksum.
if [ -s "$TMP/manifest.minisign" ]; then
  cp "$TMP/manifest.minisign" "$TMP/cli.mjs.minisign"
else
  curl -fsSL "$BASE/cli.mjs.minisign" -o "$TMP/cli.mjs.minisign" 2>/dev/null || true
fi
if [ -s "$TMP/cli.mjs.minisign" ]; then
  NOTEES_VERIFY_BUNDLE="$TMP/cli.mjs" NOTEES_VERIFY_SIG="$TMP/cli.mjs.minisign" \
    NOTEES_VERIFY_PUBKEY="${NOTEES_RELEASE_PUBKEY:-BLz6HNTwOjoUrk+LDqWpy5YX1lpZMzMAoysgwu3LdeA=}" \
    node -e '
      const { createHash, createPublicKey, verify } = require("node:crypto");
      const fs = require("node:fs");
      try {
        const file = fs.readFileSync(process.env.NOTEES_VERIFY_BUNDLE);
        const lines = fs.readFileSync(process.env.NOTEES_VERIFY_SIG, "utf8").split("\n").filter((l) => l !== "");
        if (lines.length !== 4) throw new Error("malformed signature shape");
        const blob = Buffer.from(lines[1], "base64");
        const globalBlob = Buffer.from(lines[3], "base64");
        if (blob.length !== 74 || globalBlob.length !== 74) throw new Error("malformed signature blob");
        const rawPub = Buffer.from(process.env.NOTEES_VERIFY_PUBKEY, "base64");
        if (rawPub.length !== 32) throw new Error("release key is not a raw ed25519 key");
        const keynum = createHash("sha256").update(rawPub).digest().subarray(0, 8);
        if (!blob.subarray(2, 10).equals(keynum)) throw new Error("signature keynum mismatch");
        const pub = createPublicKey({ key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), rawPub]), format: "der", type: "spki" });
        const sig = blob.subarray(10, 74);
        const trusted = lines[2].slice("trusted comment: ".length);
        if (!verify(null, Buffer.concat([sig, Buffer.from(trusted, "utf8")]), pub, globalBlob.subarray(10, 74))) throw new Error("global signature mismatch");
        if (!verify(null, file, pub, sig)) throw new Error("signature does not match the bundle");
      } catch (error) {
        console.error("release signature verification FAILED: " + (error && error.message ? error.message : String(error)) + " — refusing to install");
        process.exit(1);
      }
    ' || die "refusing to install $VERSION (see the signature error above)"
  log "release signature verified (embedded release key)"
else
  log "warning: $VERSION has no release signature (pre-signing release) — verified by checksum only"
fi

if command -v sha256sum >/dev/null 2>&1; then
  (cd "$TMP" && sha256sum -c cli.mjs.sha256 >/dev/null) || die "checksum mismatch for cli.mjs — refusing to install"
else
  (cd "$TMP" && shasum -a 256 -c cli.mjs.sha256 >/dev/null) || die "checksum mismatch for cli.mjs — refusing to install"
fi

mkdir -p "$INSTALL_DIR"
if ! cp "$TMP/cli.mjs" "$INSTALL_DIR/notees.mjs" 2>/dev/null; then
  die "cannot write to $INSTALL_DIR (permission? set NOTEES_INSTALL_DIR)"
fi
chmod 0755 "$INSTALL_DIR/notees.mjs"
ln -sfn "notees.mjs" "$INSTALL_DIR/notees"

# cmd/PowerShell cannot execute the extensionless `notees` (a unix-shebang
# script), so always emit a `notees.cmd` shim next to it — one small extra
# file on unix, and no platform detection to get wrong. `node` is already a
# hard requirement of this installer, so the shim adds no dependency.
cat > "$INSTALL_DIR/notees.cmd" <<'EOF'
@echo off
node "%~dp0notees.mjs" %*
EOF

# better-sqlite3 (native, runtime-required since the local-first rewrite):
# provision it beside the bundle unless the caller opted out or it already
# resolves from here. npm fetches a prebuilt binary for the host platform —
# no build toolchain needed.
if [ "${NOTEES_SKIP_SQLITE:-0}" != "1" ]; then
  if (cd "$INSTALL_DIR" && node -e 'require("better-sqlite3")' 2>/dev/null); then
    log "better-sqlite3 already provisioned beside the bundle — skipping"
  else
    command -v npm >/dev/null 2>&1 || die "npm is required to provision better-sqlite3 (or set NOTEES_SKIP_SQLITE=1 when it resolves already)"
    log "installing better-sqlite3 into $INSTALL_DIR/node_modules (native prebuilt)"
    (cd "$INSTALL_DIR" && npm install --no-save --no-fund --no-audit --omit=dev better-sqlite3@12) \
      || die "better-sqlite3 provisioning failed (network? set NOTEES_SKIP_SQLITE=1 if provided otherwise)"
  fi
fi

# Sanity: the installed symlink must answer --version with a version string
# (a bare exit-code check is not enough — a silently no-op'ing binary also
# exits 0).
installed_version="$("$INSTALL_DIR/notees" --version 2>/dev/null || true)"
case "$installed_version" in
  [0-9]*.[0-9]*.[0-9]*) ;;
  *) die "installed binary failed to run — check node >= 22" ;;
esac

# Add the install dir to the user PATH: automatic on Windows (Git Bash/MSYS/
# Cygwin) where ~/.local/bin is not on PATH by default, or on demand with
# --add-to-path. Idempotent (case-insensitive, trailing-slash tolerant).
HOST_OS="${NOTEES_INSTALL_OS:-$(uname -s)}"
case "$HOST_OS" in
  MINGW*|MSYS*|CYGWIN*) IS_WINDOWS=1 ;;
  *) IS_WINDOWS=0 ;;
esac

if [ "$ADD_TO_PATH" != "no" ] && { [ "$IS_WINDOWS" = "1" ] || [ "$ADD_TO_PATH" = "yes" ]; }; then
  if [ "$IS_WINDOWS" = "1" ]; then
    if command -v cygpath >/dev/null 2>&1; then
      WIN_INSTALL_DIR="$(cygpath -w "$INSTALL_DIR")"
    else
      WIN_INSTALL_DIR="$INSTALL_DIR"
    fi
    PS_BIN="${NOTEES_POWERSHELL:-}"
    if [ -z "$PS_BIN" ]; then
      if command -v powershell.exe >/dev/null 2>&1; then PS_BIN="powershell.exe"
      elif command -v pwsh.exe >/dev/null 2>&1; then PS_BIN="pwsh.exe"
      fi
    fi
    if [ -n "$PS_BIN" ]; then
      PATH_RESULT="$("$PS_BIN" -NoProfile -NonInteractive -Command '
        param([string]$Dir)
        $current = [Environment]::GetEnvironmentVariable("Path", "User")
        $entries = @($current -split ";" | ForEach-Object { $_.Trim().TrimEnd("\\", "/") } | Where-Object { $_ -ne "" })
        $target = $Dir.Trim().TrimEnd("\\", "/")
        if ($entries | Where-Object { $_.Equals($target, [StringComparison]::OrdinalIgnoreCase) }) {
          Write-Output "already-present"
        } else {
          $updated = if ($entries.Count -eq 0) { $target } else { ($entries -join ";") + ";" + $target }
          [Environment]::SetEnvironmentVariable("Path", $updated, "User")
          Write-Output "added"
        }
      ' -Dir "$WIN_INSTALL_DIR" 2>/dev/null || true)"
      case "$PATH_RESULT" in
        added) log "added $WIN_INSTALL_DIR to the user PATH (open a new terminal for it to take effect)" ;;
        already-present) log "$WIN_INSTALL_DIR is already on the user PATH" ;;
        *) log "could not update the user PATH automatically — add $WIN_INSTALL_DIR to your user PATH manually" ;;
      esac
    else
      log "PowerShell not found on PATH — add $WIN_INSTALL_DIR to your user PATH manually"
    fi
  elif ! case ":$PATH:" in *":$INSTALL_DIR:"*) true ;; *) false ;; esac; then
    log "add $INSTALL_DIR to your PATH (e.g. export PATH=\"$INSTALL_DIR:\$PATH\" in your shell profile)"
  fi
else
  log "make sure $INSTALL_DIR is on PATH"
fi

log "installed notees $VERSION into $INSTALL_DIR (notees -> notees.mjs, + notees.cmd for cmd/PowerShell)"
