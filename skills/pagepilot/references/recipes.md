# 常用流程

## 1. 采集一张列表（有分页）

**第一步：确认选择器。** 先在页面控制台验证：

```js
document.querySelectorAll('table tbody tr').length   // 应等于行数
```

**第二步：单次采集，验证字段与数量。**

```json
{
  "url": "https://example.com/list",
  "strategy": "rows",
  "params": { "selector": "table tbody tr", "max": 100 }
}
```

检查：`rowCount` 是否等于页面行数；`truncated` 是否为 `false`。

**第三步：需要翻页时改用 `page_drive`。**

```json
{
  "url": "https://example.com/list",
  "strategy": "page_drive",
  "params": {
    "extract": {
      "rowSelector": "table tbody tr",
      "keyField": "id",
      "fields": [
        { "name": "id", "selector": "td:nth-child(1)" },
        { "name": "name", "selector": "td:nth-child(2)" },
        { "name": "amount", "selector": "td:nth-child(3)" }
      ]
    },
    "pages": {
      "maxPages": 10,
      "delaySec": 2,
      "next": { "type": "click_text", "text": "下一页" },
      "stopWhenNoNew": true
    }
  }
}
```

要点：
- `keyField` 用于跨页去重，必须选稳定且唯一的字段（如订单号），不要用行号
- `delaySec` 不低于 2s；风控严的站点用 8~15s
- 返回的 `pages[]` 能看到每页新增行数，`stopped` 说明停止原因

## 2. 找出页面背后的接口

```json
{ "url_prefix": "https://example.com/", "url_filter": "/\\/api\\//i", "duration_sec": 20, "reload": true }
```

从 `entries[]` 里挑出目标请求，记下 `url`、`method`、`postData`。

**注意**：`url_filter` 写成 `/\/api\//i` 才是正则；写 `api` 是子串匹配。

## 3. 重放带签名的请求

先确认页面有签名器：

```json
{ "url": "https://example.com/", "strategy": "run_script", "params": { "script": "probe-signer.js" } }
```

脚本内容示例（放在 `scripts/`）：

```js
() => Object.keys(window).filter(k => /sign|token/i.test(k))
```

确认签名器名称后：

```json
{
  "url": "https://example.com/page",
  "strategy": "api_call",
  "params": {
    "apiUrl": "https://example.com/api/order/list",
    "method": "POST",
    "body": { "page": 1, "size": 20 },
    "signerGlobal": "window.__sign",
    "signHeader": "x-sign"
  }
}
```

要点：
- `apiUrl` 必须与页面同源；跨域要显式 `allowCrossOrigin: true`，但那样带不了页面 Cookie
- 签名器实例会被复用，不要每次都 new（会触发 token 轮换，被风控）

## 4. 导出登录态给脚本用

```json
{ "tab_id": 7 }
```

返回 `data` 为 Cookie 数组，拼成请求头：

```js
const cookie = data.map(c => `${c.name}=${c.value}`).join('; ');
```

要点：
- 必须传 `tab_id`；不传会返回整个浏览器的 Cookie
- 同址的两个标签页结果相同（Cookie 是浏览器级存储，不按标签页隔离）
- 已 discard 的标签页也能取（不加载页面）

## 5. 清理标签页

```json
{ "action": "close", "urlPattern": "^https://example\\.com/", "dryRun": true }
```

确认 `wouldClose` 清单后，去掉 `dryRun` 再执行。`closedCount` 只统计成功关闭的数量，`failed` 为失败数。

## 6. 定时/批量任务

多任务并行时用 `collector_task` + `collector_task_result`：

```json
{ "strategy": "rows", "url": "https://a.com/1", "params": { "selector": "tr" } }
```

同一站点的写入型任务会互斥排队；只读任务可并行。建页并发由设置页「调度与节奏」控制（默认 4，上限 8）。
