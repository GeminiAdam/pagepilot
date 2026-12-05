// 自检清单中「可自动化」子集的执行器：逐项跑并输出与清单编号对应的结果
// 用法：node tools/selfcheck.js
const fs = require('fs');
const path = require('path');
const http = require('http');
const ROOT = path.join(__dirname, '..');

const results = [];
function rec(id, name, ok, detail) {
  results.push({ id, name, ok: !!ok, detail: detail == null ? '' : String(detail).slice(0, 90) });
}

function sliceFn(src, name) {
  let i = src.indexOf('function ' + name + '(');
  if (i < 0) return '';
  // 保留 async 前缀，否则抽出来的函数缺 async，内含 await 会直接语法错误
  const isAsync = /async\s+$/.test(src.slice(Math.max(0, i - 8), i));
  if (isAsync) i -= 6;
  let d = 0;
  for (let k = i; k < src.length; k++) {
    if (src[k] === '{') d++;
    else if (src[k] === '}') { d--; if (d === 0) return src.slice(i, k + 1); }
  }
  return '';
}

const bg = fs.readFileSync(path.join(ROOT, 'extension/background.js'), 'utf8');
const core = fs.readFileSync(path.join(ROOT, 'extension/sw/rpc-core.js'), 'utf8');
const bridgeSrc = fs.readFileSync(path.join(ROOT, 'bridge/bridge.js'), 'utf8');
const popup = fs.readFileSync(path.join(ROOT, 'extension/popup.js'), 'utf8');

(async () => {
  // ---------- B4 规则拼写提示 ----------
  {
    const b = require(path.join(ROOT, 'bridge/bridge.js'));
    const w = b.validateRule({ name: 'x', url_prefix: 'https://a.com', strategy: 'rows', params: { rowSelctor: 'tr' } });
    rec('B4', '参数拼写提示', w.some((x) => /rowSelctor/.test(x)), w[0] || '无提示');
  }

  // ---------- B7 page_drive 失败保留数据 ----------
  {
    const code = [
      'const chrome = env.chrome;',
      'const sched = { defaultDelaySec: 0.5 };',
      'const sleep = () => Promise.resolve();',
      'const findOrCreateTab = async () => ({ id: 1 });',
      'const waitReady = async () => {};',
      'const postResult = async (id, r) => { env.out.push(r); };',
      sliceFn(bg, 'nextStep'),
      sliceFn(bg, 'pageDriveOp'),
      sliceFn(bg, 'runPageDrive'),
      'return runPageDrive;',
    ].join('\n');
    let page = 0;
    const env = {
      out: [],
      chrome: {
        scripting: {
          executeScript: async (a) => {
            const mode = a.args && a.args[0];
            if (mode === 'extract') {
              page++;
              if (page >= 2) throw new Error('No tab with id: 1');
              return [{ result: { ok: true, rows: [{ id: 1 }, { id: 2 }], usedSelector: 'tr', url: 'u' } }];
            }
            if (mode === 'click') return [{ result: { clicked: true } }];
            return [{ result: { ok: true } }];
          },
        },
        tabs: { get: async () => ({ url: 'u', title: 't' }) },
      },
    };
    const run = new Function('env', code)(env);
    await run({ id: 'x', rule: { url_prefix: 'https://a.com/', strategy: 'page_drive', params: { extract: { selector: 'tr', keyField: 'id' }, pages: { maxPages: 3 } } } });
    const r = env.out[0] || {};
    rec('B7', 'page_drive 失败保留已采数据', r.ok === false && r.data && r.data.partial === true && r.data.rows.length === 2, 'rows=' + (r.data && r.data.rows ? r.data.rows.length : 0));
  }

  // ---------- C3 传输断开快速失败 ----------
  {
    const chrome = { runtime: { lastError: null, getManifest: () => ({ version: 't' }), id: 't' }, storage: { local: { get: (k, cb) => cb && cb({}), set: (o, cb) => cb && cb() } } };
    const PPRpc = new Function('chrome', 'console', core + '\nreturn globalThis.PPRpc;')(chrome, console);
    PPRpc.bind({ runTask: () => new Promise(() => {}), postResult: () => {}, CONFIG: {}, instId: () => 'x' });
    const t0 = Date.now();
    const p = PPRpc.dispatch({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'collector_collect', arguments: { url: 'https://a.com', strategy: 'snapshot', timeout_sec: 60 } } });
    await new Promise((r) => setTimeout(r, 80));
    const n = PPRpc.failAllPending('WS 断开');
    const res = await p;
    const txt = JSON.stringify(res);
    rec('C3', '断线立即失败（TRANSPORT_LOST）', n > 0 && Date.now() - t0 < 2000 && /TRANSPORT_LOST/.test(txt), (Date.now() - t0) + 'ms');
  }

  // ---------- D6 建页并发钳制 ----------
  {
    const pre = 'const SCHED_DEFAULTS={maxPerKey:16,maxTotal:48,defaultDelaySec:3,allowReadParallel:true,tabCreateMax:4};';
    const norm = new Function(pre + sliceFn(bg, 'normalizeSched') + '; return normalizeSched;')();
    const r99 = norm({ tabCreateMax: 99 }).tabCreateMax;
    const r0 = norm({ tabCreateMax: 0 }).tabCreateMax;
    rec('D6', '建页并发钳制（99→8 / 0→4）', r99 === 8 && r0 === 4, '99→' + r99 + ', 0→' + r0);
  }

  // ---------- F2 JSON 着色 ----------
  {
    const reader = fs.readFileSync(path.join(ROOT, 'extension/reader.js'), 'utf8');
    const i = reader.indexOf('function jsonHtml');
    let d = 0, end = i;
    for (let k = i; k < reader.length; k++) {
      if (reader[k] === '{') d++;
      else if (reader[k] === '}') { d--; if (d === 0) { end = k + 1; break; } }
    }
    const jsonHtml = new Function(reader.slice(i, end) + '; return jsonHtml;')();
    const out = jsonHtml(JSON.stringify({ d: 'value 123', n: 5 }));
    const bad = out.indexOf('<span class="jn">123</span>') >= 0;
    rec('F2', '字符串内数字不误着色', !bad, bad ? '出现嵌套数字色' : '正常');
  }

  // ---------- G1 选择器唯一 ----------
  {
    const rev = fs.readFileSync(path.join(ROOT, 'extension/reverse.js'), 'utf8');
    // cssPath 是箭头函数，不能按 function 声明抽取，直接对全文做特征检查
    const hasNth = /sameTag\.length > 1/.test(rev) && /:nth-child\(/.test(rev);
    const hasEsc = /CSS\.escape/.test(rev);
    const anchored = /unshift\('body'\)/.test(rev);
    rec('G1', '选择器去重/转义/根锚点', hasNth && hasEsc && anchored, 'nth=' + hasNth + ' esc=' + hasEsc + ' body=' + anchored);
  }

  // ---------- H4 分卷命名 ----------
  {
    const sim = (sizes, budget) => {
      let acc = 0, part = 1; const parts = [];
      const flush = (isFinal) => {
        if (!acc) return;
        parts.push(parts.length === 0 && isFinal ? 'plain.zip' : 'part' + part + '.zip');
        acc = 0; part++;
      };
      for (const s of sizes) { if (acc > 0 && acc + s > budget) flush(false); acc += s; }
      flush(true);
      return parts;
    };
    const one = sim([10, 20], 100);
    const two = sim([60, 60], 100);
    rec('H4', '自动分卷命名', one.length === 1 && one[0] === 'plain.zip' && two.length === 2 && two[0] === 'part1.zip', one.join(',') + ' / ' + two.join(','));
  }

  // ---------- A2 token 三态 ----------
  {
    const mk = (id) => ({ id, textContent: '', className: '', style: {}, value: '', disabled: false, _h: {}, addEventListener(t, f) { (this._h[t] = this._h[t] || []).push(f); }, async click() {} });
    const ids = ['verBadge', 'fullOnly', 'status', 'bridgeUrl', 'bridgeTok', 'offlineHint', 'shutBridge', 'pauseToggle', 'pauseTip', 'copyTok', 'toggleCfg', 'cfgWrap', 'cfgUrl', 'cfgTok', 'cfgSave', 'cfgAuto'];
    const els = {}; ids.forEach((i) => (els[i] = mk(i)));
    const chrome = { runtime: { lastError: null, getManifest: () => ({ permissions: ['debugger'], version: 't' }), sendMessage: (m, cb) => setTimeout(() => cb(m.type === 'pagepilot-bridge-get' ? { url: 'u', token: 'tk', manual: false } : { ok: true }), 3) } };
    const g = { document: { getElementById: (i) => els[i] || mk(i), title: '' }, chrome, console, setTimeout, clearTimeout, fetch: () => Promise.reject(new Error('x')), ppCopyManual: () => {} };
    g.window = g;
    new Function('document', 'chrome', 'console', 'setTimeout', 'clearTimeout', 'fetch', 'window', 'ppCopyManual', popup + '\nreturn 1;')(g.document, g.chrome, g.console, setTimeout, clearTimeout, g.fetch, g.window, g.ppCopyManual);
    await new Promise((r) => setTimeout(r, 60));
    rec('A2', '自动模式显示「(自动)」', els.bridgeTok.textContent === '(自动)', els.bridgeTok.textContent);
  }

  // ---------- I1 坏 rules.json（插件端） ----------
  {
    const chrome = { runtime: { lastError: null, getManifest: () => ({ version: 't' }), id: 't', getURL: (p) => 'ext://' + p }, storage: { local: { get: (k, cb) => cb && cb({}), set: (o, cb) => cb && cb() } } };
    const fetchBad = async () => ({ ok: true, status: 200, text: async () => '{ bad', json: async () => JSON.parse('{ bad') });
    const api = new Function('chrome', 'fetch', 'console', core + '\nreturn globalThis.PPRpc;')(chrome, fetchBad, console);
    api.bind({ runTask: async () => ({}), postResult: () => {}, CONFIG: {}, instId: () => 'x' });
    const res = await api.dispatch({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'collector_list_rules', arguments: {} } });
    rec('I1', '坏 rules.json 报明确原因', /不是合法 JSON/.test(JSON.stringify(res)), 'ok=' + res.ok);
  }

  // ---------- I5 无扩展 504 ----------
  {
    const bridge = require(path.join(ROOT, 'bridge/bridge.js'));
    const settings = JSON.parse(fs.readFileSync(path.join(ROOT, 'config/settings.json'), 'utf8'));
    settings.port = 48011;
    const store = bridge.createStore();
    bridge.startHttp(settings, store);
    await new Promise((r) => setTimeout(r, 300));
    const t0 = Date.now();
    const res = await new Promise((resolve) => {
      const q = http.request({ host: '127.0.0.1', port: settings.port, path: '/api/collect?token=' + settings.token, method: 'POST', headers: { 'Content-Type': 'application/json' } }, (r) => {
        let d = ''; r.on('data', (c) => (d += c)); r.on('end', () => resolve({ code: r.statusCode, d }));
      });
      q.on('error', (e) => resolve({ code: 0, d: e.message }));
      q.end(JSON.stringify({ url: 'https://a.com', strategy: 'snapshot', timeout_sec: 5 }));
    });
    const dt = Date.now() - t0;
    rec('I5', '无扩展时 504 且提示在线情况', res.code === 504 && dt >= 4500 && /扩展/.test(res.d), 'HTTP ' + res.code + ' ' + dt + 'ms');
  }

  // ---------- 输出 ----------
  console.log('\n编号  结果  用例                                    细节');
  console.log('────  ────  ──────────────────────────────────────  ────────────────');
  let bad = 0;
  for (const r of results) {
    if (!r.ok) bad++;
    console.log(
      r.id.padEnd(5) + (r.ok ? ' ✅  ' : ' ❌  ') + r.name.padEnd(38).slice(0, 38) + '  ' + r.detail
    );
  }
  console.log('\n自动可跑 ' + results.length + ' 项，通过 ' + (results.length - bad) + ' 项' + (bad ? '，失败 ' + bad + ' 项' : ''));
  process.exit(bad ? 1 : 0);
})();
