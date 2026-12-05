# 工具参考

桥提供 12 个工具。HTTP 通道路径为 `/api/rpc`（JSON-RPC）或专用端点；MCP 通道方法名为 `tools/call`。

## 采集类

### collector_collect

按规则或即时参数采集。

| 参数 | 类型 | 说明 |
|---|---|---|
| `rule_id` | string | 使用 rules.json 中已定义的规则 |
| `url` | string | 目标地址（无 rule_id 时使用） |
| `strategy` | string | `snapshot` / `rows` / `json_field` / `page_drive` / `run_script` / `api_call` |
| `params` | object | 策略参数 |
| `timeout_sec` | number | 等待秒数，默认 45 |
| `target_inst` | string | 只由指定实例执行（多浏览器时用） |

返回：`{ requestId, ok, data, url, title, ts }`；规则有拼写问题时附 `warnings`。

### 各策略参数

| 策略 | 关键参数 | 返回形态 |
|---|---|---|
| `snapshot` | `maxText` | `{ title, url, text, textLen }` |
| `rows` | `selector`、`max`（默认 50） | `{ selector, rowCount, total, truncated, rows: string[] }` |
| `json_field` | `path`（如 `__INITIAL_STATE__.list`） | `{ path, value }` |
| `page_drive` | `extract.rowSelector`、`extract.fields`、`pages.maxPages`、`pages.next` | `{ total, pages[], rows[], stopped }` |
| `run_script` | `script`（scripts/ 下的文件名）、`world` | 脚本返回值 |
| `api_call` | `apiUrl`、`method`、`body`、`headers`、`signerGlobal`、`allowCrossOrigin` | `{ status, body, sign }` |

`page_drive` 的 `pages.next` 支持：

```json
{ "type": "click_text", "text": "下一页" }
{ "type": "click_selector", "selector": ".next" }
{ "type": "click_page_number", "pageMode": "auto" }
```

## 抓包类

### collector_sniff

| 参数 | 说明 |
|---|---|
| `url_filter` | 子串 或 `/pattern/flags` 正则 |
| `url_prefix` | 目标页面前缀；空 = 当前活动标签页 |
| `duration_sec` | 抓包时长 |
| `reload` | 开始时是否刷新页面 |

返回：`{ count, entries[], truncated, dropped, filter: {raw, kind}, diag }`。

条目含 `method`、`url`、`status`、`mimeType`、`requestHeaders`（可选）、`postData`（可选）。

## 签名类

### collector_sign

| 参数 | 说明 |
|---|---|
| `signerGlobal` | 页面签名器的全局名（如 `window.__sign`） |
| `api` / `appId` / `v` | 传给签名器的参数 |

返回签名值。签名器实例会被复用（反复 new 会触发 token 轮换）。

### collector_api_call

在页面上下文发请求，可复用页面签名器。

| 参数 | 说明 |
|---|---|
| `apiUrl` | 目标地址；**默认必须同源** |
| `method` / `body` / `headers` | 请求参数 |
| `signerGlobal` | 复用页面签名器 |
| `allowCrossOrigin` | 跨域时须显式设为 `true` |
| `cookieDomain` | 取指定域的 Cookie；跨域时无效（会报错） |

## 登录态

### collector_get_cookies

| 参数 | 说明 |
|---|---|
| `tab_id` | **推荐**：返回该标签页当前地址生效的 Cookie |
| `url` | 按地址取 |
| `domain` | 按域取（同域所有路径） |
| （都不传） | 全部 Cookie —— 最宽，避免使用 |

返回：`data` = Cookie 数组；`meta = { scope, tab, count }`。

## 标签页

### collector_tabs_ctl

| 参数 | 说明 |
|---|---|
| `action` | `list` / `close` |
| `tabIds` / `urlPattern` / `keepUrl` | `close` 时必须给其一 |
| `dryRun` | 只返回 `wouldClose` 清单，不执行 |
| `includeExtensionPages` | 是否允许关闭扩展页（默认 false） |

## 规则与状态

| 工具 | 用途 |
|---|---|
| `collector_status` | 桥版本、扩展实例列表（含版本与在线状态）、队列统计 |
| `collector_list_rules` | 列出规则；规则文件损坏时报明确原因 |
| `collector_scripts_list` | 列出 `scripts/` 下可下发的脚本 |
| `collector_task` | 提交异步任务，立即返回 task_id |
| `collector_task_result` | 按 task_id 取结果（保留 10 分钟） |

## 错误码

| 现象 | 含义 |
|---|---|
| `401 bad token` | token 与 `config/settings.json` 不一致 |
| `403 只允许通过 127.0.0.1 访问` | Host 头不符（防 DNS rebinding） |
| `504 超时` | 扩展未在线或未响应 |
| `TRANSPORT_LOST` | 纯插件模式的对端断开 |
| `规则文件有问题` | rules.json 语法错误或顶层不是对象 |
