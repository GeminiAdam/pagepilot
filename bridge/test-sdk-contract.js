// A2/A3：Python SDK ↔ agent-server ↔ 扩展 三方契约测试
// 用真实 Node WS 客户端模拟扩展，Python SDK 作为调用方，验证代理链路。
// 用法：node bridge/test-sdk-contract.js
const { spawn } = require('child_process');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const PORT = 47985;

const RULES = [
  { id: 'demo-page-snapshot', name: '页面快照（通用）', site: 'demo', url_prefix: '' },
  { id: 'active-rows-tr', name: '当前页表格行采集(tr)', site: 'demo', url_prefix: '' },
];

function startFakeExtension() {
  const ws = new WebSocket('ws://127.0.0.1:' + PORT);
  const log = [];
  ws.addEventListener('open', () => {
    ws.send(JSON.stringify({ type: 'hello', ext: 'pagepilot', version: 'test-1.0', inst: 'fake', transport: 'ws' }));
  });
  ws.addEventListener('message', (ev) => {
    let msg = null;
    try { msg = JSON.parse(ev.data); } catch (e) { return; }
    log.push(msg);
    if (msg.type !== 'rpc') return;
    const respond = (ok, data, error) =>
      ws.send(JSON.stringify({ id: msg.id, ok, data, error }));
    if (msg.method === 'collector_list_rules') return respond(true, { total: RULES.length, rules: RULES });
    if (msg.method === 'collector_status') return respond(true, { mode: 'ws', connected: true });
    if (msg.method === 'collector_collect') return respond(true, { title: '假页面', rows: [1, 2, 3] });
    if (msg.method === 'boom') return respond(false, null, { message: '故意失败' });
    respond(false, null, { message: '未知方法: ' + msg.method });
  });
  return { ws, log };
}

const py = (code) =>
  new Promise((resolve) => {
    const p = spawn('python', ['-c', code], { cwd: ROOT });
    let out = '', err = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (err += d));
    p.on('close', (code2) => resolve({ code: code2, out: out.trim(), err: err.trim() }));
  });

const PY = `
import sys
sys.path.insert(0, r'${path.join(ROOT, 'sdk', 'python')}')
from pagepilot_client import PagePilot
c = PagePilot(port=${PORT}, timeout=8)
rules = c.call('collector_list_rules')
print('RULES', rules.get('total'))
st = c.call('collector_status')
print('STATUS', st.get('mode'))
data = c.call('collector_collect', {'rule_id': 'demo-page-snapshot', 'timeout_sec': 5})
print('COLLECT', data.get('title'))
try:
    c.call('boom')
    print('ERR none')
except Exception as e:
    print('ERR', str(e))
c.close()
`.replace(/\r/g, '');

(async () => {
  const { createAgentEndpoint } = await import('file://' + path.join(ROOT, 'sdk', 'node', 'agent-server.mjs').replace(/\\/g, '/'));
  const ep = await createAgentEndpoint(PORT);
  const fake = startFakeExtension();
  await ep.ready;

  const results = [];

  // 1) 服务器 → 扩展（原有能力）
  const st = await ep.call('collector_status', {});
  results.push(['agent 直接调用扩展', st && st.mode === 'ws', JSON.stringify(st)]);

  // 2) Python SDK → 代理 → 扩展
  const r = await py(PY);
  const out = r.out || '';
  results.push(['SDK 取规则列表', /RULES 2/.test(out), out.split('\n').find((l) => l.startsWith('RULES')) || r.err.slice(0, 60)]);
  results.push(['SDK 取状态', /STATUS ws/.test(out), out.split('\n').find((l) => l.startsWith('STATUS')) || '']);
  results.push(['SDK 采集拿到数据', /COLLECT 假页面/.test(out), out.split('\n').find((l) => l.startsWith('COLLECT')) || '']);
  results.push(['SDK 收到业务错误（而非超时）', /ERR 故意失败/.test(out), out.split('\n').find((l) => l.startsWith('ERR')) || '']);

  // 3) 扩展断开后 SDK 应立刻拿到明确错误，而不是挂死
  fake.ws.close();
  await new Promise((res) => setTimeout(res, 200));
  const r2 = await py(PY.replace(/c\.close\(\)/, 'c.close()').replace(/print\('RULES'/, "print('RULES'"));
  const out2 = r2.out || '';
  results.push(['扩展离线时给出明确提示', /扩展尚未接入|代理调用超时|连接/.test(out2 + r2.err), (out2.split('\n')[0] || r2.err.split('\n').slice(-1)[0] || '').slice(0, 60)]);

  let bad = 0;
  for (const [name, ok, detail] of results) {
    if (!ok) bad++;
    console.log('  ' + (ok ? '✅' : '❌') + ' ' + name.padEnd(28) + (detail ? ' ' + String(detail).slice(0, 60) : ''));
  }
  ep.close();
  console.log(bad ? '\n' + bad + ' 项失败' : '\n🎉 SDK 契约测试通过');
  process.exit(bad ? 1 : 0);
})();
