# PagePilot

在**你已登录的浏览器**里做数据采集，并把结果交给本地脚本或 AI agent。

不依赖无头浏览器、不复刻登录态：扩展在你当前的浏览器上下文里执行，保留真实 Cookie、真实请求头与页面渲染结果。

## 它解决什么问题

| 常见做法 | 问题 | PagePilot 的做法 |
|---|---|---|
| Node 直连接口 | 拿到的是"机器指纹"，风控易识别；签名算法要逆向 | 在页面 MAIN world 调用站点自己的签名器，请求由浏览器发出 |
| 无头浏览器 | 需要重新登录、易被检测、SPA 渲染不稳 | 复用自己的浏览器，登录态天然存在 |
| 手动复制数据 | 无法批量、无法定时 | 通过本地桥提供 MCP 工具，脚本/agent 可直接调用 |

## 组成

```
extension/     浏览器扩展（MV3）：采集、抓包、页面操作、Cookie 导出
bridge/        本地桥（Node，仅 127.0.0.1）：HTTP + MCP stdio 双入口
native-host/   原生消息宿主（可选，用于纯插件模式）
sdk/           Node / Python 客户端示例
scripts/       运行时可下发的采集脚本（改脚本免重载扩展）
docs/          接入指南、调用参考、自检清单、发布说明
```

## 快速开始

```bash
# 1. 一键安装（检查 Node、生成配置、装 skill、连通自检）
./install.ps1               # Windows
./install.sh                # macOS / Linux

# 2. 启动桥（首次运行会自动生成 config/settings.json）
./start-bridge.bat          # Windows
./start-bridge.sh           # macOS / Linux

# 3. 浏览器加载扩展
#    Chrome/Edge → chrome://extensions → 开发者模式 → 加载已解压的扩展程序 → 选择 extension/

# 4. 确认连通
#    点扩展图标，弹窗应显示「桥已连接」
```

要求：Chrome/Edge **120+**、Node **18+**。

## 能做什么

| 工具 | 用途 |
|---|---|
| `collector_collect` | 采集：整页快照 / 表格行 / JSON 字段 / 自定义脚本 / 翻页驱动 |
| `collector_sniff` | 抓包：CDP Network 事件，支持子串或 `/pattern/flags` 正则过滤 |
| `collector_get_cookies` | 导出登录态（含 HttpOnly），可按标签页、按地址、按域限定范围 |
| `collector_api_call` | 在页面上下文发请求，可复用站点签名器（默认仅同源） |
| `collector_sign` | 调用页面签名器生成签名 |
| `collector_hot_eval` | 热加载采集策略（无需重载扩展） |
| `collector_tabs_ctl` | 标签页管理（关闭前支持 `dryRun` 预览） |
| `collector_status` / `list_rules` / `scripts_list` / `task` / `task_result` | 状态、规则、脚本与异步任务 |

完整参数见 `docs/调用参考-全语言.md`。

## 三种接入方式

| 方式 | 适用 | 特点 |
|---|---|---|
| **桥 + HTTP** | 任意语言的脚本 | `POST /api/collect`，token 鉴权 |
| **桥 + MCP stdio** | Claude Desktop / 支持 MCP 的 agent | 无需额外端口，进程边界即信任边界 |
| **纯插件模式**（WS / 原生消息） | 不想跑桥 | 扩展直连 `agent-server` 或原生宿主 |

## 安全边界（请先读）

- 桥只绑 `127.0.0.1`，并校验 Host 头（防 DNS rebinding）。
- **默认 token 是公开常量，不是机密**；它只区分"带 token 的调用"与"误调用"。真正的隔离依赖本机可信假设。
- 扩展声明 `<all_urls>` + `cookies` + `debugger`，等价于"可读取你所有网页与登录态"。请只在自己可控的环境使用。
- `hot_eval` / `params.script` 会在运行时执行 `scripts/` 下的代码，不要放入不可信脚本。

详见 `SECURITY.md`。

## 合规声明

本项目用于**已获授权**的数据采集与自动化。使用者需自行确保：

1. 对目标站点拥有采集授权，或采集行为符合其公开条款；
2. 遵守所在地法律法规（含个人信息保护相关要求）；
3. 不将导出的 Cookie / 签名能力用于未授权访问。

作者不对使用者的具体使用场景承担责任。

## 不适合上架 Chrome Web Store

Manifest V3 明确禁止执行扩展包之外的代码，而本项目的 `hot_eval` 与运行时脚本下发属于该范畴。因此本项目以"源码 + 本地桥"形式分发，不上架商店。

## 许可证

MIT，见 `LICENSE`。
