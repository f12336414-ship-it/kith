#!/bin/sh
set -eu

PROFILE_DIR="${BROWSER_PROFILE_DIR:-/data/browser-profile}"
mkdir -p "$PROFILE_DIR"

# Remove stale Chromium and Xvfb locks left behind by unclean stops.
rm -f "$PROFILE_DIR/SingletonLock" "$PROFILE_DIR/SingletonSocket" "$PROFILE_DIR/SingletonCookie"
rm -f /tmp/.X99-lock /tmp/.X11-unix/X99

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

socat TCP-LISTEN:9222,bind=0.0.0.0,reuseaddr,fork TCP:127.0.0.1:9223 &

export DISPLAY=:99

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
  --lang=zh-CN

if [ -n "${BROWSER_PROXY_URL:-}" ]; then
  set -- "$@" \
    --proxy-server="$BROWSER_PROXY_URL" \
    --proxy-bypass-list="127.0.0.1;localhost"
fi

exec "$@" about:blank
