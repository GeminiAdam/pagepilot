---
name: "pagepilot"
description: 在用户已登录的浏览器里采集数据、抓包、导出登录态。当任务需要从需要登录的网站取数据、抓取 XHR 接口、复用页面签名器发请求、或批量翻页采集时使用。通过本地桥暴露 MCP 工具（collector_*）。
description_zh: "用本地浏览器采集需要登录的数据：抓包、翻页、签名请求、导出登录态"
version: 1.0.0
allowed-tools: Bash,Read
metadata:
  tags:
    - "web scraping"
    - "browser automation"
    - "mcp"
    - "capture"
---

# PagePilot

通过本地桥调用用户**自己浏览器**里已登录的页面，完成采集、抓包、签名请求。不启动无头浏览器，不复制 Cookie。

## 前置检查（每次会话先做一次）

```bash
# 桥是否在跑；返回 ok:true 即可用
curl -s "http://127.0.0.1:47891/api/health"
```

不在跑时提示用户启动：`./start-bridge.bat`（Windows）或 `./start-bridge.sh`。

工具名分布在两个通道：

| 通道 | 调用方式 |
|---|---|
| 桥 HTTP | `POST http://127.0.0.1:47891/api/collect?token=<token>` 等 |
| MCP stdio | 桥进程的 stdin/stdout（换行分隔 JSON-RPC） |

token 与端口见 `config/settings.json`。

## 工具选择决策树

```
要取什么？
├─ 页面上的结构化内容
│   ├─ 一次取完（列表/表格）      → collector_collect  strategy=rows
│   ├─ 需要滚动/点击才出现         → collector_collect  strategy=page_drive（带 steps）
│   ├─ 整页正文                   → collector_collect  strategy=snapshot
│   └─ 页面全局变量里的 JSON 状态   → collector_collect  strategy=json_field
├─ 接口数据
│   ├─ 只知道接口地址、要带签名     → collector_collect  strategy=api_call
│   ├─ 要先看站点怎么发请求         → collector_sniff（先抓包，再重放）
│   └─ 只要签名值                  → collector_sign
└─ 其它
    ├─ 登录态（Cookie/Token）      → collector_get_cookies（必须传 tab_id）
    └─ 关闭/列出标签页             → collector_tabs_ctl（先 dryRun）
```

## 参数契约（最容易写错的四条）

**1. 行选择器的位置因策略而异**

| 策略 | 字段 | 返回 |
|---|---|---|
| `rows` | `params.selector`（**不是** `rowSelector`） | 字符串数组 |
| `page_drive` | `params.extract.rowSelector` | 对象数组（含 `_rowText` 与 fields） |

写错不会报错，只会静默回退到 `tr` 抓整表（连表头一起）。桥端会返回 `warnings` 提示。

**2. `url_filter` 是两套语义**

```json
"url_filter": "/api/order"          // 子串匹配（默认）
"url_filter": "/\\/api\\/(order|list)/i"  // /pattern/flags 才是正则
```

裸写 `api|order`、`\.json` 会按字面量匹配，一条也抓不到。非法正则直接报错。

**3. Cookie 要限定范围**

```json
{ "name": "collector_get_cookies", "arguments": { "tab_id": 7 } }
```

`tab_id` > `url` > `domain` > 全部。**不传参数会返回整个浏览器的 Cookie**，不要这样调用。
返回 `data` 是数组，`meta.scope` 标明范围。

**4. 关标签页先预览**

```json
{ "action": "close", "urlPattern": "example\\.com", "dryRun": true }
```

先拿 `wouldClose` 清单确认，再去掉 `dryRun` 执行。内部页（`chrome://`、扩展页）默认受保护。

## 安全红线

| 红线 | 说明 |
|---|---|
| 不批量导出全量 Cookie | 必须用 `tab_id` 限定到具体页面 |
| `api_call` 默认同源 | 跨域需显式 `allowCrossOrigin: true`，且跨域无法携带页面 Cookie |
| 破坏性操作先 dryRun | `tabs_ctl` 关闭标签页不可撤销 |
| 采集节奏 | 翻页间隔默认 ≥0.5s，风控严的站点显式调高（8~15s） |
| 授权范围 | 只采集用户有权限的数据，不绕过登录与访问控制 |

## 详细文档

| 文件 | 内容 |
|---|---|
| `references/tools.md` | 12 个工具的参数、返回值、错误码 |
| `references/recipes.md` | 常见任务流程：列表采集、翻页、抓包重放、导出登录态 |
| `references/troubleshooting.md` | 报错 → 原因 → 修法 |

## 典型调用

```bash
# 列表采集
curl -s -X POST "http://127.0.0.1:47891/api/collect?token=$TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"url":"https://example.com/list","strategy":"rows","params":{"selector":"table tbody tr"}}'

# 抓包定位接口
curl -s -X POST "http://127.0.0.1:47891/api/sniff?token=$TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"url_filter":"/\\/api\\//i","duration_sec":15}'
```
