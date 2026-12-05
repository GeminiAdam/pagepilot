#!/usr/bin/env bash
# token 为公开的默认本地对等密钥（不是机密）：仅用于区分带 token 的调用。
# 需要更强隔离时，改 config/settings.json 的 token，并在扩展设置页手动填入同一值。
# PagePilot 桥启动脚本 (macOS / Linux)
# 约定：config/settings.json 里的所有路径都是相对项目根的相对路径，
#       桥会以「bridge/ 的上一级 = 项目根」为基准解析，因此在任意 cwd 启动都指向同一份文件。
set -e
cd "$(dirname "$0")"

if [ ! -f "config/settings.json" ]; then
  echo "[PagePilot] 未找到 config/settings.json，自动生成默认配置..."
  mkdir -p config
  node -e "const fs=require('fs'),crypto=require('crypto');
    const c={port:47891,token:'pp-bd13a47d861029cca9a9f3c2',
      rulesPath:'extension/configs/rules.json',
      scriptsDir:'scripts',
      hotPath:'config/hot-strategies.json',
      bridgeVersion:'1.0.0',resultOut:'config/last-result.json'};
    fs.writeFileSync('config/settings.json',JSON.stringify(c,null,2));
    console.log('已生成 config/settings.json');"
fi

exec node bridge/bridge.js --config config/settings.json
