# 排错

## 连不上桥

| 现象 | 原因 | 修法 |
|---|---|---|
| `curl /api/health` 无响应 | 桥未启动 | 运行 `start-bridge.bat` / `.sh` |
| `401 bad token` | token 不一致 | 对齐 `config/settings.json` 与扩展设置页 |
| `403 只允许通过 127.0.0.1 访问` | Host 头不符 | 用 `127.0.0.1` 或 `localhost` 访问，不要用域名 |
| `504 超时（扩展是否在线？）` | 扩展未加载或未连桥 | 看扩展弹窗是否显示「桥已连接」 |

## 采集为空或数量不对

| 现象 | 原因 | 修法 |
|---|---|---|
| `rows` 返回数量 = 页面行数 + 1，首行是表头 | 用了 `rowSelector`（无效），回退到 `tr` | 改用 `params.selector` |
| `rows` 返回 50 条整 | 触发默认上限 | 传更大的 `max`，或看 `truncated` |
| `snapshot` 正文为空 | 内容在 iframe 或懒加载 | 用 `page_drive` 先滚动，或指定 iframe |
| 选择器在控制台有效，工具里为 0 | 注入在 ISOLATED world，页面变量不可见 | 需要页面对象时设 `world: "MAIN"` |
| `world:"main"` 仍拿不到页面变量 | 大小写已兼容，但仍需页面已加载完成 | 用 `page_drive`，它会等 `status=complete` |

## 翻页相关

| 现象 | 原因 | 修法 |
|---|---|---|
| `stopped: "翻页失败: 未找到"` | 下一页按钮选择器/文案不匹配 | 改用 `click_selector`，或确认文案（如「下一页」vs「>」） |
| 每页数据重复 | `keyField` 不稳定或页面未切换完 | 用唯一字段作 `keyField`；提高 `delaySec` |
| 只翻了 1 页 | `maxPages` 默认 1 | 显式设 `maxPages` |
| 中途 `ok:false` 但带 `partial:true` | 标签页被关或脚本异常 | 用返回的已采数据，重新采集剩余页 |

## 抓包相关

| 现象 | 原因 | 修法 |
|---|---|---|
| 抓到 0 条 | `url_filter` 写成了裸正则片段 | 改成 `/pattern/flags` 形式 |
| 报「url_filter 正则无效」 | 斜杠形式但语法错误 | 检查括号转义 |
| `truncated: true` | 超过 60 条上限 | 缩小 `url_filter` 或缩短 `duration_sec` |
| 抓不到已发生的请求 | 抓包只记录开始后的事件 | 设 `reload: true` 重新触发 |

## 请求相关

| 现象 | 原因 | 修法 |
|---|---|---|
| 「目标跨域…默认拒绝」 | `api_call` 默认仅同源 | 加 `params.allowCrossOrigin: true`（注意带不了页面 Cookie） |
| 「跨域请求无法携带页面 Cookie」 | 浏览器禁止设置 Cookie 头 | 把 `apiUrl` 改为同源，或去掉 `cookieDomain` |
| 「页面签名器不可用」 | `signerGlobal` 名称不对 | 先用 `run_script` 探测 `window` 上的候选函数名 |
| 签名突然失效 | 反复 new 签名器导致 token 轮换 | 复用实例（工具已做缓存，不要自己 new） |

## 规则文件

| 现象 | 原因 | 修法 |
|---|---|---|
| 「规则文件有问题：… 不是合法 JSON」 | rules.json 少逗号/多逗号 | 修 JSON；空文件是允许的 |
| 「规则不存在: xxx」 | 规则 id 拼错，或文件未加载 | `collector_list_rules` 核对 id |
| 返回里有 `warnings` | 参数名的拼写可能错 | 按提示改（如 `rowSelctor` → `rowSelector`） |

## 纯插件模式（WS / 原生）

| 现象 | 原因 | 修法 |
|---|---|---|
| `TRANSPORT_LOST` | 对端断开（agent-server 停了） | 重启 `sdk/node/agent-server.mjs` |
| 原生模式报「响应超过 1MB」 | 原生消息有大小上限 | 缩小返回（加 `maxText`、分页取） |

## 定位问题的通用手段

1. 先 `collector_status` 看扩展是否在线、版本是否匹配
2. 再 `collector_list_rules` 看规则是否加载、有无 `warnings`
3. 用最小参数复现：`strategy: "snapshot"` 能通说明注入链路没问题
4. 桥的控制台会打印 `[pagepilot]` 与 `[page_drive]` 日志，包含每页行数与停止原因
