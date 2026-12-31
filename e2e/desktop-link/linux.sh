#!/usr/bin/env bash
# Keep the real desktop, Secret Service, native hosts and browser profiles out of the run.
set -euo pipefail
for program in Xvfb xauth xdotool openbox dbus-run-session gnome-keyring-daemon; do
    command -v "$program" >/dev/null || { echo "Missing $program" >&2; exit 1; }
done
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
export PLAYWRIGHT_BROWSERS_PATH="${PLAYWRIGHT_BROWSERS_PATH:-$HOME/.cache/ms-playwright}"
export XDG_RUNTIME_DIR="$scratch/runtime" XAUTHORITY="$scratch/auth"
mkdir -m 700 "$XDG_RUNTIME_DIR"
unset WAYLAND_DISPLAY DBUS_SESSION_BUS_ADDRESS GNOME_KEYRING_CONTROL SSH_AUTH_SOCK
# Leave WebKit compositing enabled. Quick Access needs the alpha channel on partial redraws.
export GDK_BACKEND=x11
touch "$XAUTHORITY"
export DISPLAY=":$((1000 + RANDOM))"
xauth add "$DISPLAY" . "$(mcookie)"
Xvfb "$DISPLAY" -auth "$XAUTHORITY" -screen 0 1366x850x24 -nolisten tcp &
display_pid=$!
trap 'kill "$display_pid" 2>/dev/null || true; rm -rf "$scratch"' EXIT
if command -v xcompmgr >/dev/null; then
    for _ in {1..50}; do
        xdotool getdisplaygeometry >/dev/null 2>&1 && break
        sleep .05
    done
    xcompmgr -n >/dev/null 2>&1 &
fi
export HOME="$scratch"
unset XDG_DATA_HOME XDG_CONFIG_HOME XDG_CACHE_HOME XDG_STATE_HOME
dbus-run-session -- bash -eu -c '
 export BRAMBLE_TEST_BUS="$DBUS_SESSION_BUS_ADDRESS"
 openbox --sm-disable >/dev/null 2>&1 &
 printf scratch | gnome-keyring-daemon --unlock --components=secrets >/dev/null
 exec pnpm exec playwright test --config playwright.desktop-link.config.ts "$@"
' bash "$@"
