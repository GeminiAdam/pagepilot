#!/usr/bin/env bash
# ============================================================
# PagePilot 一键安装（macOS / Linux），幂等，可重复执行
#
# 做四件事：
#   1) 检查 Node 版本（>= 18）
#   2) 生成 config/settings.json（若不存在）
#   3) 把 skills/pagepilot 复制到 ~/.workbuddy/skills
#   4) 启动桥做一次连通自检，然后关掉
#
# 扩展必须人工加载（Chrome 137+ 已移除 --load-extension）：
#   chrome://extensions -> 开发者模式 -> 加载已解压的扩展程序 -> 选 extension 目录
#
# 用法：
#   ./install.sh
#   ./install.sh --skip-skill         # 不装 skill
#   ./install.sh --with-native-host   # 同时注册原生消息宿主
#   ./install.sh --no-check           # 跳过连通自检
# ============================================================
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$ROOT"

SKIP_SKILL=0
WITH_NATIVE=0
NO_CHECK=0
FAIL=0

for arg in "$@"; do
  case "$arg" in
    --skip-skill) SKIP_SKILL=1 ;;
    --with-native-host) WITH_NATIVE=1 ;;
    --no-check) NO_CHECK=1 ;;
    -h|--help)
      sed -n '2,20p' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *) echo "未知参数: $arg（用 --help 查看）"; exit 2 ;;
  esac
done

step() { printf '\n[%s] %s\n' "$1" "$2"; }
ok()   { printf '    OK   %s\n' "$1"; }
warn() { printf '    WARN %s\n' "$1"; }
bad()  { printf '    FAIL %s\n' "$1"; FAIL=$((FAIL + 1)); }

# ---------- 1. Node ----------
step '1/4' 'check Node.js'
if ! command -v node >/dev/null 2>&1; then
  bad '未找到 Node.js，请安装 18+ 后重试：https://nodejs.org'
else
  NODE_V="$(node -v | sed 's/^v//')"
  NODE_MAJOR="${NODE_V%%.*}"
  if [ "$NODE_MAJOR" -lt 18 ]; then
    bad "Node ${NODE_V} 过低（需要 18+）"
  else
    ok "node ${NODE_V}"
  fi
fi

# ---------- 2. config ----------
step '2/4' 'prepare config/settings.json'
CFG="$ROOT/config/settings.json"
if [ -f "$CFG" ]; then
  ok 'already exists, kept as-is'
elif [ -f "$ROOT/config/settings.example.json" ]; then
  mkdir -p "$ROOT/config"
  cp "$ROOT/config/settings.example.json" "$CFG"
  ok 'created from settings.example.json'
else
  mkdir -p "$ROOT/config"
  cat > "$CFG" <<'JSON'
{
  "port": 47891,
  "token": "pp-bd13a47d861029cca9a9f3c2",
  "rulesPath": "extension/configs/rules.json",
  "scriptsDir": "scripts",
  "hotPath": "config/hot-strategies.json",
  "bridgeVersion": "1.0.0",
  "resultOut": "config/last-result.json"
}
JSON
  ok 'created with defaults'
fi

# ---------- 3. skill ----------
step '3/4' 'install skill (pagepilot)'
if [ "$SKIP_SKILL" -eq 1 ]; then
  warn 'skipped (--skip-skill)'
elif [ ! -d "$ROOT/skills/pagepilot" ]; then
  warn 'skills/pagepilot 不存在，跳过'
elif [ ! -d "$HOME/.workbuddy/skills" ]; then
  warn "$HOME/.workbuddy/skills 不存在（未安装 WorkBuddy？），跳过"
else
  rm -rf "$HOME/.workbuddy/skills/pagepilot"
  cp -R "$ROOT/skills/pagepilot" "$HOME/.workbuddy/skills/pagepilot"
  ok "installed to $HOME/.workbuddy/skills/pagepilot"
fi

# ---------- 4. native host ----------
step '4/4' 'native messaging host'
if [ "$WITH_NATIVE" -eq 1 ]; then
  HOST_DIR="$HOME/.config/google-chrome/NativeMessagingHosts"
  MANIFEST="$ROOT/native-host/com.pagepilot.host.json"
  if [ -f "$MANIFEST" ]; then
    mkdir -p "$HOST_DIR"
    # 把模板里的占位路径替换成本机绝对路径
    sed "s|__HOST_BAT_ABSOLUTE_PATH__|$ROOT/native-host/host.sh|" "$MANIFEST" > "$HOST_DIR/com.pagepilot.host.json"
    chmod +x "$ROOT/native-host/host.sh" 2>/dev/null || true
    ok "registered to $HOST_DIR"
    warn '原生宿主模板中的 path 指向 .bat 占位，请在 macOS/Linux 上确认 host.sh 存在'
  else
    warn 'native-host/com.pagepilot.host.json 不存在'
  fi
else
  warn 'skipped (加 --with-native-host 启用 WS/原生传输)'
fi

# ---------- 自检 ----------
if [ "$NO_CHECK" -eq 0 ] && command -v node >/dev/null 2>&1; then
  printf '\n[check] start bridge and probe /api/health\n'
  PORT="$(node -e "try{process.stdout.write(String(require('./config/settings.json').port))}catch(e){process.stdout.write('47891')}")"
  node bridge/bridge.js --config config/settings.json --no-mcp >/tmp/pp-bridge-check.log 2>&1 &
  BRIDGE_PID=$!
  HEALTHY=0
  for _ in $(seq 1 20); do
    sleep 0.4
    if node -e "const http=require('http');http.get('http://127.0.0.1:$PORT/api/health',r=>{process.exit(r.statusCode===200?0:1)}).on('error',()=>process.exit(1))" 2>/dev/null; then
      HEALTHY=1
      break
    fi
  done
  kill "$BRIDGE_PID" 2>/dev/null || true
  wait "$BRIDGE_PID" 2>/dev/null || true
  if [ "$HEALTHY" -eq 1 ]; then
    ok "bridge healthy on 127.0.0.1:$PORT"
  else
    bad "bridge did not answer on port $PORT（日志：/tmp/pp-bridge-check.log）"
  fi
fi

# ---------- 后续步骤 ----------
printf '\nNext steps\n'
printf '  1) 加载扩展（人工一次）\n'
printf '       chrome://extensions -> 开启开发者模式 -> 加载已解压的扩展程序 -> 选择 extension 目录\n'
printf '  2) 启动桥：./start-bridge.sh\n'
printf '  3) 打开扩展弹窗，应显示「桥已连接」\n'

if [ "$FAIL" -gt 0 ]; then
  printf '\n%d step(s) failed.\n' "$FAIL"
  exit 1
fi
printf '\nDone.\n'
