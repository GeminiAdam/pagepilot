// tabs_ctl 回归：dryRun 只预览不关、closedCount 只计成功、内部页保护、正则长度上限
const fs = require('fs');
const path = require('path');
const src = fs.readFileSync(path.join(__dirname, '..', 'extension', 'background.js'), 'utf8');

function sliceFn(name) {
  let i = src.indexOf('function ' + name + '(');
  if (i < 0) return '';
  const isAsync = /async\s+$/.test(src.slice(Math.max(0, i - 8), i));
  if (isAsync) i -= 6;
  let d = 0;
  for (let k = i; k < src.length; k++) {
    if (src[k] === '{') d++;
    else if (src[k] === '}') { d--; if (d === 0) return src.slice(i, k + 1); }
  }
  return '';
}

const TABS = [
  { id: 1, url: 'https://a.com/x', title: 'A' },
  { id: 2, url: 'https://a.com/y', title: 'B' },
  { id: 3, url: 'chrome://settings', title: '设置' },
  { id: 4, url: 'chrome-extension://abc/popup.html', title: '扩展页' },
];

function build(opts) {
  const out = [];
  const removed = [];
  const chrome = {
    tabs: {
      query: async () => TABS,
      remove: async (id) => {
        if (opts.failId && id === opts.failId) throw new Error('cannot close');
        removed.push(id);
      },
    },
  };
  const code = [
    'const chrome = env.chrome;',
    'const postResult = async (id, r) => env.out.push(r);',
    sliceFn('runTabsCtl'),
    'return runTabsCtl;',
  ].join('\n');
  const runTabsCtl = new Function('env', code)({ chrome, out });
  return { runTabsCtl, out, removed };
}

(async () => {
  let bad = 0;
  const ck = (n, ok, d) => { if (!ok) bad++; console.log('  ' + (ok ? '✅' : '❌') + ' ' + n.padEnd(30) + String(d || '')); };

  // 1) dryRun：只给清单，不真正关闭
  {
    const e = build({});
    await e.runTabsCtl({ id: 't', rule: { params: { action: 'close', urlPattern: 'a\\.com', dryRun: true } } });
    const d = e.out[0] && e.out[0].data || {};
    ck('dryRun 不关标签页', e.removed.length === 0 && d.dryRun === true, '实际关闭 ' + e.removed.length + ' 个');
    ck('dryRun 给出预览清单', Array.isArray(d.wouldClose) && d.wouldClose.length === 2, '预览 ' + ((d.wouldClose || []).length) + ' 个');
  }

  // 2) 正常关闭：closedCount 只计成功
  {
    const e = build({ failId: 2 });
    await e.runTabsCtl({ id: 't', rule: { params: { action: 'close', urlPattern: 'a\\.com' } } });
    const d = e.out[0] && e.out[0].data || {};
    ck('closedCount 只计成功', d.closedCount === 1 && d.failed === 1, 'ok=' + d.closedCount + ' failed=' + d.failed);
  }

  // 3) 内部页默认不关
  {
    const e = build({});
    await e.runTabsCtl({ id: 't', rule: { params: { action: 'close', urlPattern: '.' } } });
    ck('内部页受保护', !e.removed.includes(3) && !e.removed.includes(4), '关闭了 [' + e.removed.join(',') + ']');
  }

  // 4) urlPattern 过长被拒
  {
    const e = build({});
    await e.runTabsCtl({ id: 't', rule: { params: { action: 'close', urlPattern: 'a'.repeat(400) } } });
    const r = e.out[0] || {};
    ck('超长正则被拒绝', r.ok === false && /过长/.test(String(r.error)), String(r.error || '').slice(0, 30));
  }

  // 5) 未指定范围时拒绝（不能"关全部"）
  {
    const e = build({});
    await e.runTabsCtl({ id: 't', rule: { params: { action: 'close' } } });
    const r = e.out[0] || {};
    ck('缺范围参数被拒绝', r.ok === false && /tabIds|urlPattern|keepUrl/.test(String(r.error)), String(r.error || '').slice(0, 30));
  }

  console.log(bad ? '\n' + bad + ' 项失败' : '\n🎉 tabs_ctl 回归通过');
  process.exit(bad ? 1 : 0);
})();
