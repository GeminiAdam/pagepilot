// sniff url_filter 两套语义回归：子串 / 正则 / flags / 非法正则 / 长度上限 / 校验提示
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');

const bg = fs.readFileSync(path.join(ROOT, 'extension/background.js'), 'utf8');
const i = bg.indexOf('function buildUrlFilter(raw) {');
if (i < 0) throw new Error('未找到 buildUrlFilter');
let d = 0, end = i;
for (let k = i; k < bg.length; k++) {
  if (bg[k] === '{') d++;
  else if (bg[k] === '}') { d--; if (d === 0) { end = k + 1; break; } }
}
const constLine = 'const URL_FILTER_MAX = ' + (bg.match(/const URL_FILTER_MAX = (\d+)/) || [0, 300])[1] + ';';
const buildUrlFilter = new Function(constLine + '\n' + bg.slice(i, end) + '; return buildUrlFilter;')();

const bridge = require(path.join(ROOT, 'bridge', 'bridge.js'));

const results = [];
const ck = (n, ok, d2) => { results.push(ok); console.log((ok ? '  ✅ ' : '  ❌ ') + n.padEnd(34) + String(d2 || '').slice(0, 52)); };

// 1) 空过滤器 → 全通过
{
  const f = buildUrlFilter('');
  ck('空过滤器匹配全部', f.kind === 'none' && f.fn === null);
}

// 2) 子串语义（默认）
{
  const f = buildUrlFilter('/api/order');
  ck('子串匹配命中', f.kind === 'substring' && f.fn('https://a.com/api/order/list'));
  ck('子串大小写敏感', !f.fn('https://a.com/API/order/list'));
}

// 3) 正则语义
{
  const f = buildUrlFilter('/\\/(api|order)\\//i');
  ck('正则形式生效', f.kind === 'regex');
  ck('正则大小写不敏感', f.fn('https://a.com/API/ORDER/x'));
  ck('正则不命中其它路径', !f.fn('https://a.com/static/app.js'));
}

// 4) 去掉 g 标志（避免 lastIndex 状态导致交替命中/不命中）
{
  const f = buildUrlFilter('/api/g');
  const a = f.fn('https://a.com/api/1');
  const b = f.fn('https://a.com/api/1');
  ck('带 g 也不产生状态残留', a === true && b === true, a + '/' + b);
}

// 5) 非法正则必须抛错
{
  let err = '';
  try { buildUrlFilter('/([a-z/'); } catch (e) { err = e.message; }
  ck('非法正则抛错', /正则无效/.test(err), err);
}

// 6) 长度上限
{
  let err = '';
  try { buildUrlFilter('/' + 'a'.repeat(400) + '/'); } catch (e) { err = e.message; }
  ck('超长正则被拒绝', /过长/.test(err), err);
}

// 7) 桥端提示：含正则符号但不是斜杠形式
{
  const w1 = bridge.validateRule({ url_filter: 'api|order' });
  const w2 = bridge.validateRule({ url_filter: '/api|order/i' });
  ck('裸正则片段有提示', w1.some((x) => /子串匹配/.test(x)), (w1[0] || '无').slice(0, 40));
  ck('斜杠形式不提示', w2.length === 0, w2.join('|'));
}

const bad = results.filter((x) => !x).length;
console.log(bad ? '\n' + bad + ' 项失败' : '\n🎉 url_filter 两套语义回归通过');
process.exit(bad ? 1 : 0);
