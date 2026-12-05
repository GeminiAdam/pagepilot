// 采集桥自检：进程内驱动 MCP 处理器 + HTTP relay，模拟扩展轮询/回传
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const bridge = require(path.join(__dirname, 'bridge.js'));

// 用扩展不会探测的端口（47950+）跑自测，避免与正在运行的扩展抢任务
const settings = { ...JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config', 'settings.json'), 'utf8')), port: 47950 };
const store = bridge.createStore();
bridge.startHttp(settings, store);

let failures = 0;
function check(label, cond, extra) {
  console.log((cond ? '✅ ' : '❌ ') + label + (extra ? '  ' + extra : ''));
  if (!cond) failures++;
}

// 轮询重试：任务入队与轮询存在竞争，单次可能取不到
async function pollTask(settings, tries = 6, gap = 250) {
  for (let i = 0; i < tries; i++) {
    const r = await get(`http://127.0.0.1:${settings.port}/api/poll?token=${settings.token}`);
    if (r && r.body && r.body.task) return r;
    await new Promise((res) => setTimeout(res, gap));
  }
  return { status: 200, body: { task: null } };
}

const get = (url) =>
  new Promise((resolve, reject) => {
    http.get(url, (res) => {
      let d = '';
      res.on('data', (c) => (d += c));
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(d) }));
    }).on('error', reject);
  });

const post = (url, obj) =>
  new Promise((resolve, reject) => {
    const data = JSON.stringify(obj);
    const r = http.request(url, { method: 'POST', headers: { 'Content-Type': 'application/json' } }, (res) => {
      let d = '';
      res.on('data', (c) => (d += c));
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(d) }));
    });
    r.on('error', reject);
    r.end(data);
  });

(async () => {
  // 1) MCP initialize
  const init = await bridge.handleMcpRequest(
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'selftest', version: '1' } } },
    store,
    settings
  );
  check('MCP initialize', init && init.result && init.result.serverInfo.name === 'pagepilot-bridge');

  // 2) tools/list
  const tl = await bridge.handleMcpRequest({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, store, settings);
  const toolNames = (tl && tl.result.tools || []).map((t) => t.name);
  check('tools/list 至少 5 个工具且含 collector_collect', toolNames.length >= 5 && toolNames.indexOf('collector_collect') >= 0, toolNames.join(','));

  // 3) collector_list_rules
  const lr = await bridge.handleMcpRequest(
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'collector_list_rules', arguments: {} } },
    store,
    settings
  );
  const rulesText = lr.result.content[0].text;
  check('list_rules 返回通用规则', rulesText.includes('demo-page-snapshot') && rulesText.includes('active-rows-tr'));

  // 4) collector_collect（规则路径）+ 模拟扩展全链路
  const collectPromise = bridge.handleMcpRequest(
    {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'collector_collect', arguments: { rule_id: 'demo-page-snapshot', timeout_sec: 20 } },
    },
    store,
    settings
  );
  await new Promise((r) => setTimeout(r, 800));
  const polled = await pollTask(settings);
  check('扩展轮询领取到任务', polled.status === 200 && polled.body.task && polled.body.task.id);
  const taskId = polled.body.task.id;
  const posted = await post(`http://127.0.0.1:${settings.port}/api/result?token=${settings.token}`, {
    id: taskId,
    ok: true,
    data: { title: '模拟页面', rows: [1, 2, 3] },
    url: 'https://example.com',
  });
  check('扩展回传结果被接受', posted.status === 200 && posted.body.ok === true);
  const collectResult = await collectPromise;
  const text = collectResult.result.content[0].text;
  check('collector_collect 拿到结构化结果', text.includes('"rows"') && text.includes(taskId), text.slice(0, 120));

  // 5) 内联 url+strategy 路径
  const inlinePromise = bridge.handleMcpRequest(
    {
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: 'collector_collect', arguments: { url: 'https://demo.local', strategy: 'snapshot', params: { maxText: 100 }, timeout_sec: 15 } },
    },
    store,
    settings
  );
  await new Promise((r) => setTimeout(r, 400));
  const polled2 = await pollTask(settings);
  check('内联任务可领取', polled2.status === 200 && polled2.body.task && polled2.body.task.rule.url === 'https://demo.local');
  await post(`http://127.0.0.1:${settings.port}/api/result?token=${settings.token}`, { id: polled2.body.task.id, ok: true, data: { title: '内联' } });
  const inlineResult = await inlinePromise;
  check('内联结果返回', inlineResult.result.content[0].text.includes('"title"'));

  // 6) 鉴权边界：/api/health 公开（供扩展自动探测），其余端点必须校验 token
  const healthOpen = await get(`http://127.0.0.1:${settings.port}/api/health`);
  check('health 免 token 可访问（扩展探测用）', healthOpen.status === 200);
  const bad = await get(`http://127.0.0.1:${settings.port}/api/poll?token=wrong`);
  check('错误 token 拒绝(401)', bad.status === 401);

  // 7) 规则文件健壮性：语法错误必须报错，不能静默返回空规则
  {
    const tmpRules = path.join(__dirname, '..', 'config', '_selftest_rules.json');
    const fsx = require('fs');
    const orig = settings.rulesPath;
    try {
      fsx.writeFileSync(tmpRules, '{ bad json');
      settings.rulesPath = tmpRules;
      const bad = await bridge.handleMcpRequest(
        { jsonrpc: '2.0', id: 99, method: 'tools/call', params: { name: 'collector_list_rules', arguments: {} } },
        store,
        settings
      );
      const badText = bad && bad.result && bad.result.content && bad.result.content[0] && bad.result.content[0].text;
      check('规则文件语法错误会报错（不静默为空）', !!(bad && bad.result && bad.result.isError) && /不是合法 JSON/.test(String(badText)));
    } catch (e) {
      check('规则文件语法错误会报错（不静默为空）', false);
    } finally {
      settings.rulesPath = orig;
      try { fsx.unlinkSync(tmpRules); } catch (e) {}
    }
  }

  // 8) 两份 scripts 目录必须一致：根 scripts/（桥读取）与 extension/scripts/（扩展内置）
  //    历史上靠人工同步，改一处漏一处会造成"桥能跑、扩展不能跑"这类难定位的问题
  {
    const dirA = path.join(__dirname, '..', 'scripts');
    const dirB = path.join(__dirname, '..', 'extension', 'scripts');
    const listJs = (d) => fs.readdirSync(d).filter((f) => f.endsWith('.js')).sort();
    const fa = listJs(dirA);
    const fb = listJs(dirB);
    const sameNames = JSON.stringify(fa) === JSON.stringify(fb);
    const sameBody =
      sameNames &&
      fa.every(
        (f) => fs.readFileSync(path.join(dirA, f), 'utf8') === fs.readFileSync(path.join(dirB, f), 'utf8')
      );
    check('scripts 两份目录一致（' + fa.length + ' 个文件）', sameNames && sameBody);
    if (!sameBody) {
      console.log('     根目录:', fa.join(', '));
      console.log('     扩展内:', fb.join(', '));
    }
  }

  console.log(failures === 0 ? '\n🎉 自检全部通过' : `\n⚠️ ${failures} 项失败`);
  process.exit(failures === 0 ? 0 : 1);
})().catch((e) => {
  console.error('自检异常:', e);
  process.exit(1);
});
