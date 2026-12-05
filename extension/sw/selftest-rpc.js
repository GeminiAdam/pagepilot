// RPC 内核离线自测：用 stub 模拟 chrome.runtime / fetch，验证规则解析、脚本下发、任务投递与结果回收
// 用法：node extension/sw/selftest-rpc.js
'use strict';
const fs = require('fs');
const path = require('path');

const EXT_ROOT = path.resolve(__dirname, '..');
let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  [PASS] ' + name); }
  else { fail++; console.log('  [FAIL] ' + name + (extra ? ' :: ' + extra : '')); }
}

// ---- stub：扩展资源读取（chrome-extension:// → 本地文件） ----
globalThis.chrome = {
  runtime: {
    getURL: (rel) => 'ext://' + rel,
    getManifest: () => ({ version: '0.4.0' }),
  },
  storage: { local: { get: async () => ({}), set: async () => {} } },
};
globalThis.fetch = async (url) => {
  const rel = String(url).replace(/^ext:\/\//, '');
  const p = path.join(EXT_ROOT, rel);
  if (!fs.existsSync(p)) return { ok: false, status: 404, json: async () => ({}), text: async () => '' };
  const txt = fs.readFileSync(p, 'utf8');
  return { ok: true, status: 200, json: async () => JSON.parse(txt), text: async () => txt };
};
globalThis.__ppHot = { hot_demo: () => {} };

// 载入被测模块
eval(fs.readFileSync(path.join(__dirname, 'rpc-core.js'), 'utf8'));

const PPRpc = globalThis.PPRpc;

// ---- stub 执行内核：模拟 background.runTask 立即回结果 ----
let lastTask = null;
PPRpc.bind({
  CONFIG: { extName: 'pagepilot', extVersion: '0.4.0' },
  instId: () => 'inst-test-1',
  runTask: async (task) => {
    lastTask = task;
    setTimeout(() => PPRpc.onResult(task.id, { ok: true, data: { echo: task.rule && task.rule.strategy, id: task.id }, ts: Date.now() }), 20);
  },
});

(async () => {
  console.log('== 1. 规则与脚本资源 ==');
  const rules = await PPRpc.dispatch({ id: 1, method: 'collector_list_rules', params: {} });
  check('collector_list_rules 返回规则', rules.ok && rules.data.total > 0, JSON.stringify(rules).slice(0, 200));
  check('含通用 demo 规则 demo-page-snapshot', !!rules.data.rules.find((r) => r.id === 'demo-page-snapshot'));

  const scripts = await PPRpc.dispatch({ id: 2, method: 'collector_scripts_list', params: {} });
  check('collector_scripts_list 返回 3 个脚本', scripts.ok && scripts.data.total === 3, JSON.stringify(scripts.data));

  console.log('== 2. 内联采集（同步等待） ==');
  const c1 = await PPRpc.dispatch({ id: 3, method: 'collector_collect', params: { url: 'https://example.com', strategy: 'snapshot', timeout_sec: 5 } });
  check('collector_collect 返回成功结果', c1.ok && c1.data.ok === true, JSON.stringify(c1).slice(0, 240));
  check('结果含 requestId', !!c1.data.requestId);
  check('执行内核收到 strategy=snapshot', lastTask && lastTask.rule.strategy === 'snapshot');

  console.log('== 3. 异步任务模式 ==');
  const t1 = await PPRpc.dispatch({ id: 4, method: 'collector_task', params: { url: 'https://example.com', strategy: 'rows' } });
  check('collector_task 立即返回 requestId', t1.ok && !!t1.data.requestId && t1.data.accepted === true, JSON.stringify(t1));
  const r1 = await PPRpc.dispatch({ id: 5, method: 'collector_task_result', params: { requestId: t1.data.requestId, timeout_sec: 5 } });
  check('collector_task_result 取回同一任务结果', r1.ok && r1.data.ok === true && r1.data.requestId === t1.data.requestId, JSON.stringify(r1).slice(0, 200));

  console.log('== 4. 运行时脚本下发（params.script → run_script） ==');
  const c2 = await PPRpc.dispatch({ id: 6, method: 'collector_collect', params: { url: 'https://example.com', params: { script: 'page-meta' }, timeout_sec: 5 } });
  check('script 被改写为 run_script', lastTask && lastTask.rule.strategy === 'run_script', lastTask && lastTask.rule.strategy);
  check('脚本代码已加载进 params.code', !!(lastTask.rule.params && lastTask.rule.params.code && lastTask.rule.params.code.length > 10));
  check('world 默认 MAIN', lastTask.rule.world === 'MAIN');

  console.log('== 5. MCP tools/call 兼容 ==');
  const mcp = await PPRpc.dispatch({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'collector_status', arguments: {} } });
  check('tools/call 形式可解析', mcp.ok && mcp.data && mcp.data.ext === 'pagepilot', JSON.stringify(mcp).slice(0, 200));
  check('status 报告 mode=pure-extension', mcp.data.mode === 'pure-extension');
  check('status 报告 inst', mcp.data.inst === 'inst-test-1');

  console.log('== 6. 错误路径 ==');
  const e1 = await PPRpc.dispatch({ id: 8, method: 'no_such_method', params: {} });
  check('未知方法返回 NO_METHOD', !e1.ok && e1.error.code === 'NO_METHOD');
  const e2 = await PPRpc.dispatch({ id: 9, method: 'collector_collect', params: { rule_id: '不存在的规则' } });
  check('不存在的 rule_id 报错', !e2.ok && /规则不存在/.test(e2.error.message));
  const e3 = await PPRpc.dispatch({ id: 10, method: 'collector_task_result', params: { requestId: 'pp-none' } });
  check('未知 requestId 返回 NOT_FOUND', !e3.ok && e3.error.code === 'NOT_FOUND');

  console.log('\n结果: ' + pass + ' 通过, ' + fail + ' 失败');
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.log('  [FAIL] 异常: ' + e.stack); process.exit(1); });
