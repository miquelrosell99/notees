#!/usr/bin/env bash
# Install the `notees` CLI from a release bundle.
#
#   curl -fsSL https://raw.githubusercontent.com/miquelrosell99/notees/main/clients/cli/scripts/install.sh | bash
#   curl -fsSL https://raw.githubusercontent.com/miquelrosell99/notees/main/clients/cli/scripts/install.sh | bash -s -- 4.6.0
#
# The CLI lives in the Notees monorepo and releases under `cli-v*` tags (the
# monorepo publishes every component from one repo). The script resolves the
# newest `cli-v*` release, downloads the tag's `cli.mjs` bundle (+ sha256,
# verified before install), places it as `notees.mjs` in the install dir,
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

if [ "$VERSION" = "latest" ]; then
  # The monorepo publishes every component, so /releases/latest no longer
  # resolves to a CLI release — list the newest releases and take the first
  # cli-v* tag (GitHub returns them newest-first). node is already a hard
  # requirement of this installer, so the JSON parse rides on it (no jq).
  resolved="$(
    curl -fsSL "https://api.github.com/repos/$REPO/releases?per_page=100" \
      | node -e '
        let body = "";
        process.stdin.on("data", (chunk) => { body += chunk; });
        process.stdin.on("end", () => {
          const releases = JSON.parse(body);
          // GitHub release-list order is NOT guaranteed (observed shuffled
          // after platform incidents): never take the first cli-v* tag —
          // pick the maximum version instead.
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
  VERSION="$resolved"
fi
[ -n "$VERSION" ] && [ "$VERSION" != "latest" ] || die "could not resolve a release version"

BASE="$RELEASE_BASE/$VERSION"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

log "downloading $VERSION from $BASE"
curl -fsSL "$BASE/cli.mjs" -o "$TMP/cli.mjs" || die "no cli.mjs bundle for $VERSION (release assets missing?)"
curl -fsSL "$BASE/cli.mjs.sha256" -o "$TMP/cli.mjs.sha256" || die "no cli.mjs.sha256 checksum for $VERSION"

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
