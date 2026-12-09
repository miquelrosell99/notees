#!/usr/bin/env bash
# Capture loop for the Flutter visual-audit harness
# (clients/flutter/integration_test/visual_audit_test.dart).
#
# Protocol: the test writes /tmp/notees-visual-audit/ready/<name> with an
# optional "<w>x<h>" size spec; this loop floats/resize the real app window on
# niri, screenshots it with grim into ./captures/<name>.png, then moves the
# ready file to done/ so the walk continues.
set -u
export NIRI_SOCKET="${NIRI_SOCKET:-/run/user/1000/niri.wayland-1.1771.sock}"
export WAYLAND_DISPLAY="${WAYLAND_DISPLAY:-wayland-1}"
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/1000}"

AUDIT_DIR=/tmp/notees-visual-audit
READY="$AUDIT_DIR/ready"
DONE="$AUDIT_DIR/done"
OUT="$(cd "$(dirname "$0")" && pwd)/captures"
mkdir -p "$READY" "$DONE" "$OUT"

window_id() {
  niri msg --json windows 2>/dev/null | python3 -c '
import json, sys
try:
    ws = json.load(sys.stdin)
except Exception:
    sys.exit(0)
for w in ws:
    if w.get("app_id") == "com.notees.notees":
        print(w["id"])
        break
'
}

float_and_size() {
  local id="$1" spec="$2"
  local w="${spec%x*}" h="${spec#*x}"
  niri msg action focus-window --id "$id" 2>/dev/null
  if ! niri msg --json windows 2>/dev/null | python3 -c "
import json, sys
ws = json.load(sys.stdin)
print(next((w['is_floating'] for w in ws if w['id'] == $id), False))" | grep -q True; then
    niri msg action toggle-window-floating 2>/dev/null
    sleep 0.4
  fi
  [ -n "$w" ] && niri msg action set-window-width "$w" 2>/dev/null && \
    niri msg action set-window-height "$h" 2>/dev/null
  sleep 0.6
}

geom_of() {
  niri msg --json windows 2>/dev/null | python3 -c "
import json, sys
ws = json.load(sys.stdin)
w = next((w for w in ws if w['id'] == $1), None)
if not w:
    sys.exit(1)
lay = w.get('layout', {})
pos = lay.get('tile_pos_in_workspace_view')
size = lay.get('window_size')
if not pos or not size:
    sys.exit(1)
print(f'{int(pos[0])},{int(pos[1])} {int(size[0])}x{int(size[1])}')"
}

echo "capture loop watching $READY"
prefloated=0
while true; do
  name=$(ls -t "$READY" 2>/dev/null | head -1)
  if [ -z "$name" ]; then
    # No pause pending: keep the app window floated at phone size so every
    # pre-pause state (boot, first sync) already renders phone-shaped.
    if [ "$prefloated" -eq 0 ]; then
      id=$(window_id)
      if [ -n "$id" ]; then
        float_and_size "$id" "430x932"
        prefloated=1
      fi
    fi
    sleep 0.15
    continue
  fi
  spec=$(cat "$READY/$name" 2>/dev/null || true)
  id=$(window_id)
  if [ -n "$id" ]; then
    float_and_size "$id" "$spec"
    geom=$(geom_of "$id")
    if [ -n "$geom" ]; then
      # Burst: the app presents live vsync frames between the test's fake-clock
      # pumps, so the first grim can predate the newest frame — capture three,
      # keep the last.
      grim -g "$geom" "$OUT/$name-a.png" 2>/dev/null
      sleep 0.4
      grim -g "$geom" "$OUT/$name-b.png" 2>/dev/null
      sleep 0.4
      grim -g "$geom" "$OUT/$name.png" && echo "📸 $name ($geom) spec='$spec'"
      rm -f "$OUT/$name-a.png" "$OUT/$name-b.png"
    else
      grim "$OUT/$name-fullscreen.png" && echo "📸 $name (fullscreen fallback)"
      mv "$READY/$name" "$DONE/$name"
      continue
    fi
  else
    echo "⚠️ no notees window for $name; fullscreen capture"
    grim "$OUT/$name.png"
  fi
  mv "$READY/$name" "$DONE/$name"
done
