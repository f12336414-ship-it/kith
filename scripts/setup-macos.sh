#!/usr/bin/env bash
set -euo pipefail

NO_LAUNCHD=0
NO_SANDBOX=0
PRINT_PLIST=0

usage() {
  cat <<'EOF'
Usage: bash scripts/setup-macos.sh [options]

One-step macOS deployment for Kith (Node check, npm install, arch/typecheck/build,
OrbStack/Docker sandbox setup, and launchd background service).

Options:
  --no-launchd   Skip writing/loading ~/Library/LaunchAgents/com.kith.agent.plist
  --no-sandbox   Skip OrbStack/Docker verification and sandbox container test
  --print-plist  Print generated launchd plist XML to stdout and exit
  -h, --help     Show this help message
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --no-launchd) NO_LAUNCHD=1 ;;
    --no-sandbox) NO_SANDBOX=1 ;;
    --print-plist) PRINT_PLIST=1 ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
  shift
done

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
PORT="${KITH_PORT:-3190}"

xml_escape() {
  printf '%s' "$1" | sed \
    -e 's/&/\&amp;/g' \
    -e 's/</\&lt;/g' \
    -e 's/>/\&gt;/g' \
    -e 's/"/\&quot;/g' \
    -e "s/'/\&apos;/g"
}

resolve_node_bin() {
  local found
  found="$(command -v node 2>/dev/null || true)"
  if [ -n "$found" ]; then
    printf '%s\n' "$found"
    return
  fi
  for candidate in /opt/homebrew/bin/node /usr/local/bin/node; do
    if [ -x "$candidate" ]; then
      printf '%s\n' "$candidate"
      return
    fi
  done
  printf '%s\n' "/usr/local/bin/node"
}

resolve_mcp_gateway_root() {
  if [ -n "${KITH_MCP_GATEWAY_ROOT:-}" ]; then
    printf '%s\n' "$KITH_MCP_GATEWAY_ROOT"
    return
  fi
  if [ -f "${ROOT_DIR}/../mcp-gateway/scripts/sync-workstreams.sh" ]; then
    (cd "${ROOT_DIR}/../mcp-gateway" && pwd)
    return
  fi
  if [ -f "${HOME}/project/mcp-gateway/scripts/sync-workstreams.sh" ]; then
    printf '%s\n' "${HOME}/project/mcp-gateway"
    return
  fi
}

render_plist() {
  local node_bin node_dir env_path gateway_root
  node_bin="$(resolve_node_bin)"
  node_dir="$(dirname "$node_bin")"
  env_path="${node_dir}:/opt/homebrew/bin:/usr/local/bin:${HOME}/.local/bin:${HOME}/.orbstack/bin:/usr/bin:/bin:/usr/sbin:/sbin"
  gateway_root="$(resolve_mcp_gateway_root || true)"

  cat <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.kith.agent</string>
  <key>WorkingDirectory</key>
  <string>$(xml_escape "$ROOT_DIR")</string>
  <key>ProgramArguments</key>
  <array>
    <string>$(xml_escape "$node_bin")</string>
    <string>dist/watchdog/supervisor.js</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>$(xml_escape "$env_path")</string>
    <key>HOME</key>
    <string>$(xml_escape "$HOME")</string>
EOF

  if [ -n "${KITH_PORT:-}" ]; then
    printf '    <key>KITH_PORT</key>\n    <string>%s</string>\n' "$(xml_escape "$KITH_PORT")"
  fi
  if [ -n "${KITH_WORKSPACE_DIR:-}" ]; then
    printf '    <key>KITH_WORKSPACE_DIR</key>\n    <string>%s</string>\n' "$(xml_escape "$KITH_WORKSPACE_DIR")"
  fi
  if [ -n "${KITH_SANDBOX_IMAGE:-}" ]; then
    printf '    <key>KITH_SANDBOX_IMAGE</key>\n    <string>%s</string>\n' "$(xml_escape "$KITH_SANDBOX_IMAGE")"
  fi
  if [ -n "${KITH_BROWSER_MODE:-}" ]; then
    printf '    <key>KITH_BROWSER_MODE</key>\n    <string>%s</string>\n' "$(xml_escape "$KITH_BROWSER_MODE")"
  fi
  if [ -n "${KITH_DISABLE_TOAST:-}" ]; then
    printf '    <key>KITH_DISABLE_TOAST</key>\n    <string>%s</string>\n' "$(xml_escape "$KITH_DISABLE_TOAST")"
  fi
  if [ -n "$gateway_root" ]; then
    printf '    <key>KITH_MCP_GATEWAY_ROOT</key>\n    <string>%s</string>\n' "$(xml_escape "$gateway_root")"
  fi

  cat <<EOF
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>$(xml_escape "${ROOT_DIR}/kith.log")</string>
  <key>StandardErrorPath</key>
  <string>$(xml_escape "${ROOT_DIR}/kith.log")</string>
</dict>
</plist>
EOF
}

if [ "$PRINT_PLIST" -eq 1 ]; then
  render_plist
  exit 0
fi

if [ "$(uname -s)" != "Darwin" ]; then
  echo "Error: scripts/setup-macos.sh is intended for macOS (Darwin), detected $(uname -s)." >&2
  exit 1
fi

case "$ROOT_DIR" in
  "${HOME}/Desktop"*|"${HOME}/Documents"*|"${HOME}/Downloads"*|*"Mobile Documents"*)
    echo "[warn] Project directory ($ROOT_DIR) is inside a TCC/iCloud-managed folder." >&2
    echo "[warn] Recommended location is ~/kith to avoid macOS permission prompts and iCloud SQLite corruption." >&2
    ;;
esac

NODE_BIN="$(command -v node 2>/dev/null || true)"
if [ -z "$NODE_BIN" ]; then
  echo "Error: Node.js not found. Install Node.js 22.16+ or 24+ first (e.g. brew install node@22)." >&2
  exit 1
fi

if ! "$NODE_BIN" -e "
const [maj, min] = process.versions.node.split('.').map(Number);
if (!((maj === 22 && min >= 16) || maj >= 24)) {
  console.error('Unsupported Node.js version: ' + process.versions.node + ' (require >=22.16 or >=24)');
  process.exit(1);
}
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(':memory:');
db.exec('CREATE VIRTUAL TABLE t USING fts5(x)');
"; then
  echo "Error: Node.js >=22.16 or >=24 with node:sqlite + FTS5 is required (brew install node@22)." >&2
  exit 1
fi

cd "$ROOT_DIR"
echo "[1/4] Installing dependencies..."
if ! npm ci --replace-registry-host=always; then
  echo "[info] Falling back to npmmirror registry..."
  npm ci --registry=https://registry.npmmirror.com
fi

echo "[2/4] Running architecture check, typecheck, and build..."
npm run check:arch
npm run typecheck
npm run build

if [ "$NO_SANDBOX" -eq 0 ]; then
  echo "[3/4] Checking OrbStack/Docker sandbox..."
  DOCKER_BIN="$(command -v docker 2>/dev/null || true)"
  if [ -z "$DOCKER_BIN" ]; then
    for candidate in \
      "${HOME}/.orbstack/bin/docker" \
      /usr/local/bin/docker \
      /opt/homebrew/bin/docker \
      /Applications/OrbStack.app/Contents/MacOS/xbin/docker \
      /Applications/Docker.app/Contents/Resources/bin/docker
    do
      if [ -x "$candidate" ]; then
        DOCKER_BIN="$candidate"
        break
      fi
    done
  fi

  if [ -z "$DOCKER_BIN" ] || ! "$DOCKER_BIN" info >/dev/null 2>&1; then
    echo "Error: Docker daemon is not reachable." >&2
    echo "Install and start OrbStack: brew install --cask orbstack && open -a OrbStack" >&2
    echo "Or rerun with --no-sandbox to skip container sandbox setup." >&2
    exit 1
  fi

  IMAGE="${KITH_SANDBOX_IMAGE:-local/debian:13}"
  if ! "$DOCKER_BIN" image inspect "$IMAGE" >/dev/null 2>&1; then
    if [ "$IMAGE" = "local/debian:13" ]; then
      echo "Pulling debian:13-slim and tagging local/debian:13..."
      "$DOCKER_BIN" pull debian:13-slim
      "$DOCKER_BIN" tag debian:13-slim local/debian:13
    else
      "$DOCKER_BIN" pull "$IMAGE"
    fi
  fi

  SMOKE_OUT="$("$DOCKER_BIN" run --rm --read-only --cap-drop=ALL --security-opt no-new-privileges \
    --tmpfs /tmp:rw,noexec,nosuid,size=128m --network=none "$IMAGE" sh -c 'echo kith-sandbox-ok')"
  if [ "$SMOKE_OUT" != "kith-sandbox-ok" ]; then
    echo "Error: Sandbox smoke test output unexpected: $SMOKE_OUT" >&2
    exit 1
  fi
  echo "Sandbox container check passed ($IMAGE)."
else
  echo "[3/4] Skipping sandbox check (--no-sandbox)."
fi

if [ "$NO_LAUNCHD" -eq 0 ]; then
  echo "[4/4] Installing launchd background service..."
  PLIST_DIR="${HOME}/Library/LaunchAgents"
  PLIST_PATH="${PLIST_DIR}/com.kith.agent.plist"
  GUI_DOMAIN="gui/$(id -u)"
  mkdir -p "$PLIST_DIR"
  render_plist > "$PLIST_PATH"
  launchctl bootout "${GUI_DOMAIN}/com.kith.agent" 2>/dev/null || true
  launchctl bootstrap "$GUI_DOMAIN" "$PLIST_PATH"
  launchctl kickstart -k "${GUI_DOMAIN}/com.kith.agent"

  HEALTH_OK=0
  i=0
  while [ "$i" -lt 20 ]; do
    if curl -fsS --max-time 1 "http://127.0.0.1:${PORT}/api/health" >/dev/null 2>&1; then
      HEALTH_OK=1
      break
    fi
    sleep 0.5
    i=$((i + 1))
  done
  if [ "$HEALTH_OK" -ne 1 ]; then
    echo "Error: Kith did not become healthy at http://127.0.0.1:${PORT}/api/health within 10s." >&2
    tail -n 30 "${ROOT_DIR}/kith.log" 2>/dev/null || true
    exit 1
  fi
else
  echo "[4/4] Skipping launchd service setup (--no-launchd)."
fi

echo ""
echo "Kith macOS setup complete!"
echo "  1. Pair browser: cd \"$ROOT_DIR\" && npm run pair"
echo "  2. Open Web UI:  http://127.0.0.1:${PORT}"
if [ "$NO_LAUNCHD" -eq 0 ]; then
  echo "  3. View logs:    tail -f \"${ROOT_DIR}/kith.log\""
  echo "  4. Restart:      launchctl kickstart -k \"gui/$(id -u)/com.kith.agent\""
  echo "  5. Stop/remove:  launchctl bootout \"gui/$(id -u)/com.kith.agent\""
fi
