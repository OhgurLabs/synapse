#!/bin/bash
# ExecStartPre: free ONLY the Synapse listen port, and only if the listener
# is this orchestrator. Host-wide pgrep of provider CLIs / mcp-server.js /
# test-api-server is intentionally absent — those patterns kill unrelated
# tooling and any other listener on the box.

set -euo pipefail

PORT="${SYNAPSE_SERVER_PORT:-8080}"
SELF=$$

if ! [[ "$PORT" =~ ^[0-9]+$ ]] || [ "$PORT" -lt 1 ] || [ "$PORT" -gt 65535 ]; then
  echo "Invalid SYNAPSE_SERVER_PORT: $PORT" >&2
  exit 1
fi

if ! command -v lsof >/dev/null 2>&1; then
  echo "lsof not available; skipping Synapse port check for $PORT"
  exit 0
fi

PIDS=$(lsof -nP -tiTCP:"$PORT" -sTCP:LISTEN 2>/dev/null || true)
for pid in $PIDS; do
  [ "$pid" = "$SELF" ] && continue
  [ "$pid" = "$PPID" ] && continue
  cmd=$(ps -p "$pid" -o args= 2>/dev/null || true)
  case "$cmd" in
    *src/orchestrator.js*)
      echo "Freeing Synapse port $PORT (pid $pid)"
      kill "$pid" 2>/dev/null || true
      sleep 1
      if kill -0 "$pid" 2>/dev/null; then
        kill -9 "$pid" 2>/dev/null || true
      fi
      ;;
    *)
      echo "Port $PORT held by non-Synapse pid $pid; not killing" >&2
      ;;
  esac
done

exit 0
