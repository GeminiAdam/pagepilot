# PagePilot —— 运行时下发脚本目录（改脚本无需重载扩展）

- 目录下每个 `.js` 文件 = 一个可运行时下发的采集脚本，由**桥**在投递任务时加载并注入页面执行。
- **加采集逻辑只需新增/修改这里的 .js 文件，不用重载扩展、不用重启桥**（桥每次任务实时读取）。
- 用法：`collector_collect(strategy='run_script' 或任意规则 params.script=<文件名>)`；也可在 rules.json 的规则里写 `params: { script: "xxx.js", ... }`。

## 脚本契约

文件内容是一个 **JS 表达式或函数**，在页面 **MAIN world** 执行：

- 表达式：直接求值，结果即返回值。
- 函数（含 async）：以 `(params)` 调用，params = 任务参数 `__p`。
- 返回值必须是 JSON 可序列化；`run_script` 会自动截断（maxText，默认 20000）。
- 注意：MAIN world 受页面 CSP 限制，若页面禁止 eval 则脚本会报错（此时页面驱动应改用 page_drive 策略）。

## 示例

- `page-meta.js` —— 表达式：返回当前页标题/URL/正文长度。
- `table-rows.js` —— 函数：按 `p.rowSelector`（支持数组候选）提取表格行文本，`p.max` 限行数。
