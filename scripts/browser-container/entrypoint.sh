#!/bin/sh
set -eu

# Direct docker invocation must not bypass validation or expose a password in argv.
case "${BROWSER_PROXY_URL:-}" in
  *'@'*|*'?'*|*'#'*|*' '*|*,*) echo "Invalid browser proxy" >&2; exit 1 ;;
  ''|http://*|https://*|socks5://*) ;;
  socks5h://*) BROWSER_PROXY_URL="socks5://${BROWSER_PROXY_URL#socks5h://}" ;;
  *) echo "Unsupported browser proxy" >&2; exit 1 ;;
esac
case "${BROWSER_PROXY_URL:-}" in
  *://*/*) echo "Invalid browser proxy" >&2; exit 1 ;;
esac

PROFILE_DIR="${BROWSER_PROFILE_DIR:-/data/browser-profile}"
mkdir -p "$PROFILE_DIR"

# Remove stale Chromium and Xvfb locks left behind by unclean stops.
rm -f "$PROFILE_DIR/SingletonLock" "$PROFILE_DIR/SingletonSocket" "$PROFILE_DIR/SingletonCookie"
rm -f /tmp/.X99-lock /tmp/.X11-unix/X99

export DISPLAY=:99
export DBUS_SESSION_BUS_ADDRESS=/dev/null

Xvfb :99 -screen 0 1280x860x24 -nolisten tcp &
xvfb_pid=$!

i=0
while [ ! -S /tmp/.X11-unix/X99 ]; do
  if ! kill -0 "$xvfb_pid" 2>/dev/null; then
    echo "Xvfb exited unexpectedly" >&2
    exit 1
  fi
  i=$((i + 1))
  if [ "$i" -ge 50 ]; then
    echo "Timed out waiting for Xvfb display :99" >&2
    exit 1
  fi
  sleep 0.1
done

openbox &

if [ -n "${VNC_PASSWORD:-}" ]; then
  x11vnc -display :99 -localhost -rfbport 5900 -forever -shared -noxdamage -quiet -passwd "$VNC_PASSWORD" &
else
  x11vnc -display :99 -localhost -rfbport 5900 -forever -shared -noxdamage -quiet -nopw &
fi

websockify --web=/usr/share/novnc 0.0.0.0:6080 127.0.0.1:5900 &
socat TCP-LISTEN:9222,bind=0.0.0.0,reuseaddr,fork TCP:127.0.0.1:9223 &

set -- chromium \
  --no-sandbox \
  --disable-dev-shm-usage \
  --disable-gpu \
  --disable-blink-features=AutomationControlled \
  --remote-debugging-port=9223 \
  --remote-debugging-address=127.0.0.1 \
  --user-data-dir="$PROFILE_DIR" \
  --password-store=basic \
  --no-first-run \
  --no-default-browser-check \
  --window-size=1280,860 \
  --window-position=0,0 \
  --start-maximized \
  --lang=zh-CN

if [ -n "${BROWSER_PROXY_URL:-}" ]; then
  set -- "$@" \
    --proxy-server="$BROWSER_PROXY_URL" \
    --proxy-bypass-list="127.0.0.1;localhost"
else
  set -- "$@" --no-proxy-server
fi

exec "$@" about:blank
