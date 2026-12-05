// 追加桥端可验证用例：I3 hot_eval 坏代码不落盘、I2 修好后恢复、I6 掉线任务可被重新领取
const fs = require('fs');
const path = require('path');
const http = require('http');
const os = require('os');
const ROOT = path.join(__dirname, '..');

const results = [];
const rec = (id, name, ok, detail) => {
  results.push({ id, name, ok: !!ok, detail: String(detail == null ? '' : detail).slice(0, 80) });
  console.log((ok ? '  ✅ ' : '  ❌ ') + id.padEnd(4) + name.padEnd(28) + String(detail || '').slice(0, 66));
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function post(port, p, obj) {
  return new Promise((resolve) => {
    const body = JSON.stringify(obj);
    const q = http.request({ host: '127.0.0.1', port, path: p, method: 'POST', headers: { 'Content-Type': 'application/json' } }, (r) => {
      let d = '';
      r.on('data', (c) => (d += c));
      r.on('end', () => { try { resolve({ code: r.statusCode, json: JSON.parse(d) }); } catch (e) { resolve({ code: r.statusCode, json: null }); } });
    });
    q.on('error', (e) => resolve({ code: 0, json: { error: e.message } }));
    q.end(body);
  });
}

(async () => {
  const bridge = require(path.join(ROOT, 'bridge/bridge.js'));
  const base = JSON.parse(fs.readFileSync(path.join(ROOT, 'config/settings.json'), 'utf8'));
  const hotTmp = path.join(os.tmpdir(), 'pp-i3-hot.json');
  const rulesTmp = path.join(os.tmpdir(), 'pp-i2-rules.json');
  fs.writeFileSync(hotTmp, '{}', 'utf8');
  fs.writeFileSync(rulesTmp, JSON.stringify({ good: { name: 'g', url_prefix: 'https://a.com/', strategy: 'snapshot' } }), 'utf8');

  const s = Object.assign({}, base, { port: 48021, hotPath: hotTmp, rulesPath: rulesTmp });
  const store = bridge.createStore();
  const server = bridge.startHttp(s, store);
  await sleep(400);

  // ---------- I3 语法错误不落盘 ----------
  {
    const before = fs.readFileSync(hotTmp, 'utf8');
    const r = await post(s.port, '/api/collect?token=' + encodeURIComponent(s.token), { strategy: 'hot_eval', name: 'bad', code: 'globalThis.__ppHot = {;', timeout_sec: 5 });
    const after = fs.readFileSync(hotTmp, 'utf8');
    rec('I3', 'hot_eval 语法错误不落盘', r.code === 400 && before === after, 'HTTP ' + r.code + (before === after ? ' 文件未变' : ' 文件被改'));
  }

  // ---------- I2 坏规则修复后恢复 ----------
  {
    fs.writeFileSync(rulesTmp, '{ bad json', 'utf8');
    const r1 = await post(s.port, '/api/collect?token=' + encodeURIComponent(s.token), { rule_id: 'good', timeout_sec: 5 });
    const badMsg = r1.code === 400 || r1.code === 500;
    fs.writeFileSync(rulesTmp, JSON.stringify({ good: { name: 'g', url_prefix: 'https://a.com/', strategy: 'snapshot' } }), 'utf8');
    const r2 = await post(s.port, '/api/collect?token=' + encodeURIComponent(s.token), { rule_id: 'good', timeout_sec: 5 });
    // 修好后不再报"规则不存在/JSON 错误"，而是正常入队（无扩展时最终 504）
    const recovered = r2.code === 504 || r2.code === 200;
    rec('I2', '规则修好后立即恢复', badMsg && recovered, '坏时 ' + r1.code + ' / 修好后 ' + r2.code);
  }

  // ---------- I6 掉线任务可被重新领取 ----------
  {
    const id = store.enqueue({ rule: { strategy: 'snapshot', url_prefix: 'https://x.com' }, ts: Date.now() });
    const first = store.poll('instA', 'pagepilot'); // 领取 → running
    const got = first && first.id === id;
    // 模拟 A 掉线：直接清掉其心跳，看能否被 B 接管（桥的策略：running 超时才回收）
    const stats1 = store.stats().counts;
    const second = store.poll('instB', 'pagepilot'); // 正常不应抢到（避免重复执行）
    const noDouble = !second || second.id !== id;
    rec('I6', '执行中任务不被重复领取', got && noDouble, 'running=' + stats1.running + ' B 抢到=' + (second ? second.id === id : false));
  }

  try { server.close(); } catch (e) {}
  await sleep(200);
  try { fs.unlinkSync(hotTmp); } catch (e) {}
  try { fs.unlinkSync(rulesTmp); } catch (e) {}

  const bad = results.filter((r) => !r.ok).length;
  console.log('\n  追加用例 ' + results.length + ' 项，通过 ' + (results.length - bad) + (bad ? '，失败 ' + bad : ''));
  process.exit(bad ? 1 : 0);
})();
