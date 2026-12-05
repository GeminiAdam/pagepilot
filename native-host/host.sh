#!/usr/bin/env bash
# ============================================================
# PagePilot Native Messaging Host launcher (macOS / Linux)
# Chrome/Edge 启动本脚本；stdin/stdout 即原生消息管道。
# 注意：只能向 stdout 写消息，日志一律写 stderr。
# ============================================================
set -u

HOST_DIR="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd)"

if ! command -v node >/dev/null 2>&1; then
  echo "[pagepilot] node not found; install Node.js 18+ and add it to PATH" >&2
  exit 1
fi

exec node "$HOST_DIR/pagepilot-host.js" "$@"
