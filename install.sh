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
  MANIFEST="$ROOT/native-host/com.pagepilot.host.json"
  LAUNCHER="$ROOT/native-host/host.sh"

  if [ ! -f "$MANIFEST" ]; then
    bad 'native-host/com.pagepilot.host.json 不存在'
  elif [ ! -f "$LAUNCHER" ]; then
    bad "找不到启动器: $LAUNCHER"
  else
    chmod +x "$LAUNCHER" 2>/dev/null || true

    # 按平台列出浏览器的 NativeMessagingHosts 目录；只注册已安装的浏览器
    case "${OSTYPE:-}" in
      darwin*) IS_MAC=1 ;;
      *) IS_MAC=0 ;;
    esac
    if [ "$IS_MAC" -eq 1 ]; then
      BASES=(
        "$HOME/Library/Application Support/Google/Chrome"
        "$HOME/Library/Application Support/Chromium"
        "$HOME/Library/Application Support/Microsoft Edge"
      )
    else
      BASES=(
        "$HOME/.config/google-chrome"
        "$HOME/.config/chromium"
        "$HOME/.config/microsoft-edge"
      )
    fi

    REGISTERED=0
    for BASE in "${BASES[@]}"; do
      [ -d "$BASE" ] || continue
      TARGET="$BASE/NativeMessagingHosts"
      mkdir -p "$TARGET"
      sed "s|__HOST_BAT_ABSOLUTE_PATH__|$LAUNCHER|" "$MANIFEST" > "$TARGET/com.pagepilot.host.json"
      # 校验生成的清单是合法 JSON 且 path 存在
      # 在 Git Bash 等环境下 POSIX 路径 Node 读不了，用 cygpath 转一次（真机 macOS/Linux 无此问题）
      JF="$TARGET/com.pagepilot.host.json"
      JF_CHECK="$JF"
      command -v cygpath >/dev/null 2>&1 && JF_CHECK="$(cygpath -w "$JF")"
      if node -e "
        const fs=require('fs');
        const m=JSON.parse(fs.readFileSync(process.argv[1],'utf8'));
        const p=process.platform==='win32' && process.argv[2] ? process.argv[2] : m.path;
        if(!fs.existsSync(p)) { console.error('path 不存在: '+p); process.exit(1); }
        if(!Array.isArray(m.allowed_origins)||!m.allowed_origins.length){console.error('allowed_origins 为空');process.exit(1);}
      " "$JF_CHECK" "$(command -v cygpath >/dev/null 2>&1 && cygpath -w "$LAUNCHER" || echo '')" 2>&1 | head -2; then
        ok "registered: $TARGET"
        REGISTERED=$((REGISTERED + 1))
      else
        bad "清单校验失败: $TARGET"
      fi
    done

    if [ "$REGISTERED" -eq 0 ]; then
      warn '未发现 Chrome/Chromium/Edge 的配置目录，未注册任何宿主'
      warn '手动注册示例（Chrome）：'
      warn "  mkdir -p ~/.config/google-chrome/NativeMessagingHosts"
      warn "  sed 's|__HOST_BAT_ABSOLUTE_PATH__|$LAUNCHER|' $MANIFEST > ~/.config/google-chrome/NativeMessagingHosts/com.pagepilot.host.json"
    fi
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
