#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd -P)"
ROOT_REAL="$(cd "$SCRIPT_DIR/.." && pwd -P)"

CONTAINER_NAME="${KITH_BROWSER_CONTAINER_NAME:-kith-browser}"
IMAGE_NAME="${KITH_BROWSER_IMAGE:-kith-browser:local}"
CDP_PORT="${KITH_BROWSER_CDP_PORT:-9222}"
NOVNC_PORT="${KITH_BROWSER_NOVNC_PORT:-6080}"
VNC_PASSWORD="${KITH_BROWSER_VNC_PASSWORD:-}"
MEMORY_LIMIT="${KITH_BROWSER_MEMORY:-2g}"
CPU_LIMIT="${KITH_BROWSER_CPUS:-2}"
NOVNC_URL="http://127.0.0.1:${NOVNC_PORT}/vnc.html?autoconnect=true&resize=scale"

resolve_proxy_url() {
  local raw="${KITH_CONTAINER_BROWSER_PROXY:-}"
  if [ "$raw" = "none" ] || [ "$raw" = "direct" ]; then
    return 0
  fi
  if [ -n "$raw" ]; then
    printf '%s\n' "$raw"
    return 0
  fi
  if [ "$(uname -s)" = "Darwin" ] && command -v scutil >/dev/null 2>&1; then
    scutil --proxy 2>/dev/null | python3 -c '
import re, sys
data = dict(re.findall(r"^\s*([A-Za-z0-9_]+)\s*:\s*(\S+)\s*$", sys.stdin.read(), re.M))
def fmt(scheme, host_key, port_key):
    h, p = data.get(host_key), data.get(port_key)
    if not h or not p:
        return ""
    if h in ("127.0.0.1", "localhost", "::1", "[::1]"):
        h = "host.docker.internal"
    return f"{scheme}://{h}:{p}"
if data.get("HTTPEnable") == "1":
    print(fmt("http", "HTTPProxy", "HTTPPort"))
elif data.get("HTTPSEnable") == "1":
    print(fmt("http", "HTTPSProxy", "HTTPSPort"))
elif data.get("SOCKSEnable") == "1":
    print(fmt("socks5", "SOCKSProxy", "SOCKSPort"))
' 2>/dev/null || true
  fi
}


# Share the local browser validator; never pass embedded credentials to Docker/Chromium.
normalize_container_proxy() {
  node --input-type=module -e '
    import {readFileSync} from "node:fs";
    import {pathToFileURL} from "node:url";
    try {
      const raw=readFileSync(0,"utf8").trim();
      if(raw){
        const {proxyDriverOptions}=await import(pathToFileURL(process.argv[1]).href);
        const u=new URL(proxyDriverOptions(raw).uri);
        if(u.username||u.password)throw Error();
        process.stdout.write(u.protocol+"//"+u.host);
      }
    }catch{console.error("Invalid or authenticated browser proxy; no container started");process.exitCode=1;}
  ' "$ROOT_REAL/src/contracts/configured-proxy.ts"
}

resolve_workspace_real() {
  local raw="${KITH_WORKSPACE_DIR:-$ROOT_REAL/workspace}"
  mkdir -p "$raw"
  (cd "$raw" && pwd -P)
}

wait_for_ready() {
  local cdp_url="http://127.0.0.1:${CDP_PORT}/json/version"
  local vnc_url="http://127.0.0.1:${NOVNC_PORT}/vnc.html"
  local i=0
  while [ "$i" -lt 60 ]; do
    if curl -fsS --max-time 2 "$cdp_url" >/dev/null 2>&1 \
      && curl -fsS --max-time 2 -o /dev/null "$vnc_url" 2>/dev/null; then
      return 0
    fi
    i=$((i + 1))
    sleep 0.25
  done
  return 1
}

print_status() {
  if docker ps -a --format '{{.Names}}' | grep -Fxq "$CONTAINER_NAME"; then
    docker ps -a --filter "name=^/${CONTAINER_NAME}$" --format 'Container: {{.Names}} | Status: {{.Status}} | Ports: {{.Ports}}'
  else
    echo "Container: ${CONTAINER_NAME} (not created)"
  fi
  if curl -fsS --max-time 2 "http://127.0.0.1:${CDP_PORT}/json/version"; then
    echo
  else
    echo "CDP: http://127.0.0.1:${CDP_PORT} (unreachable)"
  fi
  local vnc_code
  vnc_code="$(curl -sS -o /dev/null -w '%{http_code}' --max-time 2 "http://127.0.0.1:${NOVNC_PORT}/vnc.html" 2>/dev/null || echo 000)"
  echo "noVNC GUI: ${NOVNC_URL} (HTTP ${vnc_code})"
}

usage() {
  cat <<'EOF'
Usage: bash scripts/browser-container.sh <command>

Commands:
  up [--build]   Build image (if missing or --build) and start isolated Chromium + noVNC container
  down           Stop and remove the browser container (preserves workspace profile)
  restart        Restart the browser container and wait for CDP + noVNC readiness
  status         Show container state, CDP /json/version, and noVNC GUI URL
  logs           Show recent container logs

Environment variables:
  KITH_BROWSER_CONTAINER_NAME   Container name (default: kith-browser)
  KITH_BROWSER_IMAGE            Image tag (default: kith-browser:local)
  KITH_BROWSER_CDP_PORT         Host loopback CDP port (default: 9222)
  KITH_BROWSER_NOVNC_PORT       Host loopback noVNC port (default: 6080)
  KITH_BROWSER_VNC_PASSWORD     Optional VNC password for x11vnc
  KITH_BROWSER_MEMORY           Memory limit (default: 2g)
  KITH_BROWSER_CPUS             CPU limit (default: 2)
  KITH_CONTAINER_BROWSER_PROXY  Optional proxy URL; auto-detects macOS proxy (set "none" for direct)
  KITH_WORKSPACE_DIR            Workspace directory (default: ./workspace)
EOF
}

cmd="${1:-}"
shift || true

case "$cmd" in
  up)
    FORCE_BUILD=0
    for arg in "$@"; do
      case "$arg" in
        --build) FORCE_BUILD=1 ;;
        -h|--help) usage; exit 0 ;;
        *) echo "Unknown option: $arg" >&2; usage >&2; exit 1 ;;
      esac
    done

    ACTIVE_PROXY="$(resolve_proxy_url | normalize_container_proxy)"
    docker info >/dev/null 2>&1 || { echo "Docker/OrbStack is not running." >&2; exit 1; }

    if [ "$FORCE_BUILD" -eq 1 ] || ! docker image inspect "$IMAGE_NAME" >/dev/null 2>&1; then
      echo "Building ${IMAGE_NAME}..."
      docker build -t "$IMAGE_NAME" "$SCRIPT_DIR/browser-container"
    fi

    WORKSPACE_REAL="$(resolve_workspace_real)"
    PROFILE_DIR="${WORKSPACE_REAL}/browser-profiles/container"
    ARTIFACTS_DIR="${WORKSPACE_REAL}/artifacts"
    SANDBOX_DIR="${WORKSPACE_REAL}/sandbox"
    mkdir -p "$PROFILE_DIR" "$ARTIFACTS_DIR" "$SANDBOX_DIR"

    docker rm -f "$CONTAINER_NAME" >/dev/null 2>&1 || true

    run_args=(
      -d
      --name "$CONTAINER_NAME"
      --restart unless-stopped
      -p "127.0.0.1:${CDP_PORT}:9222"
      -p "127.0.0.1:${NOVNC_PORT}:6080"
      --memory "$MEMORY_LIMIT"
      --cpus "$CPU_LIMIT"
      --shm-size=1g
      --pids-limit=256
      --cap-drop=ALL
      --security-opt=no-new-privileges:true
      --add-host=host.docker.internal:host-gateway
      -v "${PROFILE_DIR}:/data/browser-profile"
      -v "${ARTIFACTS_DIR}:${ARTIFACTS_DIR}:ro"
      -v "${SANDBOX_DIR}:${SANDBOX_DIR}:ro"
    )
    if [ -n "$ACTIVE_PROXY" ]; then
      run_args+=(-e "BROWSER_PROXY_URL=${ACTIVE_PROXY}")
    fi
    if [ -n "$VNC_PASSWORD" ]; then
      run_args+=(-e "VNC_PASSWORD=${VNC_PASSWORD}")
    fi

    docker run "${run_args[@]}" "$IMAGE_NAME" >/dev/null

    if wait_for_ready; then
      echo "Browser container ready on http://127.0.0.1:${CDP_PORT} (configured proxy: $(if [ -n "$ACTIVE_PROXY" ]; then echo yes; else echo no; fi))"
      print_status
    else
      echo "Browser container failed to expose CDP/noVNC on 127.0.0.1:${CDP_PORT}/${NOVNC_PORT}" >&2
      docker logs --tail 50 "$CONTAINER_NAME" >&2 || true
      exit 1
    fi
    ;;
  down)
    docker rm -f "$CONTAINER_NAME" >/dev/null 2>&1 || true
    echo "Stopped and removed ${CONTAINER_NAME} (profile preserved)."
    ;;
  restart)
    docker restart "$CONTAINER_NAME" >/dev/null
    if wait_for_ready; then
      echo "Browser container restarted and ready."
      print_status
    else
      echo "Browser container failed to become ready after restart." >&2
      docker logs --tail 50 "$CONTAINER_NAME" >&2 || true
      exit 1
    fi
    ;;
  status)
    print_status
    ;;
  logs)
    docker logs --tail 100 "$CONTAINER_NAME"
    ;;
  -h|--help|"")
    usage
    [ -n "$cmd" ] || exit 1
    ;;
  *)
    echo "Unknown command: $cmd" >&2
    usage >&2
    exit 1
    ;;
esac
