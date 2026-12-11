// reverse.js XSS 加固回归：esc 转义范围 + 不可信数据是否经过 esc
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const src = fs.readFileSync(path.join(ROOT, 'extension', 'reverse.js'), 'utf8');

const results = [];
const ck = (name, ok, detail) => {
  results.push(ok);
  console.log((ok ? '  ✅ ' : '  ❌ ') + name.padEnd(36) + String(detail || '').slice(0, 48));
};

// 抽出 esc 并实测
function extractFn(name) {
  const i = src.indexOf('function ' + name + '(');
  if (i < 0) return '';
  let d = 0;
  for (let k = i; k < src.length; k++) {
    if (src[k] === '{') d++;
    else if (src[k] === '}') { d--; if (d === 0) return src.slice(i, k + 1); }
  }
  return '';
}

const esc = new Function(extractFn('esc') + '; return esc;')();

ck('转义 & < >', esc('a&b<c>d') === 'a&amp;b&lt;c&gt;d', esc('a&b<c>d'));
ck('转义双引号（属性逃逸）', esc('x" onmouseover="alert(1)').indexOf('"') === -1, '含未转义双引号');
ck('转义单引号', esc("a'b").indexOf("'") === -1, esc("a'b"));
ck('普通文本不变形', esc('https://a.com/api?x=1&y=2') === 'https://a.com/api?x=1&amp;y=2', esc('https://a.com/api?x=1&y=2'));

// 结构断言：不可信数据的拼接点必须经过 esc
const bindings = [
  { name: '抓包列表 method', re: /esc\(e\.method \|\| ''\)/ },
  { name: '抓包列表 url', re: /esc\(\(e\.url \|\| ''\)\.slice\(0, 90\)\)/ },
  { name: '抓包列表 status', re: /esc\(e\.status \|\| '-'\)/ },
  { name: '详情顶栏 method', re: /dt-method ' \+ mCls \+ '">' \+ esc\(method\)/ },
  { name: '详情顶栏 status', re: /'">' \+ esc\(status\) \+ '<\/span>/ },
  { name: '概览 method', re: /Method<\/div><div class="v">' \+ esc\(method\)/ },
  { name: '概览 status', re: /Status<\/div><div class="v">' \+ esc\(status\)/ },
  { name: '标签页标题', re: /esc\(\(t\.title \|\| ''\)\.slice\(0, 24\)\)/ },
  { name: '标签页 URL', re: /esc\(\(t\.url \|\| ''\)\.slice\(0, 55\)\)/ },
  { name: '导航项', re: /esc\(icon\)/ },
];
for (const b of bindings) ck(b.name + ' 已转义', b.re.test(src));

// 反例：确认没有残留的裸拼接
const leaks = [
  { name: '裸拼接 e.url', re: /\+ \(e\.url \|\| ''\)\.slice/ },
  { name: '裸拼接 method', re: /dt-method ' \+ mCls \+ '">' \+ method/ },
  { name: '裸拼接 t.title', re: /\+ \(t\.title \|\| ''\)\.slice\(0, 24\)/ },
];
for (const l of leaks) ck('无残留: ' + l.name, !l.re.test(src));

const bad = results.filter((x) => !x).length;
console.log(bad ? '\n' + bad + ' 项失败' : '\n🎉 reverse.js XSS 加固回归通过');
process.exit(bad ? 1 : 0);
