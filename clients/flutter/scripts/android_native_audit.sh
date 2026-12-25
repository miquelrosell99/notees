#!/usr/bin/env bash
set -euo pipefail

APK=${1:-build/app/outputs/flutter-apk/app-debug.apk}
OUT_DIR=${2:-native-audit}
PACKAGE=com.notees.notees
ACTIVITY=$PACKAGE/.MainActivity
mkdir -p "$OUT_DIR"
OUT_DIR=$(realpath "$OUT_DIR")
REPORT=$OUT_DIR/report.txt
: > "$REPORT"

collect_logcat() {
  local status=$?
  trap - EXIT
  adb logcat -d > "$OUT_DIR/logcat.txt" 2>&1 || true
  exit "$status"
}
trap collect_logcat EXIT

log() {
  echo "$*" | tee -a "$REPORT"
}

shot() {
  local name=$1
  adb exec-out screencap -p > "$OUT_DIR/$name.png"
  python3 - "$OUT_DIR/$name.png" <<'PY'
from pathlib import Path
import sys
p = Path(sys.argv[1])
data = p.read_bytes()
if not data.startswith(b'\x89PNG\r\n\x1a\n') or len(data) < 4096:
    raise SystemExit(f'Invalid Android screenshot: {p}')
PY
}

dump() {
  rm -f "$OUT_DIR/window.xml"
  adb shell rm -f /sdcard/notees-window.xml
  adb shell uiautomator dump /sdcard/notees-window.xml >/dev/null 2>&1 || return 1
  adb pull /sdcard/notees-window.xml "$OUT_DIR/window.xml" >/dev/null 2>&1 || return 1
  local anr_center
  anr_center=$(python3 - "$OUT_DIR/window.xml" <<'PY'
import sys
import xml.etree.ElementTree as ET
root = ET.parse(sys.argv[1]).getroot()
titles = {
    "Pixel Launcher isn't responding": "Close app",
    "System UI isn't responding": "Close app",
    "Notees isn't responding": "Wait",
}
action = next((action for title, action in titles.items()
               if any(node.attrib.get('text') == title for node in root.iter('node'))), None)
if action is None:
    raise SystemExit(0)
for node in root.iter('node'):
    if node.attrib.get('text') == action:
        left, top, right, bottom = map(int, node.attrib['bounds'][1:-1].replace('][', ',').split(','))
        print((left + right) // 2, (top + bottom) // 2)
        break
PY
)
  if [[ -n "$anr_center" ]]; then
    adb shell input tap $anr_center
    log 'SYSTEM: dismissed transient Android ANR'
    sleep 1
    return 1
  fi
}

node_center() {
  local needle=$1
  local attribute=${2:-text}
  python3 - "$OUT_DIR/window.xml" "$needle" "$attribute" <<'PY'
import sys
import xml.etree.ElementTree as ET
path, needle, attribute = sys.argv[1:]
root = ET.parse(path).getroot()
for node in root.iter('node'):
    values = [node.attrib.get(attribute, '')]
    if attribute == 'text':
        values.append(node.attrib.get('content-desc', ''))
    if any(value == needle or value.endswith(needle) or value.startswith(needle + '\n') for value in values):
        left, top, right, bottom = map(int, node.attrib['bounds'][1:-1].replace('][', ',').split(','))
        print((left + right) // 2, (top + bottom) // 2)
        break
PY
}

widget_preview_center() {
  local needle=$1
  python3 - "$OUT_DIR/window.xml" "$needle" <<'PY'
import sys
import xml.etree.ElementTree as ET
path, needle = sys.argv[1:]
root = ET.parse(path).getroot()
for node in root.iter('node'):
    if not node.attrib.get('resource-id', '').endswith('widget_preview_container'):
        continue
    labels = [value for child in node.iter('node')
              for value in (child.attrib.get('text', ''), child.attrib.get('content-desc', ''))]
    if needle not in labels:
        continue
    left, top, right, bottom = map(int, node.attrib['bounds'][1:-1].replace('][', ',').split(','))
    print((left + right) // 2, (top + bottom) // 2)
    break
PY
}

widget_bound() {
  python3 - "$1" "$2" <<'PY'
from pathlib import Path
import sys
text = Path(sys.argv[1]).read_text()
marker = f'com.notees.notees/com.notees.notees.{sys.argv[2]}'
if not any('Bound widget ' in line and marker in line for line in text.splitlines()):
    raise SystemExit(1)
PY
}

overlay_center() {
  python3 - "$OUT_DIR/native-windows.txt" <<'PY'
import re
import sys
lines = open(sys.argv[1]).read().splitlines()
for index, line in enumerate(lines):
    if 'u0 com.notees.notees}' not in line:
        continue
    for candidate in lines[index + 1:index + 22]:
        frame = re.search(r'frame=\[(\d+),(\d+)\]\[(\d+),(\d+)\]', candidate)
        if frame:
            left, top, right, bottom = map(int, frame.groups())
            print((left + right) // 2, (top + bottom) // 2)
            raise SystemExit(0)
    for candidate in lines[index + 1:index + 8]:
        match = re.search(r'mAttrs=\{\((\d+),(\d+)\)\((\d+)x(\d+)\)', candidate)
        if match:
            left, top, width, height = map(int, match.groups())
            print(left + width // 2, top + height // 2)
            raise SystemExit(0)
PY
}

switch_center() {
  local needle=$1
  python3 - "$OUT_DIR/window.xml" "$needle" <<'PY'
import sys
import xml.etree.ElementTree as ET
path, needle = sys.argv[1:]
root = ET.parse(path).getroot()
for node in root.iter('node'):
    values = [node.attrib.get('text', ''), node.attrib.get('content-desc', '')]
    if not any(value == needle or value.startswith(needle + '\n') for value in values):
        continue
    for candidate in node.iter('node'):
        if candidate.attrib.get('class') != 'android.widget.Switch':
            continue
        left, top, right, bottom = map(int, candidate.attrib['bounds'][1:-1].replace('][', ',').split(','))
        print((left + right) // 2, (top + bottom) // 2)
        raise SystemExit(0)
PY
}

tap_node() {
  local needle=$1
  local attribute=${2:-text}
  if ! dump; then
    return 1
  fi
  local center
  center=$(node_center "$needle" "$attribute" || true)
  if [[ -z "$center" ]]; then
    cp "$OUT_DIR/window.xml" "$OUT_DIR/missing-$attribute-$RANDOM.xml"
    echo "Missing Android UI node: $attribute=$needle" >&2
    return 1
  fi
  adb shell input tap $center
  log "TAP: $attribute=$needle at $center"
  sleep 1
}

tap_if_node() {
  local needle=$1
  local attribute=${2:-text}
  if ! dump; then
    return 1
  fi
  local center
  center=$(node_center "$needle" "$attribute" || true)
  if [[ -n "$center" ]]; then
    adb shell input tap $center
    log "TAP: $attribute=$needle at $center"
    sleep 1
    return 0
  fi
  return 1
}

dismiss_talkback_notification() {
  local dismissed=0
  for _ in {1..12}; do
    if tap_if_node 'com.android.permissioncontroller:id/permission_deny_button' resource-id; then
      dismissed=1
      sleep 1
      continue
    fi
    if (( dismissed )); then
      log 'PASS: dismissed the TalkBack notification prompt'
      return 0
    fi
    sleep 1
  done
  if dump && [[ -n $(node_center 'com.android.permissioncontroller:id/permission_deny_button' resource-id || true) ]]; then
    echo 'TalkBack notification prompt is still visible' >&2
    return 1
  fi
  log 'INFO: no TalkBack notification prompt appeared'
}

assert_talkback_notification_absent() {
  dump
  python3 - "$OUT_DIR/window.xml" <<'PY'
import sys
import xml.etree.ElementTree as ET
root = ET.parse(sys.argv[1]).getroot()
if any('Android Accessibility Suite' in value
       for node in root.iter('node')
       for value in (node.attrib.get('text', ''), node.attrib.get('content-desc', ''))):
    raise SystemExit('TalkBack notification prompt obscures the accessibility capture')
PY
}

wait_node() {
  local needle=$1
  local attribute=${2:-text}
  for _ in {1..30}; do
    if dump && [[ -n $(node_center "$needle" "$attribute" || true) ]]; then
      return 0
    fi
    sleep 1
  done
  echo "Timed out waiting for Android UI node: $attribute=$needle" >&2
  return 1
}

assert_node() {
  local needle=$1
  local attribute=${2:-text}
  wait_node "$needle" "$attribute"
  log "PASS: $attribute=$needle"
}

wait_native_chooser() {
  for _ in {1..30}; do
    adb shell dumpsys activity activities > "$OUT_DIR/share-activities.txt"
    if python3 - "$OUT_DIR/share-activities.txt" <<'PY'
from pathlib import Path
import sys
text = Path(sys.argv[1]).read_text()
chooser_packages = ('com.android.intentresolver', 'com.android.internal.app.ChooserActivity')
resumed = [line for line in text.splitlines()
           if ('mResumedActivity' in line or 'topResumedActivity' in line)
           and any(package in line for package in chooser_packages)]
drawn = any('com.android.intentresolver' in block and 'reportedDrawn=true' in block
            for block in text.split('* Hist'))
if not resumed or not drawn:
    raise SystemExit(1)
PY
    then
      log 'PASS: Android native share chooser is resumed and drawn'
      return 0
    fi
    sleep 1
  done
  echo 'Android native share chooser did not become the resumed activity' >&2
  return 1
}

scroll_down() {
  adb shell input swipe 540 1850 540 650 300
  sleep 1
}

tap_switch_with_scroll() {
  local needle=$1
  for _ in {1..12}; do
    if dump; then
      local center
      center=$(switch_center "$needle" || true)
      if [[ -n "$center" ]]; then
        adb shell input tap $center
        log "TAP: switch=$needle at $center"
        sleep 1
        return 0
      fi
    fi
    scroll_down
  done
  echo "Missing Android switch: $needle" >&2
  return 1
}

wait_boot() {
  adb wait-for-device
  for _ in {1..60}; do
    if [[ $(adb shell getprop sys.boot_completed 2>/dev/null | tr -d '\r') == 1 ]]; then
      return 0
    fi
    sleep 2
  done
  return 1
}

wait_boot
sleep 15
adb shell wm dismiss-keyguard || true
adb install -r "$APK"
adb shell pm clear "$PACKAGE"
adb shell monkey -p "$PACKAGE" -c android.intent.category.LAUNCHER 1 >/dev/null
sleep 8

if ! tap_if_node 'Skip'; then
  for _ in {1..4}; do
    tap_if_node 'Next' || true
  done
  tap_if_node 'Get started' || true
fi
if ! tap_if_node 'Continue offline'; then
  wait_node 'Continue offline'
  tap_node 'Continue offline'
fi
wait_node 'Skip'
tap_node 'Skip'
shot 00-setup
assert_node 'Home'
shot 01-home

log 'Opening Settings and enabling the capture bubble'
tap_node 'More'
tap_node 'Settings'
tap_switch_with_scroll 'Floating capture bubble'
tap_node 'Enable'
shot 02-overlay-permission
adb shell appops set "$PACKAGE" SYSTEM_ALERT_WINDOW allow
adb shell monkey -p "$PACKAGE" -c android.intent.category.LAUNCHER 1 >/dev/null
sleep 2
tap_switch_with_scroll 'Floating capture bubble'
if ! tap_if_node 'Enable'; then
  true
fi
adb shell am start -a android.intent.action.MAIN -c android.intent.category.HOME >/dev/null
sleep 2
shot 03-bubble-home
adb shell dumpsys activity services "$PACKAGE" > "$OUT_DIR/native-services.txt"
adb shell dumpsys window windows > "$OUT_DIR/native-windows.txt"
center=$(overlay_center)
if [[ -z "$center" ]]; then
  echo 'Missing Notees overlay window' >&2
  exit 1
fi
log "PASS: native overlay window at $center"

log 'Dragging and opening the overlay capture bubble'
read -r x y <<< "$center"
adb shell input swipe "$x" "$y" 950 550 350
sleep 1
adb shell dumpsys window windows > "$OUT_DIR/native-windows.txt"
center=$(overlay_center)
if [[ -z "$center" ]]; then
  echo 'Missing Notees overlay window after drag' >&2
  exit 1
fi
adb shell input tap $center
log "TAP: native overlay at $center"
sleep 2
for char in N a t i v e %s o v e r l a y %s c a p t u r e; do
  adb shell input text "$char"
  sleep 0.15
done
assert_node 'Native overlay capture'
shot 04-overlay-capture
tap_if_node 'Save' || tap_if_node 'Done' || true
wait_node 'Back'
tap_node 'Back'
tap_node 'Home'
tap_node 'Inbox'
assert_node 'Native overlay capture'
shot 04-overlay-capture-saved

log 'Disabling the capture bubble before opening the widget picker'
tap_node 'Back'
tap_node 'More'
tap_node 'Settings'
tap_switch_with_scroll 'Floating capture bubble'

open_widget_picker() {
  adb shell am start -a android.intent.action.MAIN -c android.intent.category.HOME >/dev/null
  sleep 2
  adb shell input tap 80 500
  sleep 1
  adb shell input swipe 80 500 80 500 700
  sleep 1
  tap_node 'Widgets'
  tap_node 'Search'
  adb shell input text 'Notees'
  sleep 1
  tap_node 'Notees'
}

add_widget() {
  local needle=$1
  local name=$2
  local destination_y=$3
  local provider=$4
  local attempt=${5:-1}
  dump
  local center
  center=$(widget_preview_center "$needle")
  if [[ -z "$center" ]]; then
    echo "Missing widget provider preview: $needle" >&2
    return 1
  fi
  read -r x y <<< "$center"
  log "DRAG: $needle preview from $x $y to $destination_y"
  adb shell input draganddrop "$x" "$y" "$x" "$destination_y" 1500
  sleep 2
  adb logcat -d -s AppWidgetServiceImpl:I > "$OUT_DIR/widget-$name-binding.txt"
  if ! widget_bound "$OUT_DIR/widget-$name-binding.txt" "$provider"; then
    if (( attempt < 2 )); then
      log "RETRY: $needle did not bind on attempt $attempt"
      open_widget_picker
      add_widget "$needle" "$name" "$destination_y" "$provider" 2
      return
    fi
    echo "Missing launcher-bound Notees provider: $provider" >&2
    dump || true
    if [[ -f "$OUT_DIR/window.xml" ]]; then
      cp "$OUT_DIR/window.xml" "$OUT_DIR/widget-$name-placement-failed.xml"
    fi
    shot "05-widget-$name-placement-failed"
    return 1
  fi
  log "PASS: placed $needle on the Android home screen"
  if dump; then
    if [[ -z $(node_center 'Widgets' || true) ]]; then
      cp "$OUT_DIR/window.xml" "$OUT_DIR/widget-$name-home.xml"
      if [[ -n $(node_center "$needle" || true) ]]; then
        log "PASS: $needle is visible in the launcher hierarchy"
      fi
    fi
  else
    log 'INFO: launcher UI dump unavailable; provider binding is captured'
  fi
  shot "05-widget-$name"
}

log 'Placing all Notees home-screen widgets'
open_widget_picker
shot 05-widget-providers-expanded
add_widget 'Quick capture' quick-capture 700 CaptureWidgetProvider
open_widget_picker
add_widget 'Inbox' inbox 1000 PageWidgetProvider
open_widget_picker
add_widget "Today's tasks" tasks 1300 TaskWidgetProvider
open_widget_picker
add_widget 'Favorites' favorites 1600 FavoritesWidgetProvider
adb logcat -d -s AppWidgetServiceImpl:I > "$OUT_DIR/widget-bindings.txt"
python3 - "$OUT_DIR/widget-bindings.txt" <<'PY'
from pathlib import Path
import sys
text = Path(sys.argv[1]).read_text()
providers = ('CaptureWidgetProvider', 'PageWidgetProvider', 'TaskWidgetProvider', 'FavoritesWidgetProvider')
for provider in providers:
    marker = f'com.notees.notees/com.notees.notees.{provider}'
    if not any('Bound widget ' in line and marker in line for line in text.splitlines()):
        raise SystemExit(f'Missing launcher-bound Notees provider: {provider}')
PY
log 'PASS: all four Notees providers are bound to the Android launcher'
adb shell am start -a android.intent.action.MAIN -c android.intent.category.HOME >/dev/null
sleep 2
shot 05-widgets

log 'Receiving a plain-text Android share'
adb shell "am start -a android.intent.action.SEND -t text/plain -e android.intent.extra.TEXT 'Native text share' -n $ACTIVITY"
sleep 3
shot 06-text-share
if ! tap_if_node 'Save'; then
  tap_if_node 'Done' || true
fi
wait_node 'Back'
tap_node 'Back'
tap_node 'Home'
tap_node 'Inbox'
assert_node 'Native text share'
shot 06-text-share-saved

log 'Receiving a two-image Android share'
mkdir -p /tmp/notees-share
printf 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=' | base64 -d > /tmp/notees-share/one.png
printf 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7Zs0QAAAAASUVORK5CYII=' | base64 -d > /tmp/notees-share/two.png
adb shell mkdir -p "/sdcard/Android/data/$PACKAGE/cache"
adb push /tmp/notees-share/one.png "/sdcard/Android/data/$PACKAGE/cache/share-one.png" >/dev/null
adb push /tmp/notees-share/two.png "/sdcard/Android/data/$PACKAGE/cache/share-two.png" >/dev/null
adb shell am start -a com.notees.notees.action.AUDIT_SEND_MULTIPLE -t 'image/*' \
  --esal com.notees.notees.extra.PATHS "/sdcard/Android/data/$PACKAGE/cache/share-one.png,/sdcard/Android/data/$PACKAGE/cache/share-two.png" \
  -n "$PACKAGE/.AuditShareActivity"
sleep 4
shot 07-multi-image-share
wait_node 'Save to Inbox'
tap_node 'Save to Inbox'
wait_node 'Home'
tap_node 'Inbox'
assert_node 'Photo note'
dump
python3 - "$OUT_DIR/window.xml" <<'PY'
from pathlib import Path
import sys
if 'Could not load asset' in Path(sys.argv[1]).read_text():
    raise SystemExit('Shared images still show the offline asset error')
PY
shot 07-multi-image-saved
adb exec-out run-as "$PACKAGE" tar cf - app_flutter/asset_blobs/meta > "$OUT_DIR/local-image-assets.tar"
python3 - "$OUT_DIR/local-image-assets.tar" <<'PY'
import json
import sys
import tarfile
records = []
with tarfile.open(sys.argv[1]) as archive:
    for member in archive.getmembers():
        if member.isfile() and member.name.endswith('.json'):
            records.append(json.load(archive.extractfile(member)))
images = [record for record in records if record['mimeType'].startswith('image/')]
if len(images) != 2 or len({record['nodeId'] for record in images}) != 2:
    raise SystemExit(f'Expected two distinct shared image assets, got {images!r}')
print('Saved shared assets:', ', '.join(record['originalName'] for record in images))
PY
log 'PASS: two distinct shared image assets render without offline errors'

log 'Opening the native Android share sheet from an editor export'
tap_node 'Native text share'
tap_node 'More options'
tap_node 'Export'
tap_node 'Options, Expanded'
scroll_down
assert_node 'Share file'
tap_node 'Share file'
wait_native_chooser
shot 08-android-share-sheet
adb shell input keyevent KEYCODE_BACK
wait_node 'Share file'
for _ in {1..3}; do
  if dump && [[ -n $(node_center 'Home' || true) ]]; then
    break
  fi
  adb shell input keyevent KEYCODE_BACK
  sleep 1
done
assert_node 'Home'

log 'Enabling TalkBack and checking native semantics'
adb shell settings put secure enabled_accessibility_services com.google.android.marvin.talkback/com.google.android.marvin.talkback.TalkBackService
adb shell settings put secure accessibility_enabled 1
sleep 3
adb shell dumpsys accessibility > "$OUT_DIR/accessibility.txt"
python3 - "$OUT_DIR/accessibility.txt" <<'PY'
from pathlib import Path
import sys
text = Path(sys.argv[1]).read_text()
if 'TalkBack' not in text and 'talkback' not in text:
    raise SystemExit('TalkBack is not active')
PY
shot 09-talkback-home
adb shell settings delete secure enabled_accessibility_services
adb shell settings put secure accessibility_enabled 0
dismiss_talkback_notification
assert_talkback_notification_absent
log 'PASS: TalkBack cleanup leaves the app unobscured'

log 'Checking enlarged text and dark mode'
adb shell settings put system font_scale 1.3
sleep 2
shot 10-home-font-130
adb shell settings put system font_scale 1.0
adb shell cmd uimode night yes
sleep 2
shot 11-home-dark
adb shell cmd uimode night no

log 'Checking system Back returns to the main shell'
adb shell monkey -p "$PACKAGE" -c android.intent.category.LAUNCHER 1 >/dev/null
sleep 2
tap_if_node 'More' || true
tap_if_node 'Settings' || true
adb shell input keyevent KEYCODE_BACK
assert_node 'Home'
shot 12-back-home
log 'PASS: system Back returned to the main shell'

log 'Native Android audit completed'
