#!/usr/bin/env bash
set -u
export WAYLAND_DISPLAY="${WAYLAND_DISPLAY:-wayland-1}"
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
if [ -z "${NIRI_SOCKET:-}" ]; then
  NIRI_SOCKET=$(find "$XDG_RUNTIME_DIR" -maxdepth 1 -name 'niri.wayland-*.sock' -print -quit)
fi
export NIRI_SOCKET

AUDIT_DIR=/tmp/notees-visual-audit
READY="$AUDIT_DIR/ready"
DONE="$AUDIT_DIR/done"
PHASE="${1:-before}"
OUT="$(cd "$(dirname "$0")" && pwd)/captures/$PHASE"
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

mkdir -p "$OUT"
echo "capture loop watching $READY"
prefloated=0
while true; do
  name=$(ls -t "$READY" 2>/dev/null | head -1)
  if [ -z "$name" ]; then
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
  if [[ "$name" == *-resize ]]; then
    id=$(window_id)
    if [ -n "$id" ]; then float_and_size "$id" "$spec"; fi
    mv "$READY/$name" "$DONE/$name"
    continue
  fi
  id=$(window_id)
  if [ -n "$id" ]; then
    float_and_size "$id" "$spec"
    geom=$(geom_of "$id")
    if [ -n "$geom" ]; then
      grim -g "$geom" "$OUT/$name-a.png" 2>/dev/null
      sleep 0.4
      grim -g "$geom" "$OUT/$name-b.png" 2>/dev/null
      sleep 0.4
      grim -g "$geom" "$OUT/$name.png" && echo "captured $name ($geom) spec='$spec'"
      rm -f "$OUT/$name-a.png" "$OUT/$name-b.png"
    else
      grim "$OUT/$name-fullscreen.png"
      mv "$READY/$name" "$DONE/$name"
      continue
    fi
  else
    echo "no notees window for $name"
  fi
  mv "$READY/$name" "$DONE/$name"
done
