#!/usr/bin/env bash
set -u
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
export WAYLAND_DISPLAY="${WAYLAND_DISPLAY:-wayland-1}"
export NIRI_SOCKET="${NIRI_SOCKET:-$(ls -t "$XDG_RUNTIME_DIR"/niri.*.sock 2>/dev/null | head -1)}"

AUDIT_DIR=/tmp/notees-visual-audit
READY="$AUDIT_DIR/ready"
DONE="$AUDIT_DIR/done"
OUT="${1:-$(cd "$(dirname "$0")" && pwd)/captures}"
mkdir -p "$READY" "$DONE" "$OUT"

window_id() {
  niri msg --json windows 2>/dev/null | python3 -c '
import json, sys
try:
    windows = json.load(sys.stdin)
except Exception:
    sys.exit(0)
for window in windows:
    if window.get("app_id") == "com.notees.notees":
        print(window["id"])
        break
'
}

float_and_size() {
  local id="$1" spec="$2"
  local w="${spec%x*}" h="${spec#*x}"
  niri msg action focus-window --id "$id" 2>/dev/null
  if ! niri msg --json windows 2>/dev/null | python3 -c "
import json, sys
windows = json.load(sys.stdin)
print(next((w['is_floating'] for w in windows if w['id'] == $id), False))" | grep -q True; then
    niri msg action toggle-window-floating 2>/dev/null
    sleep 0.4
  fi
  if [ -n "$spec" ]; then
    niri msg action set-window-width "$w" 2>/dev/null
    niri msg action set-window-height "$h" 2>/dev/null
  fi
  sleep 0.8
}

geom_of() {
  niri msg --json windows 2>/dev/null | python3 -c "
import json, sys
windows = json.load(sys.stdin)
window = next((w for w in windows if w['id'] == $1), None)
if not window:
    sys.exit(1)
layout = window.get('layout', {})
pos = layout.get('tile_pos_in_workspace_view')
size = layout.get('window_size')
if not pos or not size:
    sys.exit(1)
print(f'{int(pos[0])},{int(pos[1])} {int(size[0])}x{int(size[1])}')"
}

echo "capture loop watching $READY; output $OUT"
prefloated=0
while true; do
  name=$(ls -t "$READY" 2>/dev/null | head -1)
  if [ -z "$name" ]; then
    if [ "$prefloated" -eq 0 ]; then
      id=$(window_id)
      if [ -n "$id" ]; then
        float_and_size "$id" "390x844"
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
    geom=$(geom_of "$id") || geom=""
    if [ -n "$geom" ]; then
      grim -g "$geom" "$OUT/$name-a.png" 2>/dev/null
      sleep 0.4
      grim -g "$geom" "$OUT/$name-b.png" 2>/dev/null
      sleep 0.4
      grim -g "$geom" "$OUT/$name.png" && echo "captured $name ($geom) spec='$spec'"
      rm -f "$OUT/$name-a.png" "$OUT/$name-b.png"
    else
      grim "$OUT/$name-fullscreen.png" && echo "captured $name (fullscreen fallback)"
      mv "$READY/$name" "$DONE/$name"
      continue
    fi
  else
    echo "no Notees window for $name; fullscreen capture"
    grim "$OUT/$name.png"
  fi
  mv "$READY/$name" "$DONE/$name"
done
