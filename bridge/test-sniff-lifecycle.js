// sniff / hot_eval 生命周期测试：用 mock chrome 验证会话不泄漏、不重复注册、失败可回收
// 用法：node bridge/test-sniff-lifecycle.js
const fs = require('fs');
const path = require('path');

const src = fs.readFileSync(path.join(__dirname, '..', 'extension', 'background.js'), 'utf8');

function sliceFn(name) {
  const i = src.indexOf('async function ' + name) >= 0 ? src.indexOf('async function ' + name) : src.indexOf('function ' + name);
  if (i < 0) throw new Error('未找到函数 ' + name);
  let d = 0;
  for (let k = i; k < src.length; k++) {
    if (src[k] === '{') d++;
    else if (src[k] === '}') { d--; if (d === 0) return src.slice(i, k + 1); }
  }
  throw new Error('括号不匹配: ' + name);
}

function makeEnv(opts) {
  const env = {
    HAS_DEBUGGER: opts.hasDebugger !== false,
    DEBUGGER_VERSION: '1.3',
    sniff: null,
    results: [],
    listeners: 0,
    attached: null,
    detached: 0,
    timers: [],
    done: [],
  };
  env.waitReady = async () => {};
  env.postResult = async (id, r) => { env.results.push({ id, r }); };
  env.chrome = {
    tabs: {
      query: async () => opts.tabs || [{ id: 7, url: 'https://a.com/p', active: true, lastAccessed: 1 }],
      create: async () => ({ id: 9, url: 'https://a.com/p' }),
      reload: async () => {},
    },
    debugger: {
      attach: async () => {
        if (opts.attachFails) throw new Error('attach failed');
        env.attached = opts.tabs ? opts.tabs[0].id : 7;
      },
      detach: async () => { env.detached++; env.attached = null; },
      sendCommand: async () => ({}),
      onEvent: {
        addListener: (fn) => { env.listeners++; env.handler = fn; },
        removeListener: (fn) => { env.listeners = Math.max(0, env.listeners - 1); },
      },
    },
  };
  return env;
}

function build(env) {
  const code = [
    sliceFn('matchUrlPrefix'), // startSniff 依赖：按主机边界匹配标签页
    sliceFn('buildUrlFilter'), // startSniff 依赖：url_filter 解析（子串/正则两套语义）
    sliceFn('startSniff'),
    sliceFn('finishSniff'),
    sliceFn('onDebuggerEvent'),
  ].join('\n\n');
  const fn = new Function(
    'env',
    `"use strict";
     const chrome = env.chrome;
     const HAS_DEBUGGER = env.HAS_DEBUGGER;
     const DEBUGGER_VERSION = env.DEBUGGER_VERSION;
     const waitReady = env.waitReady;
     const postResult = env.postResult;
     const URL_FILTER_MAX = 300;
     let sniff = null;
     ${code}
     return {
       start: startSniff, finish: finishSniff, handler: onDebuggerEvent,
       state: () => sniff,
       // 自动收尾用的定时器在本测试里不真实等待，由用例显式 finish
     };`
  );
  return fn(env);
}

const cases = [];
function test(name, fn) { cases.push([name, fn]); }

test('正常启停：监听器挂上再摘除', async (env) => {
  const api = build(env);
  await api.start({ id: 't1', rule: { url_prefix: 'https://a.com/', duration_sec: 3 } });
  const ok1 = api.state() && env.listeners === 1 && env.attached != null;
  await api.finish();
  return ok1 && env.listeners === 0 && api.state() === null && env.results.length === 1;
});

test('attach 失败：不残留监听器与状态', async (env) => {
  const api = build(env);
  await api.start({ id: 't2', rule: { url_prefix: 'https://a.com/' } });
  return env.listeners === 0 && api.state() === null && env.results.length === 1 && env.results[0].r.ok === false;
});

test('重复启动：监听器不叠加，旧会话先收尾', async (env) => {
  const api = build(env);
  await api.start({ id: 'a', rule: { url_prefix: 'https://a.com/' } });
  await api.start({ id: 'b', rule: { url_prefix: 'https://a.com/' } });
  const single = env.listeners === 1;
  await api.finish();
  return single && env.listeners === 0;
});

test('二次 finish 幂等：只回一次结果', async (env) => {
  const api = build(env);
  await api.start({ id: 'c', rule: { url_prefix: 'https://a.com/' } });
  await api.finish();
  await api.finish();
  return env.results.length === 1 && env.listeners === 0;
});

test('非目标标签页的事件被忽略', async (env) => {
  const api = build(env);
  await api.start({ id: 'd', rule: { url_prefix: 'https://a.com/' } });
  await api.handler({ tabId: 999 }, 'Network.requestWillBeSent', {
    requestId: 'r1', type: 'XHR', request: { url: 'https://a.com/api', method: 'GET', headers: {} },
  });
  const noEntry = api.state().entries.length === 0;
  await api.handler({ tabId: 7 }, 'Network.requestWillBeSent', {
    requestId: 'r2', type: 'XHR', request: { url: 'https://a.com/api', method: 'GET', headers: {} },
  });
  const hasEntry = api.state().entries.length === 1;
  await api.finish();
  return noEntry && hasEntry;
});

test('轻量版拒绝抓包并回报错误', async (env) => {
  const api = build(env);
  await api.start({ id: 'e', rule: {} });
  return env.results.length === 1 && /轻量版/.test(env.results[0].r.error) && env.listeners === 0;
});

(async () => {
  let bad = 0;
  for (const [name, fn] of cases) {
    const env = makeEnv({ attachFails: /attach 失败/.test(name), hasDebugger: !/轻量版/.test(name) });
    let ok = false;
    let err = '';
    try { ok = await fn(env); } catch (e) { err = e.message; }
    if (!ok) bad++;
    console.log('  ' + (ok ? '✅' : '❌') + ' ' + name + (err ? '  (' + err + ')' : ''));
  }
  console.log(bad ? '\n' + bad + ' 项失败' : '\n🎉 抓包生命周期测试通过');
  process.exit(bad ? 1 : 0);
})();
