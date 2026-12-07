#!/usr/bin/env bash
# Visual-audit capture loop for integration_test/visual_audit_test.dart.
#
# Watches /tmp/notees-visual-audit/ready/<name> (content: optional "<w>x<h>"
# size spec, empty = keep), floats the Notees window, applies the size,
# screenshots the WINDOW (not the screen) into captures/<name>.png, then moves
# the marker to done/<name> so the test proceeds. Times out after 15 min.
#
# Usage: capture-loop.sh [output-dir]
set -uo pipefail

DIR=/tmp/notees-visual-audit
OUT="${1:-$(dirname "$0")/captures}"
mkdir -p "$OUT" "$DIR/ready" "$DIR/done"
rm -f "$DIR/ready/"* "$DIR/done/"* "$DIR/stop" 2>/dev/null || true

find_window() {
  niri msg windows 2>/dev/null | python3 -c '
import re, sys
text = sys.stdin.read()
for block in text.split("Window ID ")[1:]:
    lines = block.splitlines()
    if not lines:
        continue
    win_id = lines[0].split(":")[0].strip()
    for line in lines:
        if "App ID:" in line:
            app = line.split("App ID:")[1].strip().strip("\"")
            if app == "com.notees.notees":
                print(win_id)
                sys.exit(0)
'
}

echo "[loop] waiting for the Notees window…"
WIN_ID=""
for _ in $(seq 1 600); do
  [ -f "$DIR/stop" ] && { echo "[loop] stop marker"; exit 0; }
  WIN_ID=$(find_window)
  [ -n "$WIN_ID" ] && break
  sleep 0.5
done
if [ -z "$WIN_ID" ]; then
  echo "[loop] Notees window never appeared" >&2
  exit 1
fi
echo "[loop] window id: $WIN_ID"

# Float once so sizes apply to a free-floating window.
niri msg action move-window-to-floating --id "$WIN_ID" 2>/dev/null || true
sleep 0.5

END=$((SECONDS + 2100))
while [ $SECONDS -lt $END ]; do
  [ -f "$DIR/stop" ] && { echo "[loop] stop marker"; exit 0; }
  ready=$(ls "$DIR/ready" 2>/dev/null | sort | head -1)
  if [ -z "$ready" ]; then
    sleep 0.15
    continue
  fi
  spec=$(cat "$DIR/ready/$ready" 2>/dev/null || true)
  if [ -n "$spec" ]; then
    w="${spec%x*}"
    h="${spec#*x}"
    niri msg action set-window-width "$w" --id "$WIN_ID" 2>/dev/null || true
    niri msg action set-window-height "$h" --id "$WIN_ID" 2>/dev/null || true
    sleep 0.7
  fi
  niri msg action screenshot-window --id "$WIN_ID" \
      --path "$OUT/$ready.png" -p false -d true 2>/dev/null \
    || echo "[loop] screenshot $ready failed"
  mv "$DIR/ready/$ready" "$DIR/done/$ready"
  echo "[loop] captured $ready (${spec:-keep})"
done
echo "[loop] timed out"
