// 调度器回归测试：验证「写者快照时机」修复（曾导致 200 任务死锁）
// 用法：node bridge/test-scheduler.js
// 从 extension/background.js 抽取调度实现后压测，不依赖浏览器环境。
const fs = require('fs');
const path = require('path');

const src = fs.readFileSync(path.join(__dirname, '..', 'extension', 'background.js'), 'utf8');
const lines = src.split('\n');
const s1 = lines.findIndex((l) => l.startsWith('const GLOBAL_KEY'));
const s2 = lines.findIndex((l) => l.startsWith('globalThis.__ppQueueStats'));
const f1 = lines.findIndex((l) => l.startsWith('function scheduleTask'));
let f2 = f1;
for (let i = f1; i < lines.length; i++) if (lines[i] === '}') { f2 = i; break; }
if (s1 < 0 || s2 < 0 || f1 < 0) {
  console.error('抽取失败：background.js 结构已变，请同步更新本测试');
  process.exit(1);
}
const decl = lines.slice(s1, s2 + 1).filter((l) => !l.startsWith('let versionWarned')).join('\n');
const fn = lines.slice(f1, f2 + 1).join('\n');

const harness = `${decl}
const done = [], spans = [];
async function runTask(t) {
  const a = Date.now();
  await new Promise((r) => setTimeout(r, t.ms));
  spans.push({ id: t.id, host: t.host, writer: t.writer, a, b: Date.now() });
  done.push(t.id);
}
async function postResult(id, res) { if (res && res.error) done.push('REJ:' + id); }
${fn}
module.exports = { scheduleTask, done: () => done, spans: () => spans,
  maps: () => ({ locks: siteLocks.size, pending: pendingByKey.size, total: pendingTotal }) };`;

const tmp = path.join(__dirname, '_sched_tmp.js');
fs.writeFileSync(tmp, harness, 'utf8');
const q = require(tmp);

const HOSTS = ['a.com', 'b.com', 'c.com', 'd.com'];
const RW = ['snapshot', 'rows', 'json_field', 'page_drive', 'click_text', 'input'];
const WRITERS = new Set(['page_drive', 'click_text', 'input']);
const TOTAL = 200;

(async () => {
  const t0 = Date.now();
  for (let i = 0; i < TOTAL; i++) {
    const host = HOSTS[i % HOSTS.length];
    const strat = RW[i % RW.length];
    q.scheduleTask({ id: 't' + i, ms: 5, host, writer: WRITERS.has(strat), rule: { url_prefix: 'https://' + host + '/p', strategy: strat } });
    if (i % 20 === 0) await new Promise((r) => setTimeout(r, 1));
  }
  for (let i = 0; i < 200; i++) {
    if (q.maps().total === 0) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  const m = q.maps();
  const d = q.done();
  const fin = d.filter((x) => !String(x).startsWith('REJ:')).length;
  const rej = d.filter((x) => String(x).startsWith('REJ:')).length;

  // 同站点写者之间不得重叠；写者与读者之间也不得重叠
  const S = q.spans();
  const ov = (x, y) => x.a < y.b && y.a < x.b;
  let conflicts = 0;
  for (let i = 0; i < S.length; i++) {
    for (let j = i + 1; j < S.length; j++) {
      if (S[i].host !== S[j].host) continue;
      if (!S[i].writer && !S[j].writer) continue; // 读者之间允许并发
      if (ov(S[i], S[j])) conflicts++;
    }
  }

  const results = [
    ['全部任务有归属（完成或被拒）', fin + rej === TOTAL, fin + ' 完成 / ' + rej + ' 拒绝 / 共 ' + TOTAL],
    ['完成后调度表清空', m.total === 0 && m.pending === 0 && m.locks === 0, JSON.stringify(m)],
    ['同站写者与读者互斥', conflicts === 0, conflicts + ' 处冲突'],
    ['无死锁（5 秒内跑完）', Date.now() - t0 < 5000, Date.now() - t0 + 'ms'],
  ];
  let bad = 0;
  for (const [name, ok, detail] of results) {
    if (!ok) bad++;
    console.log('  ' + (ok ? '✅' : '❌') + ' ' + name + '  (' + detail + ')');
  }
  fs.unlinkSync(tmp);
  console.log(bad ? '\n' + bad + ' 项失败' : '\n🎉 调度器回归测试通过');
  process.exit(bad ? 1 : 0);
})();
