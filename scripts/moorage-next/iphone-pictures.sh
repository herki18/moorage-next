#!/usr/bin/env bash
# Photographs Work, a waiting server update and /delegate in the built phone app, on an iPhone and an iPad
# simulator.
#
#   scripts/moorage-next/iphone-pictures.sh <folder for the pictures>
#
# Needs a Mac with Xcode, AXe, and the app built by `node scripts/mobile-native-client.ts ensure ios
# --prepare`. The app is connected to a throwaway server with example data (iphone-server.ts).
set -euo pipefail

out=$1
mkdir -p "$out"
repo=$(cd "$(dirname "$0")/../.." && pwd)
bundle=com.moorage.next.dev
scheme=moorage-next-dev
port=8081
server_port=4790
home=$(mktemp -d)/server
app=$(ls -dt "$HOME"/.cache/t3code/native-clients/artifacts/ios/*/*/MoorageNext.app | head -1)

# The CI job installs only what the app needs; the server needs its own packages too.
if [ ! -d "$repo/apps/server/node_modules" ]; then
  (cd "$repo" && vp install --filter=@t3tools/mobile... --filter=@t3tools/scripts... --filter=t3...)
fi

(cd "$repo" && exec node scripts/moorage-next/iphone-server.ts "$home" "$server_port" 2) \
  >"$out/server.log" 2>&1 &
server=$!
# Without lazy chunks the app loads one bundle, which is made below before any phone asks for it.
(cd "$repo/apps/mobile" && APP_VARIANT=development EXPO_NO_TELEMETRY=1 EXPO_NO_METRO_LAZY=1 CI=1 \
  node_modules/.bin/expo start --dev-client --scheme moorage-next-dev --localhost --port "$port") \
  >"$out/metro.log" 2>&1 &
metro=$!
trap 'kill "$metro" "$server" 2>/dev/null || true; cat "$home/server.log" >>"$out/server.log" 2>/dev/null || true' EXIT
for _ in $(seq 1 90); do curl -sf "http://127.0.0.1:$port/status" >/dev/null && break; sleep 2; done
# The app gives up on this answer after 10 seconds, and the first one takes longer.
for _ in 1 2; do
  curl --silent --show-error --max-time 300 --output "$home.manifest" --header 'expo-platform: ios' \
    --header 'accept: application/expo+json,application/json' \
    --write-out 'manifest: %{http_code} in %{time_total}s\n' "http://127.0.0.1:$port/"
done
bundle_url=$(python3 -c 'import json, sys; print(json.load(open(sys.argv[1]))["launchAsset"]["url"])' "$home.manifest")
curl --fail --silent --show-error --max-time 900 --output /dev/null \
  --write-out 'bundle: %{http_code} in %{time_total}s\n' "$bundle_url"

for _ in $(seq 1 240); do
  [ -f "$home/links" ] && break
  kill -0 "$server" 2>/dev/null || break
  sleep 2
done
[ -f "$home/links" ] || { echo "The example server did not start" >&2; exit 1; }
# Not mapfile: the Mac's own bash is older.
{ read -r environment; read -r label; read -r thread; read -r iphone_link; read -r ipad_link; } <"$home/links"

# A slow Mac can leave a call to the simulator unanswered for good, so each one ends after a while.
axe() { python3 -c '
import subprocess, sys
try: sys.exit(subprocess.run(["axe", *sys.argv[1:]], timeout=45).returncode)
except subprocess.TimeoutExpired: sys.exit("axe did not answer: " + " ".join(sys.argv[1:]))
' "$@"; }

# Prints "x y" of the first element whose label starts with the pattern, or nothing.
centre() {
  axe describe-ui --udid "$udid" 2>/dev/null | python3 -c '
import json, re, sys
want = re.compile(sys.argv[1])
def walk(node):
    if isinstance(node, list):
        for child in node: yield from walk(child)
    elif isinstance(node, dict):
        yield node
        yield from walk(node.get("children") or [])
try: screen = json.load(sys.stdin)
except ValueError: sys.exit()
for node in walk(screen):
    label = node.get("AXLabel") or ""
    frame = node.get("frame") or {}
    if want.match(label) and frame.get("width", 0) > 0:
        print(int(frame["x"] + frame["width"] / 2), int(frame["y"] + frame["height"] / 2)); break
' "$1" || true
}

# Opens the app on the bundle server. When that answers too slowly the app stays on Expo's own
# start screen, or on an empty one, so it is opened again.
open_app() {
  for _ in 1 2 3 4 5; do
    xcrun simctl launch --terminate-running-process "$udid" "$bundle" --initialUrl \
      "http://127.0.0.1:$port?disableOnboarding=1&disableFab=1&disableAutoLaunch=1"
    local opened=$SECONDS
    while [ $((SECONDS - opened)) -lt 300 ]; do
      [ -n "$(centre "Work$|Add environment")" ] && return
      [ $((SECONDS - opened)) -gt 40 ] && [ -n "$(centre "DEVELOPMENT SERVERS")" ] && break
      sleep 2
    done
    echo "Not open yet on $name"
  done
  picture "missing-app"
  return 1
}

# Waits for it, and leaves where it is in $spot. When it never comes, a picture shows what did.
find_spot() {
  spot=""
  local asked=$SECONDS
  while [ $((SECONDS - asked)) -lt "${2:-90}" ]; do
    spot=$(centre "$1")
    [ -n "$spot" ] && return
    sleep 2
  done
  echo "Nothing labelled '$1' on $name" >&2
  local missing="missing-${1//[^A-Za-z0-9]/-}"
  picture "$missing"
  axe describe-ui --udid "$udid" >"$out/$name-$missing.json" 2>&1 || true
  return 1
}

tap_spot() { axe tap -x "${spot% *}" -y "${spot#* }" --udid "$udid"; }

tap() {
  find_spot "$1" || return 1
  tap_spot
  sleep 3
}

# AXe can stop in the middle of a text, so what arrived is read back and only the rest is typed.
type_text() {
  local rest="$1"
  for _ in $(seq 1 8); do
    axe type "$rest" --udid "$udid" && return
    sleep 3
    rest=$(axe describe-ui --udid "$udid" 2>/dev/null | python3 -c '
import json, sys
want = sys.argv[1]
def walk(node):
    if isinstance(node, list):
        for child in node: yield from walk(child)
    elif isinstance(node, dict):
        yield node
        yield from walk(node.get("children") or [])
try: screen = json.load(sys.stdin)
except ValueError: sys.exit(print(want))
got = next((node.get("AXValue") or "" for node in walk(screen) if node.get("type") == "TextArea"), "")
if not want.startswith(got): sys.exit(1)
print(want[len(got):])
' "$1") || return 1
    [ -n "$rest" ] || return 0
  done
  return 1
}

# Opens a page of the app by its address and waits for the text on it. iOS first asks whether the
# app may open it.
open_page() {
  xcrun simctl openurl "$udid" "$scheme://$1"
  for _ in $(seq 1 10); do
    [ -n "$(centre "$2")" ] && break
    if [ -n "$(centre "Open in ")" ]; then
      spot=$(centre 'Open$')
      [ -n "$spot" ] && tap_spot
    fi
    sleep 2
  done
  find_spot "$2" 180 || return 1
  sleep 3
}

picture() { xcrun simctl io "$udid" screenshot "$out/$name-$1.png"; }

picture_light_and_dark() {
  picture "$1"
  xcrun simctl ui "$udid" appearance dark
  sleep 3
  picture "$1-dark"
  xcrun simctl ui "$udid" appearance light
  sleep 3
}

# Moves the page up by half a screen, on the right side: an iPad has a list on the left.
scroll_down() {
  read -r x from to < <(axe describe-ui --udid "$udid" | python3 -c '
import json, sys
screen = json.load(sys.stdin)
frame = (screen[0] if isinstance(screen, list) else screen)["frame"]
print(int(frame["width"] * 0.7), int(frame["height"] * 0.8), int(frame["height"] * 0.3))
')
  axe swipe --start-x "$x" --start-y "$from" --end-x "$x" --end-y "$to" --duration 1 --udid "$udid"
  sleep 3
}

encoded() { python3 -c 'import sys, urllib.parse; print(urllib.parse.quote(sys.argv[1], safe=""))' "$1"; }

photograph() {
  name=$1
  udid=$(xcrun simctl list devices available -j | python3 -c '
import json, re, sys
runtimes = json.load(sys.stdin)["devices"]
for runtime in sorted(runtimes, key=lambda r: [int(n) for n in re.findall(r"\d+", r)], reverse=True):
    if ".iOS-" not in runtime: continue
    for device in runtimes[runtime]:
        if re.search(sys.argv[1], device["name"]): print(device["udid"]); sys.exit()
' "$2")
  [ -n "$udid" ] || { echo "No simulator matches $2" >&2; return 1; }
  xcrun simctl boot "$udid" || true
  xcrun simctl bootstatus "$udid" -b
  xcrun simctl status_bar "$udid" override --time 9:41 --batteryState charged --batteryLevel 100
  xcrun simctl install "$udid" "$app"
  # Expo's development menu opens by itself on a first launch, and its button covers the screen's.
  for setting in ShowsAtLaunch ShowFloatingActionButton TouchGestureEnabled MotionGestureEnabled; do
    xcrun simctl spawn "$udid" defaults write "$bundle" "EXDevMenu$setting" -bool false
  done
  xcrun simctl spawn "$udid" defaults write "$bundle" EXDevMenuIsOnboardingFinished -bool true
  open_app || return 1
  xcrun simctl ui "$udid" appearance light
  open_page "connections/new?autoConnect=1&pairingUrl=$(encoded "$3")" ".*(Share links that end|$label)"
  picture "1-connected"
  tap 'Work$'
  picture "2-work"
  tap "14, A Project's folders"
  picture "3-item"
  if [ "$name" = iphone ]; then tap "Back"; fi
  tap "Milestones"
  picture "4-milestones"
  tap "A day of work"
  picture "5-milestone"
  open_page "threads/$environment/$thread" "Starts after the update"
  picture_light_and_dark "6-held-message"
  # On the iPad AXe stops in the middle of typing and leaves a key held down.
  if [ "$name" = iphone ] && tap "Ask anything"; then
    type_text "Use /d 3 wayfarer" || echo "Could not type on $name" >&2
    sleep 3
    picture "9-delegate-list"
    tap '3 × ' && picture "10-delegate-chip"
  fi
  open_page "settings/environments/$environment" "Finishing work, then updating"
  picture_light_and_dark "7-update"
  scroll_down
  picture "8-update-below"
  xcrun simctl shutdown "$udid"
}

# A step that fails still leaves the pictures of the others, on both devices.
failed=0
photograph iphone '^iPhone [0-9]+( Pro)?$' "$iphone_link" || failed=1
photograph ipad '^iPad Pro 1[13]' "$ipad_link" || failed=1
ls "$out"/*-missing-* >/dev/null 2>&1 && failed=1
exit "$failed"
