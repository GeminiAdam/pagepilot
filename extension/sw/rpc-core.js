// ============================================================
// PagePilot · 本地 RPC 内核（纯插件模式）
// ------------------------------------------------------------
// 目标：让扩展自身成为"可被任意程序调用"的服务端内核，
//       不再依赖 Node 桥做规则解析 / 任务库 / 结果等待。
// 设计：
//   - 方法名与既有 MCP 工具集保持同构（collector_*），调用方零学习成本；
//   - 任务执行完全复用 background.js 既有 runTask()（20 个策略不改一行）；
//   - 结果回收靠 background 的 postResult 钩子回调 onResult(id, res)；
//   - 对上只暴露两个函数：dispatch(req) 与 onResult(id, res)。
// 协议（两种入参都接受，自动归一）：
//   1) 精简型：{ type:'rpc', id, method:'collector_collect', params:{...} }
//   2) MCP：  { jsonrpc:'2.0', id, method:'tools/call', params:{ name, arguments } }
// 出参统一：{ id, ok:true, data } | { id, ok:false, error:{ code, message } }
// ============================================================
globalThis.PPRpc = (function () {
  'use strict';

  const S = {
    core: null, // { runTask, postResult, CONFIG, instId() }
    rules: null,
    rulesAt: 0,
    scripts: null,
    scriptsAt: 0,
    tasks: new Map(), // requestId -> { resolve, timer, t0, done, res, method }
    log: [],
    startedAt: Date.now(),
  };

  const RULES_URLS = ['configs/rules.json']; // 站点规则默认不内置；需要时由使用方放入 configs/sites/ 并在此登记
  const TASK_TTL_MS = 10 * 60 * 1000; // 结果保留 10 分钟供 collector_task_result 取回

  function err(code, message) {
    return { ok: false, error: { code: code, message: message } };
  }
  function ok(data) {
    return { ok: true, data: data };
  }
  function logEvent(level, msg) {
    S.log.push({ ts: Date.now(), level: level, msg: String(msg).slice(0, 300) });
    if (S.log.length > 50) S.log.shift();
    try { console.log('[pagepilot/rpc]', level, msg); } catch (e) {}
  }
  function newId() {
    const rnd = Math.random().toString(36).slice(2, 8);
    return 'pp-' + Date.now().toString(36) + '-' + rnd;
  }

  // ---------------- 规则与脚本（本地资源，替代桥的文件读取） ----------------
  async function loadRules(force) {
    const now = Date.now();
    if (!force && S.rules && now - S.rulesAt < 60 * 1000) return S.rules;
    const out = {};
    const broken = [];
    for (const rel of RULES_URLS) {
      let txt = null;
      try {
        const r = await fetch(chrome.runtime.getURL(rel));
        if (!r.ok) continue; // 文件不存在属正常（站点规则按需放入）
        txt = await r.text();
      } catch (e) {
        continue;
      }
      if (!txt || !txt.trim()) continue;
      let obj = null;
      try {
        obj = JSON.parse(txt);
      } catch (e) {
        // 语法错误必须报出来：静默跳过会让用户看到「规则不存在」，与真实原因无关
        broken.push(rel + ' 不是合法 JSON：' + ((e && e.message) || e));
        continue;
      }
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
        broken.push(rel + ' 顶层应为对象（键=规则 id），实际是 ' + (Array.isArray(obj) ? 'array' : typeof obj));
        continue;
      }
      Object.assign(out, obj);
    }
    if (broken.length) throw new Error('规则文件有问题：' + broken.join('；'));
    S.rules = out;
    S.rulesAt = now;
    return out;
  }

  async function loadScripts(force) {
    const now = Date.now();
    if (!force && S.scripts && now - S.scriptsAt < 60 * 1000) return S.scripts;
    let idx = null;
    try {
      const r = await fetch(chrome.runtime.getURL('scripts/index.json'));
      if (r.ok) idx = await r.json();
    } catch (e) {}
    const list = Array.isArray(idx) ? idx : (idx && Array.isArray(idx.scripts) ? idx.scripts : []);
    S.scripts = list.map((x) => (typeof x === 'string' ? { name: x } : x));
    S.scriptsAt = now;
    return S.scripts;
  }

  // 统一包装：脚本可为「表达式」或「函数」，函数以参数包调用（与桥端 wrapScript 保持一致）
  function wrapScript(src, paramBag) {
    return `(async () => {
  const __p = ${JSON.stringify(paramBag || {})};
  const __r = (${src});
  const __v = typeof __r === "function" ? await __r(__p) : __r;
  return __v;
})()`;
  }

  // 与桥 resolveRule 等价：params.script 名字 → 读取内置脚本代码并改写为 run_script
  async function resolveRule(rule) {
    if (!rule || !rule.params || !rule.params.script) return rule;
    const name = String(rule.params.script);
    const bag = Object.assign({}, rule.params);
    delete bag.script;
    const base = name.replace(/\.js$/i, '');
    const rel = 'scripts/' + base + '.js';
    let code = '';
    try {
      const r = await fetch(chrome.runtime.getURL(rel));
      if (!r.ok) throw new Error('HTTP ' + r.status);
      code = await r.text();
    } catch (e) {
      throw new Error('脚本不存在或不可读: ' + rel + '（' + e.message + '）');
    }
    return Object.assign({}, rule, {
      strategy: 'run_script',
      world: rule.world || 'MAIN',
      params: Object.assign({}, rule.params, { code: wrapScript(code, bag), scriptName: name }),
    });
  }

  // ---------------- 任务投递与结果回收 ----------------
  function onResult(id, res) {
    const rec = S.tasks.get(id);
    if (!rec || rec.done) return;
    rec.done = true;
    rec.res = res || { ok: false, error: { code: 'EMPTY', message: '空结果' } };
    rec.endAt = Date.now();
    clearTimeout(rec.timer);
    try { rec.resolve(rec.res); } catch (e) {}
  }

  // 传输断开时立刻让所有挂起调用失败：否则调用方要等到超时（最长 300s）才知道连不上。
  function failAllPending(reason) {
    const msg = String(reason || '传输已断开');
    let n = 0;
    for (const [, rec] of S.tasks) {
      if (rec.done) continue;
      rec.done = true;
      rec.res = { ok: false, error: { code: 'TRANSPORT_LOST', message: msg } };
      rec.endAt = Date.now();
      clearTimeout(rec.timer);
      try { rec.resolve(rec.res); } catch (e) {}
      n++;
    }
    return n;
  }
  // 投递任务；wait=null 表示不等待（collector_task 用）
  function submit(task, timeoutSec, method) {
    const id = task.id || newId();
    task.id = id;
    const ms = Math.max(1, Math.min(Number(timeoutSec) || 60, 300)) * 1000;
    let resolveFn = null;
    const wait = new Promise((resolve) => { resolveFn = resolve; });
    const timer = setTimeout(() => {
      const rec = S.tasks.get(id);
      if (rec && !rec.done) {
        rec.done = true;
        rec.res = { ok: false, error: { code: 'TIMEOUT', message: '超时：任务未在 ' + ms / 1000 + 's 内返回' } };
        resolveFn(rec.res);
      }
    }, ms);
    S.tasks.set(id, { resolve: resolveFn, timer: timer, t0: Date.now(), done: false, res: null, method: method || '' });

    // 执行失败（同步抛错）也要回填结果，避免调用方永久挂起
    Promise.resolve()
      .then(() => S.core.runTask(task))
      .catch((e) => onResult(id, { ok: false, error: String((e && e.message) || e) }));

    return { id: id, wait: wait };
  }

  function pruneTasks() {
    const now = Date.now();
    for (const [id, rec] of S.tasks) {
      if (rec.done && rec.endAt && now - rec.endAt > TASK_TTL_MS) S.tasks.delete(id);
      else if (!rec.done && now - rec.t0 > 15 * 60 * 1000) S.tasks.delete(id);
    }
  }

  // ---------------- 方法实现 ----------------
  async function doStatus() {
    const hot = Object.keys(globalThis.__ppHot || {}).length;
    const transport = (globalThis.PPHub && globalThis.PPHub.status) ? globalThis.PPHub.status() : null;
    let pending = 0;
    for (const [, rec] of S.tasks) if (!rec.done) pending++;
    return ok({
      ext: (S.core && S.core.CONFIG && S.core.CONFIG.extName) || 'pagepilot',
      version: (S.core && S.core.CONFIG && S.core.CONFIG.extVersion) || '',
      inst: (S.core && S.core.instId && S.core.instId()) || '',
      mode: 'pure-extension', // 不再依赖本地桥：规则/脚本/任务库均在扩展内
      transports: transport,
      hotCount: hot,
      pendingTasks: pending,
      taskTotal: S.tasks.size,
      queue: (globalThis.__ppQueueStats && globalThis.__ppQueueStats()) || null,
      rulesCount: Object.keys(await loadRules(false)).length,
      scriptsCount: (await loadScripts(false)).length,
      uptimeSec: Math.round((Date.now() - S.startedAt) / 1000),
      log: S.log.slice(-10),
      ts: Date.now(),
    });
  }

  async function doListRules() {
    const rules = await loadRules(true);
    const list = Object.keys(rules).map((id) => {
      const r = rules[id] || {};
      return { id: id, name: r.name || '', site: r.site || '', strategy: r.strategy || '', url_prefix: r.url_prefix || '' };
    });
    return ok({ total: list.length, rules: list });
  }

  async function doListScripts() {
    const scripts = await loadScripts(true);
    return ok({ total: scripts.length, scripts: scripts });
  }

  // 统一的"规则/内联"解析
  async function buildRule(args) {
    if (args.rule_id) {
      const rules = await loadRules(false);
      const r = rules[args.rule_id];
      if (!r) throw new Error('规则不存在: ' + args.rule_id);
      return await resolveRule(Object.assign({ id: args.rule_id }, r));
    }
    if (args.url || args.strategy) {
      return await resolveRule({
        id: '_inline',
        name: 'inline',
        url: args.url || '',
        url_prefix: args.url || '',
        strategy: args.strategy || 'snapshot',
        params: args.params || {},
        world: args.world || '',
      });
    }
    throw new Error('需要 rule_id 或 url+strategy');
  }

  async function doCollect(args, waitIt) {
    const rule = await buildRule(args);
    const task = { kind: 'collect', rule: rule, rule_id: args.rule_id || '_inline', ts: Date.now() };
    const t = submit(task, args.timeout_sec || 60, 'collector_collect');
    if (!waitIt) return ok({ requestId: t.id, accepted: true, ts: Date.now() });
    const res = await t.wait;
    return ok(Object.assign({ requestId: t.id, task_id: t.id }, res));
  }

  async function doTaskResult(args) {
    const rid = String(args.requestId || '');
    const rec = S.tasks.get(rid);
    if (!rec) return err('NOT_FOUND', '无此 requestId: ' + rid);
    if (rec.done) return ok(Object.assign({ requestId: rid, task_id: rid }, rec.res));
    const sec = Math.max(1, Math.min(Number(args.timeout_sec) || 60, 300));
    const res = await Promise.race([
      rec._donePromise || (rec._donePromise = new Promise((res2) => {
        const iv = setInterval(() => { if (rec.done) { clearInterval(iv); res2(rec.res); } }, 150);
        setTimeout(() => { clearInterval(iv); res2(rec.done ? rec.res : { ok: false, error: { code: 'TIMEOUT', message: '等待超时' } }); }, sec * 1000);
      })),
    ]);
    return ok(Object.assign({ requestId: rid, task_id: rid }, res));
  }

  async function doSniff(args) {
    const task = {
      kind: 'sniff',
      rule: {
        url_prefix: args.url_prefix || '',
        url_filter: args.url_filter || '',
        reload: args.reload !== false,
        duration_sec: Number(args.duration_sec) || 8,
      },
      ts: Date.now(),
    };
    const res = await submit(task, args.timeout_sec || 45, 'collector_sniff').wait;
    return ok(Object.assign({ requestId: task.id }, res));
  }

  async function doGetCookies(args) {
    // 与桥端保持一致：tab_id > url > domain > 全部（默认最宽，建议调用方传 tab_id）
    const task = {
      kind: 'getcookies',
      rule: {
        domain: args.domain || '',
        url: args.url || '',
        tab_id: args.tab_id != null ? Number(args.tab_id) : 0,
      },
      ts: Date.now(),
    };
    const res = await submit(task, args.timeout_sec || 45, 'collector_get_cookies').wait;
    return ok(Object.assign({ requestId: task.id }, res));
  }

  async function doApiCall(args) {
    const task = {
      kind: 'collect',
      rule: {
        strategy: 'api_call',
        params: {
          api: args.api,
          appId: args.appId,
          v: args.v,
          body: String(args.body || '{}'),
          maxText: args.maxText,
          signOverride: args.signOverride,
        },
        world: 'MAIN',
        url_prefix: args.url || '',
      },
      ts: Date.now(),
    };
    const res = await submit(task, args.timeout_sec || 45, 'collector_api_call').wait;
    return ok(Object.assign({ requestId: task.id }, res));
  }

  async function doSign(args) {
    const task = {
      kind: 'collect',
      rule: {
        strategy: 'call_signer',
        params: { api: args.api, appId: args.appId, v: args.v, body: String(args.body || '{}') },
        world: 'MAIN',
        url_prefix: args.url || '',
      },
      ts: Date.now(),
    };
    const res = await submit(task, args.timeout_sec || 45, 'collector_sign').wait;
    return ok(Object.assign({ requestId: task.id }, res));
  }

  // 热策略：本地即可完成（扩展自己持有 __ppHot 与持久化），不再需要桥重推
  async function doHotEval(args) {
    const name = String(args.name || '').trim();
    const code = String(args.code || '');
    if (!name || !code) return err('BAD_ARGS', 'hot_eval 需要 name 和 code');
    const task = { kind: 'hot_eval', rule: { name: name, code: code }, ts: Date.now() };
    const res = await submit(task, args.timeout_sec || 45, 'collector_hot_eval').wait;
    return ok(Object.assign({ requestId: task.id }, res));
  }

  // 传输层控制（切换方式 / 查询状态）
  async function doTransport(args) {
    if (!globalThis.PPHub) return err('NO_HUB', '传输层未初始化');
    const a = args || {};
    // 任一可配置字段出现即执行切换；全部缺省时只返回当前状态
    const FIELDS = ['mode', 'wsUrl', 'token', 'enabled', 'nativeEnabled'];
    const wants = FIELDS.some((k) => a[k] !== undefined);
    if (!wants) return ok(globalThis.PPHub.status());
    return ok(
      await globalThis.PPHub.configure({
        mode: a.mode,
        wsUrl: a.wsUrl,
        token: a.token,
        enabled: a.enabled, // WS 通道开关（兼容旧调用）
        nativeEnabled: a.nativeEnabled, // Native 通道开关（与 options 页字段同名）
      })
    );
  }

  const METHODS = {
    collector_status: () => doStatus(),
    collector_list_rules: () => doListRules(),
    collector_scripts_list: () => doListScripts(),
    collector_collect: (a) => doCollect(a, true),
    collector_task: (a) => doCollect(a, false),
    collector_task_result: (a) => doTaskResult(a),
    collector_sniff: (a) => doSniff(a),
    collector_get_cookies: (a) => doGetCookies(a),
    collector_api_call: (a) => doApiCall(a),
    collector_sign: (a) => doSign(a),
    collector_hot_eval: (a) => doHotEval(a),
    pagepilot_transport: (a) => doTransport(a),
    // 兼容别名：允许省略 collector_ 前缀（编程调用更顺手）
    status: () => doStatus(),
    list_rules: () => doListRules(),
    list_scripts: () => doListScripts(),
    collect: (a) => doCollect(a, true),
    task: (a) => doCollect(a, false),
    task_result: (a) => doTaskResult(a),
    sniff: (a) => doSniff(a),
    get_cookies: (a) => doGetCookies(a),
    api_call: (a) => doApiCall(a),
    sign: (a) => doSign(a),
    hot_eval: (a) => doHotEval(a),
    transport: (a) => doTransport(a),
  };

  // 归一化：兼容精简型与 MCP tools/call 两种请求
  function normalize(req) {
    if (!req || typeof req !== 'object') return { id: null, method: '', params: {} };
    if (req.method === 'tools/call' && req.params && req.params.name) {
      return { id: req.id, method: String(req.params.name), params: req.params.arguments || {} };
    }
    if (req.method === 'tools/list') return { id: req.id, method: '__tools_list', params: {} };
    if (req.method === 'ping') return { id: req.id, method: '__ping', params: {} };
    return { id: req.id, method: String(req.method || ''), params: req.params || {} };
  }

  async function dispatch(req) {
    const n = normalize(req);
    if (n.method === '__ping') return { id: n.id, ok: true, data: { pong: true, t: Date.now() } };
    if (n.method === '__tools_list') {
      return {
        id: n.id,
        ok: true,
        data: Object.keys(METHODS).filter((m) => m.indexOf('collector_') === 0).map((m) => ({ name: m })),
      };
    }
    const fn = METHODS[n.method];
    if (!fn) return { id: n.id, ok: false, error: { code: 'NO_METHOD', message: '未知方法: ' + n.method } };
    if (!S.core) return { id: n.id, ok: false, error: { code: 'NOT_READY', message: '内核未就绪（等 SW 初始化）' } };
    pruneTasks();
    try {
      const r = await fn(n.params || {});
      return { id: n.id, ok: r.ok !== false, data: r.data, error: r.error };
    } catch (e) {
      logEvent('error', n.method + ': ' + ((e && e.message) || e));
      return { id: n.id, ok: false, error: { code: 'EXCEPTION', message: String((e && e.message) || e) } };
    }
  }

  function bind(core) {
    S.core = core;
    logEvent('info', '内核绑定完成');
  }

  return { failAllPending: failAllPending,
    bind: bind,
    dispatch: dispatch,
    onResult: onResult,
    status: doStatus,
    methods: METHODS,
  };
})();
