// getcookies 回归（0.4.45）：data 为数组（兼容旧脚本），meta 携带范围
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const bg = fs.readFileSync(path.join(ROOT, 'extension', 'background.js'), 'utf8');

function sliceFn(name) {
  let i = bg.indexOf('function ' + name + '(');
  if (i < 0) return '';
  const isAsync = /async\s+$/.test(bg.slice(Math.max(0, i - 8), i));
  if (isAsync) i -= 6;
  let d = 0;
  for (let k = i; k < bg.length; k++) {
    if (bg[k] === '{') d++;
    else if (bg[k] === '}') { d--; if (d === 0) return bg.slice(i, k + 1); }
  }
  return '';
}

const COOKIES = [
  { name: 'sid', value: 'abc', domain: '.a.com', path: '/', httpOnly: true, secure: true },
  { name: 'theme', value: 'dark', domain: 'a.com', path: '/', httpOnly: false, secure: false },
];

function build(opts) {
  const calls = [];
  const out = [];
  const chrome = {
    tabs: {
      get: async (id) => {
        if (opts.tabMissing) throw new Error('No tab with id');
        return { id, url: opts.tabUrl || 'https://a.com/list?x=1', title: '列表' };
      },
    },
    cookies: {
      getAll: async (filter) => {
        calls.push(filter);
        if (filter && filter.url) return COOKIES.slice(0, 1);
        return COOKIES;
      },
    },
  };
  const postResult = async (id, r) => out.push(r);
  const fn = new Function('env', [
    'const chrome = env.chrome;',
    'const postResult = env.postResult;',
    sliceFn('runGetCookies'),
    'return runGetCookies;',
  ].join('\n'))({ chrome, postResult });
  return { run: fn, calls, out };
}

(async () => {
  const results = [];
  const ck = (n, ok, d) => { results.push(ok); console.log((ok ? '  ✅ ' : '  ❌ ') + n.padEnd(34) + String(d || '').slice(0, 46)); };

  // 1) 兼容性：data 必须是数组，元素字段与旧版一致
  {
    const e = build({});
    await e.run({ id: 't1', rule: { tab_id: 7 } });
    const r = e.out[0];
    const isArray = Array.isArray(r.data);
    const keys = isArray && r.data[0] ? Object.keys(r.data[0]).sort().join(',') : '';
    ck('data 是数组（兼容旧脚本）', isArray, 'isArray=' + isArray);
    ck('元素字段未变', keys === 'domain,httpOnly,name,path,secure,value', keys);
  }

  // 2) meta 携带范围信息
  {
    const e = build({});
    await e.run({ id: 't2', rule: { tab_id: 7 } });
    const m = e.out[0].meta || {};
    ck('meta.scope=tab', m.scope === 'tab', m.scope);
    ck('meta.tab 含 id/url', !!(m.tab && m.tab.id === 7 && m.tab.url), JSON.stringify(m.tab || {}).slice(0, 40));
    ck('meta.count 与数组长度一致', m.count === e.out[0].data.length, m.count + '/' + e.out[0].data.length);
  }

  // 3) 各范围仍按预期过滤
  {
    const e1 = build({});
    await e1.run({ id: 't3', rule: { tab_id: 7 } });
    ck('tab_id 用 {url} 过滤', e1.calls[0].url === 'https://a.com/list?x=1', JSON.stringify(e1.calls[0]));
    ck('url 过滤后只剩 1 条', e1.out[0].data.length === 1);

    const e2 = build({});
    await e2.run({ id: 't4', rule: { url: 'https://b.com/x', domain: 'a.com' } });
    ck('url 优先于 domain', e2.calls[0].url === 'https://b.com/x' && e2.out[0].meta.scope === 'url');

    const e3 = build({});
    await e3.run({ id: 't5', rule: { domain: 'a.com' } });
    ck('domain 路径', JSON.stringify(e3.calls[0]) === '{"domain":"a.com"}' && e3.out[0].meta.scope === 'domain');

    const e4 = build({});
    await e4.run({ id: 't6', rule: {} });
    ck('默认全部（scope=all）', JSON.stringify(e4.calls[0]) === '{}' && e4.out[0].meta.scope === 'all');
  }

  // 4) 错误分支仍明确
  {
    const e1 = build({ tabMissing: true });
    await e1.run({ id: 't7', rule: { tab_id: 99 } });
    ck('tab 不存在报错', e1.out[0].ok === false && /不存在或不可访问/.test(e1.out[0].error));

    const e2 = build({ tabUrl: 'chrome://settings' });
    await e2.run({ id: 't8', rule: { tab_id: 5 } });
    ck('内部页被拒', e2.out[0].ok === false && /不是 http\(s\)/.test(e2.out[0].error));
  }

  const bad = results.filter((x) => !x).length;
  console.log(bad ? '\n' + bad + ' 项失败' : '\n🎉 getcookies 兼容改造回归通过');
  process.exit(bad ? 1 : 0);
})();
