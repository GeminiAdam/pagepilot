# 安装（给 agent 与人类同一份）

目标状态：**桥能起来、扩展已加载、skill 已就位**。三步中只有第 2 步必须人工完成。

---

## 如果你是 agent

按顺序执行，每步都要验证。**不要跳过验证直接进入下一步。**

### 步骤 1：拉取代码

```bash
git clone https://github.com/GeminiAdam/pagepilot.git
cd pagepilot
```

若代理不通：`git -c "http.https://github.com.proxy=" clone ...`

### 步骤 2：跑安装脚本

```bash
# Windows
powershell -ExecutionPolicy Bypass -File install.ps1
# macOS / Linux
./install.sh
```

脚本做四件事（幂等，可重复跑）：

| 步骤 | 内容 | 失败时 |
|---|---|---|
| 1 | 检查 Node ≥ 18 | 提示安装 Node，终止 |
| 2 | 若缺 `config/settings.json` 则生成 | 用内置默认值 |
| 3 | 复制 `skills/pagepilot` 到 `%USERPROFILE%\.workbuddy\skills` | 目录不存在则跳过（未装 WorkBuddy） |
| 4 | 启动桥 → 探 `/api/health` → 关掉 | 报端口不通 |

**验证点**：末尾出现 `bridge healthy on 127.0.0.1:47891`。

### 步骤 3：人工加载扩展（agent 无法代做）

把下面这句转告用户，等其确认：

> 打开 `chrome://extensions` → 右上角开启「开发者模式」→「加载已解压的扩展程序」→ 选择 `<项目路径>\extension` 文件夹 → 回到扩展弹窗，应显示「桥已连接」。

原因：Chrome 137+ 已移除命令行加载扩展（`--load-extension`），只能用 GUI 加载。若 agent 具备 computer-use 能力，可自行操作，但需用户授权。

### 步骤 4：验收

```bash
# 启动桥（前台或后台均可）
./start-bridge.bat

# 健康检查
curl -s http://127.0.0.1:47891/api/health

# 确认扩展在线（instances 非空）
curl -s -X POST "http://127.0.0.1:47891/api/rpc?token=<token>" \
  -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"collector_status","arguments":{}}}'
```

**通过标准**：`/api/health` 返回 `ok:true`；`collector_status` 的 `instances` 至少 1 条且 `online:true`。

未通过时的排查顺序：桥进程是否在跑 → 端口是否被占 → token 是否一致 → 扩展是否加载 → 扩展弹窗是否显示已连接。

---

## 如果你是人类

### Windows

```powershell
# 1. 安装脚本
powershell -ExecutionPolicy Bypass -File install.ps1

# 2. 启动桥
.\start-bridge.bat

# 3. 加载扩展
#    chrome://extensions -> 开发者模式 -> 加载已解压的扩展程序 -> 选 extension 目录
```

### macOS / Linux

```bash
# 1. 安装脚本
./install.sh

# 2. 启动桥
./start-bridge.sh

# 3. 加载扩展
#    chrome://extensions -> 开发者模式 -> 加载已解压的扩展程序 -> 选 extension 目录
```

### 可选：纯插件模式（不跑桥）

```powershell
# 注册原生消息宿主
powershell -ExecutionPolicy Bypass -File installer\install-extension.ps1
powershell -ExecutionPolicy Bypass -File native-host\install-host.ps1

# 或启动 WS 服务
node sdk/node/agent-server.mjs
```

---

## 两个安装脚本

| 脚本 | 平台 | 内容 |
|---|---|---|
| `install.ps1` | Windows | Node 检查、生成配置、装 skill、可选原生宿主、连通自检 |
| `install.sh` | macOS / Linux | 同上（`--skip-skill` / `--with-native-host` / `--no-check`） |

两者都幂等，可重复执行。

## 依赖

| 组件 | 版本 | 说明 |
|---|---|---|
| Node.js | ≥ 18 | 桥与原生宿主 |
| Chrome / Edge | ≥ 120 | 扩展要求 `minimum_chrome_version: 120` |
| WorkBuddy | 可选 | 仅用于自动装 skill |

## 目录结构

```
pagepilot/
  extension/        浏览器扩展（加载这个目录）
  bridge/           本地桥（Node）
  native-host/      原生消息宿主（可选）
  sdk/              Node / Python 客户端
  scripts/          运行时可下发的采集脚本
  skills/pagepilot/ agent skill（install.ps1 会安装）
  config/           settings.json（首次运行生成，不入库）
```

### 原生宿主启动器

| 文件 | 平台 | 作用 |
|---|---|---|
| `native-host/host.bat` | Windows | 用 `%~dp0` 定位目录后调用 node |
| `native-host/host.sh` | macOS / Linux | 同上，`exec node pagepilot-host.js`，日志走 stderr |

`--with-native-host` 会按平台自动写入浏览器的 `NativeMessagingHosts` 目录（Chrome / Chromium / Edge 各自一份），并校验清单可解析、`path` 存在。

## 卸载

```powershell
# 移除扩展：chrome://extensions 中点"移除"
# 移除原生宿主
powershell -ExecutionPolicy Bypass -File native-host\uninstall-host.ps1
# 移除 skill
Remove-Item "$env:USERPROFILE\.workbuddy\skills\pagepilot" -Recurse -Force
# 移除本地数据
Remove-Item config\settings.json, config\hot-strategies.json -Force
```

## 常见安装问题

| 现象 | 原因 | 修法 |
|---|---|---|
| `node` 不是内部命令 | 未装 Node 或未进 PATH | 装 Node 18+，重开终端 |
| 桥端口被占 | 上一个桥没退 | `netstat -ano \| findstr 47891`，结束对应进程 |
| 扩展显示「桥未连接」 | token 不一致或桥未启动 | 对齐 `config/settings.json` 与扩展设置页 |
| 扩展被自动关闭 | 用了注册表方式装非商店扩展 | 改用「加载已解压」，并跑 `installer\uninstall-extension.ps1` 清注册表 |
| `git clone` 报代理错误 | 全局 git 配了失效代理 | 加 `-c "http.https://github.com.proxy="` |
