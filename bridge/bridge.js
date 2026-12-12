// PagePilot 桥：双通道
//   1) MCP stdio 服务  —— 面向 MCP 客户端（换行分隔 JSON-RPC）
//   2) 本地 HTTP relay —— 面向浏览器扩展（/api/poll 领取任务、/api/result 回传）
// 零第三方依赖，纯 Node 实现。
'use strict';
const http = require('http');
const fs = require('fs');
const vm = require('vm');
const path = require('path');
const crypto = require('crypto');


const MAX_TASKS = 10000;
// 分片上报：单条 32MB 上限之外的兜底通道（扩展把大结果切成多段发过来）
const CHUNK_TOTAL_MAX = 200 * 1024 * 1024;
const chunkBuf = new Map(); // id -> { total, parts[], got, bytes, ts }

function createStore() {
  const tasks = new Map(); // id -> { task, status: queued|running|done|expired, result }
  const waiters = new Map(); // id -> { resolve, timer }
  // 心跳按「实例」维度存：key = inst（扩展持久 ID）优先，缺省退回 ext（兼容旧扩展）
  const heartbeat = new Map(); // key -> { ts, version, ext, inst }
  const statusLog = []; // [{ts, ext, level, msg}] cap 50
  // 任务超时回收：页面导航等原因导致扩展回包丢失时，任务会永久卡在 queued/running，
  // 长期运行会累积并让后续 poll 拿到死任务。默认 120s/180s，可用环境变量覆盖。
  const TTL_QUEUED_MS = Number(process.env.PP_TASK_TTL_QUEUED_SEC || 120) * 1000;
  const TTL_RUNNING_MS = Number(process.env.PP_TASK_TTL_RUNNING_SEC || 180) * 1000;
  // 终态（done/expired）任务的保留期：到期从表中删除，避免长时间运行时内存持续增长
  const RETENTION_MS = Number(process.env.PP_TASK_RETENTION_SEC || 600) * 1000;
  // 认领者的心跳超过该阈值未刷新，视为掉线（扩展崩溃/关闭），任务应能被别的实例接手
  const HB_STALE_MS = Number(process.env.PP_HB_STALE_SEC || 20) * 1000;
  const MAX_REQUEUE = 2;

  function settle(id, payload) {
    const w = waiters.get(id);
    if (w) {
      clearTimeout(w.timer);
      waiters.delete(id);
      w.resolve(payload);
    }
  }

  // 节流：poll 每 1.5 秒一次、多实例同时轮询时，全表扫描会被放大成 CPU 热点。
  // 到期清理本身不需要毫秒级精度，1 秒一次足够。
  let lastSweepAt = 0;

  function sweep(force) {
    const now = Date.now();
    if (!force && now - lastSweepAt < 1000) return;
    lastSweepAt = now;
    // 半途而废的分片（扩展崩溃/网络断）不能永久占内存
    for (const [k, v] of chunkBuf) {
      if (now - (v.ts || now) > 120000) chunkBuf.delete(k);
    }
    let expired = 0;
    let requeued = 0;
    for (const [id, t] of tasks) {
      if (t.status === 'queued' && now - (t.createdAt || now) > TTL_QUEUED_MS) {
        t.status = 'expired';
        t.expiredAt = now;
        settle(id, { expired: true, reason: 'queued-ttl' });
        expired++;
      } else if (t.status === 'running') {
        const age = now - (t.dispatchedAt || now);
        if (age > TTL_RUNNING_MS) {
          t.status = 'expired';
          t.expiredAt = now;
          settle(id, { expired: true, reason: 'running-ttl' });
          expired++;
        } else {
          // 认领者掉线（心跳过期）→ 重新排队，让其他实例接手。
          // 只在"曾经有心跳、随后静默"时判定，避免把匿名轮询的活跃任务误重排。
          const owner = t.claimedBy;
          const hb = owner ? heartbeat.get(owner) : null;
          const ownerGone = !!(owner && hb && now - (hb.ts || 0) > HB_STALE_MS);
          if (ownerGone && age > 5000 && (t.attempts || 0) < MAX_REQUEUE) {
            t.status = 'queued';
            t.attempts = (t.attempts || 0) + 1;
            t.claimedBy = null;
            t.dispatchedAt = 0;
            requeued++;
          }
        }
      }
    }
    // 清理终态任务：done 用 endAt、expired 用 expiredAt 计算保留期
    for (const [id, t] of tasks) {
      if (t.status !== 'done' && t.status !== 'expired') continue;
      const finishedAt = t.endAt || t.expiredAt || t.createdAt || now;
      if (now - finishedAt > RETENTION_MS) tasks.delete(id);
    }
    if (expired) {
      // 注意：不能调用返回对象上的 status()，它不在本闭包作用域内（会抛 ReferenceError 并让进程退出）
      statusLog.unshift({ ts: Date.now(), ext: 'bridge', level: 'warn', msg: `回收超时任务 ${expired} 个` });
      if (statusLog.length > 50) statusLog.pop();
    }
    if (requeued) {
      statusLog.unshift({ ts: Date.now(), ext: 'bridge', level: 'warn', msg: '认领者掉线，重新排队 ' + requeued + ' 个任务' });
      if (statusLog.length > 50) statusLog.pop();
    }
    return expired;
  }

  return {
    enqueue(task) {
      // 容量保护：任务表无上限时，一个跑飞的 agent 循环能把桥的内存吃光
      if (tasks.size >= MAX_TASKS) {
        throw new Error('任务表已满（' + MAX_TASKS + ' 条），请先让扩展回报结果或等待自动清理');
      }
      const id = crypto.randomUUID();
      tasks.set(id, { task: { id, requestId: id, ...task }, status: 'queued', result: null, createdAt: Date.now() });
      return id;
    },
    /**
     * 取任务。带定向语义，解决多实例争抢：
     *  - task.targetInst：只有 inst 完全匹配的实例可取（旧扩展无 inst 一律不给）
     *  - task.targetExt ：只有 ext 匹配的实例可取
     *  - 两者都没有     ：先到先得（保持旧行为）
     */
    poll(inst, ext) {
      sweep();
      for (const [, t] of tasks) {
        if (t.status !== 'queued') continue;
        const tk = t.task || {};
        if (tk.targetInst) {
          if (!inst || tk.targetInst !== inst) continue;
        }
        if (tk.targetExt && tk.targetExt !== (ext || '')) continue;
        t.status = 'running';
        t.claimedBy = inst || ext || null;
        t.dispatchedAt = Date.now();
        return t.task;
      }
      return null;
    },
    result(id, res) {
      const t = tasks.get(id);
      if (!t) return false;
      t.status = 'done';
      t.endAt = Date.now();
      t.result = res;
      const w = waiters.get(id);
      if (w) {
        clearTimeout(w.timer);
        waiters.delete(id);
        w.resolve(res);
      }
      return true;
    },
    // 供调用方在 wait 之前先判断 id 是否存在，避免为一个不存在的 id 干等 45 秒
    has(id) {
      return tasks.has(id);
    },
    wait(id, timeoutMs) {
      return new Promise((resolve) => {
        const t = tasks.get(id);
        if (t && t.status === 'done') return resolve(t.result);
        if (t && t.status === 'expired') return resolve({ expired: true });
        const timer = setTimeout(() => {
          waiters.delete(id);
          // 调用方已放弃：把仍未被领取的任务标为过期，避免扩展稍后上线领到陈旧任务白跑一遍
          const cur = tasks.get(id);
          if (cur && cur.status === 'queued') cur.status = 'expired';
          resolve({ timeout: true });
        }, timeoutMs);
        waiters.set(id, { resolve, timer });
      });
    },
    // 保活：扩展轮询时上报心跳（inst 为实例持久 ID，可选）
    heartbeatSet(ext, version, inst) {
      const key = inst || ext || 'unknown';
      const now = Date.now();
      heartbeat.set(key, { ts: now, version: version || null, ext: ext || 'unknown', inst: inst || null });
      // 清理长期未上报的实例，避免多实例切换后心跳表只增不减
      for (const [k, h] of heartbeat) {
        if (now - (h.ts || 0) > 600000) heartbeat.delete(k);
      }
    },
    heartbeatGet(ext, inst) {
      if (inst) {
        const h = heartbeat.get(inst);
        if (h) return h;
      }
      // 兼容旧调用：按 ext 找任一匹配实例
      for (const [, h] of heartbeat) {
        if (h.ext === (ext || 'unknown')) return h;
      }
      return null;
    },
    // 状态日志（扩展上报的异常/版本不匹配等）
    status(msg) {
      statusLog.unshift({ ts: Date.now(), ...msg });
      if (statusLog.length > 50) statusLog.pop();
    },
    stats() {
      sweep();
      const counts = { queued: 0, running: 0, done: 0, expired: 0 };
      for (const [, t] of tasks) counts[t.status] = (counts[t.status] || 0) + 1;
      const exts = [];
      const instances = [];
      for (const [key, h] of heartbeat) {
        const online = Date.now() - h.ts < 10000;
        exts.push({ ext: h.ext, key, ts: h.ts, version: h.version, online });
        if (h.inst) instances.push({ inst: h.inst, ext: h.ext, ts: h.ts, version: h.version, online });
      }
      return { counts, exts, instances, statusLog: statusLog.slice(0, 10) };
    },
  };
}

// 统一的请求体读取：超过上限立即断开，避免一个大结果把桥的内存/磁盘撑爆
function readBody(req, res, limitBytes, onDone) {
  let body = '';
  let overflow = false;
  req.on('data', (c) => {
    if (overflow) return; // 已超限：继续排空但不累积，避免内存增长
    body += c;
    if (body.length > limitBytes) {
      overflow = true;
      body = '';
    }
  });
  req.on('end', () => {
    if (overflow) {
      // 在 end 时回 413：若在 data 阶段直接 destroy，客户端只会看到 ECONNRESET，拿不到原因
      send413(res, limitBytes);
      return;
    }
    onDone(body);
  });
}

// 通用请求体读取：与 readBody 同语义，但接受一个结束回调（兼容旧的"累积到 end 再解析"写法）。
// 用途：统一给此前没有上限的端点加保护——超限时排空后回 413，而不是把内存吃光。
function collectBody(req, res, limit, onEnd) {
  let body = '';
  let over = false;
  req.on('data', (c) => {
    if (over) return;
    body += c;
    if (body.length > limit) { over = true; body = ''; }
  });
  req.on('end', () => {
    if (over) return send413(res, limit);
    onEnd(body);
  });
}

function send413(res, limitBytes) {
  try {
    res.writeHead(413, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: '请求体过大（上限 ' + Math.round(limitBytes / 1048576) + 'MB）' }));
  } catch (e) {}
}

// 规则字段校验：拼错的字段不会报错，只会静默失效（如 rowSelctor 写完毫无反应）。
// 策略：不做白名单强校验（会误伤自定义字段），只在「与已知字段编辑距离<=1」时提示。
const RULE_TOP_FIELDS = [
  'id', 'name', 'site', 'url_prefix', 'url', 'url_filter', 'strategy', 'params',
  'world', 'code', 'reload', 'duration_sec', 'domain', 'pages', 'desc', 'note',
  'selectors', 'steps', 'maxText', 'delayMs',
];
const RULE_PARAM_KEYS = [
  'action', 'apiUrl', 'button', 'clickCount', 'code', 'cookieDomain', 'delayMs',
  'endsWith', 'event', 'extract', 'headerNames', 'includeExtensionPages', 'keepUrl',
  'keyCode', 'max', 'maxText', 'pages', 'rowSelector', 'selector', 'selectors',
  'signerGlobal', 'steps', 'tabIds', 'text', 'tokenGlobal', 'urlFilter', 'urlPattern',
  'value', 'x', 'y', 'filter', 'waitFor', 'timeoutMs', 'scrollTo', 'scrollTimes',
];

// 编辑距离 <=1 的快速判定
function withinOneEdit(a, b) {
  if (a === b) return true;
  const la = a.length, lb = b.length;
  if (Math.abs(la - lb) > 1) return false;
  let i = 0;
  while (i < la && i < lb && a[i] === b[i]) i++;
  if (la === lb) return a.slice(i + 1) === b.slice(i + 1);
  return la > lb ? a.slice(i + 1) === b.slice(i) : a.slice(i) === b.slice(i + 1);
}

function suggestFor(key, known) {
  const k = String(key).toLowerCase();
  for (const c of known) if (withinOneEdit(k, String(c).toLowerCase())) return c;
  return null;
}

function validateRule(rule) {
  const warns = [];
  if (!rule || typeof rule !== 'object') return warns;
  for (const k of Object.keys(rule)) {
    if (RULE_TOP_FIELDS.includes(k)) continue;
    const sug = suggestFor(k, RULE_TOP_FIELDS);
    if (sug) warns.push('规则字段「' + k + '」可能是「' + sug + '」的拼写错误，该字段不会被读取');
  }
  const params = rule.params;
  if (params && typeof params === 'object') {
    for (const k of Object.keys(params)) {
      if (RULE_PARAM_KEYS.includes(k)) continue;
      const sug = suggestFor(k, RULE_PARAM_KEYS);
      if (sug) warns.push('参数「' + k + '」可能是「' + sug + '」的拼写错误，该参数不会被读取');
    }
  }
  // url_filter 两套语义：默认子串，/pattern/flags 才是正则。
  // 用户常直接写 a|b、\.json 这类正则片段，会被当字面量，结果一条也抓不到。
  if (typeof rule.url_filter === 'string' && rule.url_filter) {
    const uf = rule.url_filter;
    const isSlashForm = /^\/(.+)\/([gimsuy]*)$/.test(uf);
    if (!isSlashForm && /[\\|()\[\]{}^$*+?]/.test(uf)) {
      warns.push('url_filter 默认是子串匹配，含正则符号「' + uf + '」会按字面量处理；如需正则请写成 /pattern/flags');
    }
  }
  // 策略与参数位置强相关：rows 读 params.selector，page_drive 读 params.extract.rowSelector，
  // 写错不会报错，只会静默抓到整表（含表头）。这里给出明确提示。
  const strat = String(rule.strategy || '').toLowerCase();
  if (strat === 'rows' && !params.selector && params.rowSelector && !params.extract) {
    warns.push('rows 策略读的是 params.selector，params.rowSelector 不会被读取（extract.rowSelector 属于 page_drive）');
  }
  if (strat === 'page_drive' && params.selector && !(params.extract && params.extract.rowSelector)) {
    warns.push('page_drive 的行选择器应写在 params.extract.rowSelector，params.selector 不会被读取');
  }
  // world 只接受 MAIN / ISOLATED（大小写不敏感），其它值会被静默按 ISOLATED 处理
  if (rule.world != null && rule.world !== '') {
    const wv = String(rule.world).toUpperCase();
    if (wv !== 'MAIN' && wv !== 'ISOLATED') {
      warns.push('world 取值「' + rule.world + '」无效，只支持 MAIN 或 ISOLATED（大小写不敏感），当前会被按 ISOLATED 处理');
    }
  }
  return warns;
}
function loadRules(rulesPath) {
  let raw;
  try {
    raw = fs.readFileSync(rulesPath, 'utf8');
  } catch (e) {
    throw new Error('规则文件读取失败: ' + rulesPath + '（' + e.message + '）');
  }
  // 空文件视为"暂无规则"，但语法错误必须报出来：
  // 以前统一 catch 返回 {}，用户规则里少个逗号就会变成"所有规则都不存在"，极难自查。
  if (!raw.trim()) return {};
  let obj;
  try {
    obj = JSON.parse(raw);
  } catch (e) {
    throw new Error('规则文件不是合法 JSON: ' + rulesPath + ' → ' + e.message);
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    throw new Error('规则文件格式错误：顶层应为对象（键=规则 id），实际是 ' + (Array.isArray(obj) ? 'array' : typeof obj));
  }
  const out = {};
  for (const id of Object.keys(obj)) {
    const r = obj[id];
    // 跳过 null / 数组等坏条目，避免后续读取 r.name 时抛"读 undefined"这类无关报错
    if (!r || typeof r !== 'object' || Array.isArray(r)) continue;
    out[id] = r;
  }
  return out;
}

// ---------------- 运行时下发脚本（加采集逻辑只改脚本，不用重载扩展） ----------------
// scriptsDir 下的 .js 文件 = 页面 MAIN world 可执行的表达式/函数；params 经 __p 传入。
// 文件内容约定：一个 JS 表达式；若是函数（含 async），则以 (params) 调用。返回值必须是 JSON 可序列化。
function listScripts(scriptsDir) {
  try {
    return fs
      .readdirSync(scriptsDir)
      .filter((f) => f.endsWith('.js'))
      .map((f) => {
        const st = fs.statSync(path.join(scriptsDir, f));
        return { name: f, size: st.size, mtime: st.mtime.toISOString() };
      });
  } catch (e) {
    return [];
  }
}

function loadScriptCode(scriptsDir, name, paramBag) {
  let safe = path.basename(String(name || '')).replace(/[\/]/g, '');
  if (safe && !safe.endsWith('.js')) safe += '.js';   // 文档与内核均按「不带后缀的脚本名」传参
  const p = path.join(scriptsDir, safe);
  if (!safe.endsWith('.js') || !fs.existsSync(p)) throw new Error('脚本不存在: ' + name + '（查找 ' + p + '）');
  return wrapScript(fs.readFileSync(p, 'utf8'), paramBag);
}

function wrapScript(src, paramBag) {
  // 统一包装：脚本可为「表达式」或「函数」；函数以参数包调用，整体 async IIFE，返回值须可 JSON 序列化
  return `(async () => {
  const __p = ${JSON.stringify(paramBag || {})};
  const __r = (${src});
  const __v = typeof __r === "function" ? await __r(__p) : __r;
  return __v;
})()`;
}

// 规则解析：若规则 params.script 指定脚本 → 从 scriptsDir 加载并改写为 run_script 任务（运行时下发）
function resolveRule(rule, settings) {
  if (!rule || !rule.params || !rule.params.script) return rule;
  const bag = Object.assign({}, rule.params);
  delete bag.script;
  const code = loadScriptCode(settings.scriptsDir, rule.params.script, bag);
  return {
    ...rule,
    strategy: 'run_script',
    world: rule.world || 'MAIN',
    params: {
      ...rule.params,
      code,
      scriptName: rule.params.script,
    },
  };
}

// ---------------- 热策略持久化（策略代码运行时推给扩展，无需重载；SW 重启后自动重推） ----------------
function loadHotStrategies(hotPath) {
  try {
    return JSON.parse(fs.readFileSync(hotPath, 'utf8'));
  } catch (e) {
    return {};
  }
}

function saveHotStrategies(hotPath, map) {
  try {
    fs.writeFileSync(hotPath, JSON.stringify(map, null, 2));
  } catch (e) {}
}

// ---------------- MCP stdio ----------------
function mcpResult(id, content, isError) {
  return {
    jsonrpc: '2.0',
    id,
    result: {
      content: [{ type: 'text', text: content }],
      ...(isError ? { isError: true } : {}),
    },
  };
}

function handleMcpRequest(req, store, settings) {
  switch (req.method) {
    case 'initialize':
      return {
        jsonrpc: '2.0',
        id: req.id,
        result: {
          protocolVersion: (req.params && req.params.protocolVersion) || '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'pagepilot-bridge', version: '1.0.0' },
        },
      };
    case 'ping':
      return { jsonrpc: '2.0', id: req.id, result: {} };
    case 'tools/list':
      return {
        jsonrpc: '2.0',
        id: req.id,
        result: {
          tools: [
            {
              name: 'collector_list_rules',
              description: '列出采集桥中可用的采集规则（站点/页面配置）。',
              inputSchema: { type: 'object', properties: {}, additionalProperties: false },
            },
            {
              name: 'collector_sniff',
              description:
                '抓取页面 XHR/Fetch 请求（方法/URL/请求头/参数/响应体），用于 API 接口分析。可触发页面刷新以捕获初始请求。返回请求列表（响应体每条约 200KB 上限）。',
              inputSchema: {
                type: 'object',
                properties: {
                  url_filter: {
                    type: 'string',
                    description:
                      '（可选）URL 过滤：默认按子串包含；写成 /pattern/flags 时按正则匹配（如 /\\/(api|order)\\/i）；空 = 全部 XHR/Fetch',
                  },
                  url_prefix: { type: 'string', description: '（可选）指定页面 URL 前缀；空 = 当前活动标签页' },
                  reload: { type: 'boolean', description: '是否刷新页面触发初始请求，默认 true' },
                  duration_sec: { type: 'number', description: '抓包时长秒，默认 8，范围 3-30' },
                  timeout_sec: { type: 'number', description: '等待结果秒数，默认 45' },
                },
                additionalProperties: false,
              },
            },
            {
              name: 'collector_api_call',
              description:
                '在浏览器页面内执行带现场签名的 API 请求（保留浏览器指纹/Cookie，规避 Node 层反爬检测）。body 为完整请求体 JSON 字符串。',
              inputSchema: {
                type: 'object',
                properties: {
                  api: { type: 'string', description: '接口名' },
                  appId: { type: 'string', description: '应用 ID，默认 3MC69M4R3HFKCQ4S01DN' },
                  v: { type: 'string', description: 'API 版本，默认 1.0' },
                  body: { type: 'string', description: '请求体 JSON 字符串' },
                  signOverride: { type: 'string', description: '（可选）外部签名覆盖（如离线产物），跳过浏览器现场签名' },
                  url: { type: 'string', description: '（可选）目标页面 URL 前缀；不填则不做域名限定，由页面上下文决定' },
                  maxText: { type: 'number', description: '响应体截断长度，默认 30000' },
                  timeout_sec: { type: 'number', description: '等待结果秒数，默认 45' },
                },
                additionalProperties: false,
              },
            },
            {
              name: 'collector_sign',
              description:
                '调用页面签名器现场生成签名，供脚本重放使用。签名器全局名由 params.signerGlobal 指定；body 必须与即将发送的请求体完全一致（JSON 字符串）。',
              inputSchema: {
                type: 'object',
                properties: {
                  api: { type: 'string', description: '接口名，如 your.service.Method' },
                  appId: { type: 'string', description: '应用 ID，默认 3MC69M4R3HFKCQ4S01DN' },
                  v: { type: 'string', description: 'API 版本，默认 1.0' },
                  body: { type: 'string', description: '请求体 JSON 字符串（必须与发送的 body 完全一致）' },
                  url: { type: 'string', description: '（可选）目标页面 URL 前缀；不填则不做域名限定，由页面上下文决定' },
                  timeout_sec: { type: 'number', description: '等待结果秒数，默认 45' },
                },
                additionalProperties: false,
              },
            },
            {
              name: 'collector_get_cookies',
              description: '导出登录态 Cookie（含 HttpOnly），用于脚本重放。返回 data=Cookie 数组，meta.scope 标明取数范围（tab/url/domain/all）。建议用 tab_id 只取该页生效的 Cookie；不传则返回全部（最宽）。',
              inputSchema: {
                type: 'object',
                properties: {
                  tab_id: {
                    type: 'number',
                    description: '（可选，推荐）按标签页取：返回该页当前地址生效的 Cookie（含父域、按 path/secure 过滤）',
                  },
                  url: { type: 'string', description: '（可选）按地址取：返回发往该地址时会带上的 Cookie' },
                  domain: { type: 'string', description: '（可选）限定域名，如 example.com；空 = 全部（最宽，慎用）' },
                  timeout_sec: { type: 'number', description: '等待结果秒数，默认 45' },
                  target_inst: {
                    type: 'string',
                    description: '（可选）只由指定实例执行，用于区分多个浏览器（见 collector_status 的 instances[].inst）',
                  },
                },
                additionalProperties: false,
              },
            },
            {
              name: 'collector_collect',
              description:
                '调用浏览器扩展执行一次页面采集：按规则 ID 或直接给 url+strategy+params 注入采集策略，返回结构化数据。需要浏览器与 PagePilot 扩展在线。策略: snapshot / rows / json_field / api_call / call_signer / run_script(运行时下发脚本, 见 collector_scripts_list) / page_drive(页面驱动取数) / dom_info(选择器侦察) / tabs_ctl 等。params.script 可指定 scripts 目录下的脚本名（运行时下发，无需重载扩展）。',
              inputSchema: {
                type: 'object',
                properties: {
                  rule_id: { type: 'string', description: '规则 ID，见 collector_list_rules' },
                  url: { type: 'string', description: '（可选）直接指定页面 URL，与 rule_id 二选一' },
                  strategy: { type: 'string', description: '（可选，内联时用）采集策略，默认 snapshot' },
                  params: { type: 'object', description: '（可选，内联时用）策略参数，如 {selector,max,maxText,path,script,code,extract,pages}' },
                  world: { type: 'string', enum: ['ISOLATED', 'MAIN'], description: '（可选）执行环境；run_script/api_call/call_signer 默认 MAIN，其余默认 ISOLATED' },
                  timeout_sec: { type: 'number', description: '等待结果秒数，默认 45' },
                  target_inst: {
                    type: 'string',
                    description: '（可选）只投递给指定实例 ID，避免多浏览器争抢；见 collector_status 的 instances[].inst',
                  },
                },
                additionalProperties: false,
              },
            },
            {
              name: 'collector_scripts_list',
              description: '列出 scripts 目录下可运行时下发的采集脚本（.js，供 run_script 使用）。',
              inputSchema: { type: 'object', properties: {}, additionalProperties: false },
            },
            {
              name: 'collector_task',
              description:
                '投递一个采集任务并立即返回 requestId（异步解耦：不等待结果）。之后用 collector_task_result 按 requestId 取回关联结果，支持多任务并发。',
              inputSchema: {
                type: 'object',
                properties: {
                  rule_id: { type: 'string', description: '规则 ID，见 collector_list_rules' },
                  url: { type: 'string', description: '（可选）直接指定页面 URL' },
                  strategy: { type: 'string', description: '（可选，内联时用）采集策略' },
                  params: { type: 'object', description: '（可选）策略参数' },
                  world: { type: 'string', enum: ['ISOLATED', 'MAIN'], description: '（可选）执行环境；run_script/api_call/call_signer 默认 MAIN，其余默认 ISOLATED' },
                  target_inst: {
                    type: 'string',
                    description: '（可选）只投递给指定实例 ID，避免多浏览器争抢；见 collector_status 的 instances[].inst',
                  },
                },
                additionalProperties: false,
              },
            },
            {
              name: 'collector_task_result',
              description: '按 requestId 取回 collector_task 投递的任务结果（阻塞等待至超时）。',
              inputSchema: {
                type: 'object',
                properties: {
                  requestId: { type: 'string', description: 'collector_task 返回的 requestId' },
                  timeout_sec: { type: 'number', description: '等待秒数，默认 45' },
                },
                additionalProperties: false,
              },
            },
            {
              name: 'collector_status',
              description: '桥与扩展状态总览：桥版本、扩展在线/版本/最后心跳、任务队列统计、最近状态日志（版本不匹配等）。',
              inputSchema: { type: 'object', properties: {}, additionalProperties: false },
            },
            {
              name: 'collector_hot_eval',
              description:
                '热加载采集策略：把策略代码运行时推送给扩展后台执行并注册到 __ppHot，之后按 rule.strategy 直接可用 —— 新增/修改采集策略无需重载扩展。代码会被持久化，SW 重启后自动恢复。示例：globalThis.__ppHot["my_strategy"] = async (ctx) => { ...; return data; }，ctx={tabId,params,rule,sleep}。',
              inputSchema: {
                type: 'object',
                properties: {
                  name: { type: 'string', description: '策略名' },
                  code: { type: 'string', description: '策略代码（注册到 globalThis.__ppHot[<name>]）' },
                  timeout_sec: { type: 'number', description: '等待秒数，默认 45' },
                },
                additionalProperties: false,
              },
            },
          ],
        },
      };
    case 'tools/call':
      return handleToolCall(req, store, settings);
    default:
      return null; // 通知/未知方法：不响应
  }
}

// 编码探测解码：GBK/GB18030、UTF-16（带 BOM）、UTF-8（含 BOM）都能正确还原；
// 二进制直接判定，避免把 .exe/.zip 当文本渲染成乱码。
function decodeText(buf) {
  const u8 = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  try {
    if (u8.length >= 3 && u8[0] === 0xef && u8[1] === 0xbb && u8[2] === 0xbf) {
      return { text: new TextDecoder('utf-8').decode(u8.subarray(3)), encoding: 'utf-8-bom', binary: false };
    }
    if (u8.length >= 2 && u8[0] === 0xff && u8[1] === 0xfe) {
      return { text: new TextDecoder('utf-16le').decode(u8.subarray(2)), encoding: 'utf-16le', binary: false };
    }
    if (u8.length >= 2 && u8[0] === 0xfe && u8[1] === 0xff) {
      return { text: new TextDecoder('utf-16be').decode(u8.subarray(2)), encoding: 'utf-16be', binary: false };
    }
    // 无 BOM：先按 NUL 占比判断二进制（正常文本极少含 NUL）
    const probe = Math.min(u8.length, 8192);
    let nul = 0;
    for (let i = 0; i < probe; i++) if (u8[i] === 0) nul++;
    if (probe > 0 && nul / probe > 0.05) return { text: '', encoding: 'binary', binary: true };
    // 严格 UTF-8：非法字节序列会抛错，借此识别非 UTF-8 文本
    try {
      return { text: new TextDecoder('utf-8', { fatal: true }).decode(u8), encoding: 'utf-8', binary: false };
    } catch (e) {}
    // 回退 GB18030（向下兼容 GBK / GB2312，覆盖绝大多数中文旧文件）
    try {
      return { text: new TextDecoder('gb18030').decode(u8), encoding: 'gb18030', binary: false };
    } catch (e) {}
    return { text: new TextDecoder('utf-8').decode(u8), encoding: 'utf-8-lossy', binary: false };
  } catch (e) {
    return { text: '', encoding: 'unknown', binary: true };
  }
}

async function handleToolCall(req, store, settings) {
  const { name, arguments: args } = req.params || {};
  try {
    if (name === 'collector_list_rules') {
      const rules = loadRules(settings.rulesPath);
      const list = Object.entries(rules).map(([id, r]) => ({
        id,
        name: r.name,
        site: r.site,
        url_prefix: r.url_prefix,
      }));
      return mcpResult(req.id, JSON.stringify(list, null, 2), false);
    }

    if (name === 'collector_sniff') {
      // 无 url_prefix 时扩展会抓"最近访问的标签页"，抓错页面的排查成本很高，这里要求显式指定
      if (!args.url_prefix) return mcpResult(req.id, 'collector_sniff 需要 url_prefix（要抓包的站点地址前缀，如 https://a.com/）', true);
      const id = store.enqueue({
        kind: 'sniff',
        rule: {
          url_prefix: args.url_prefix || '',
          url_filter: args.url_filter || '',
          reload: args.reload !== false,
          duration_sec: Number(args.duration_sec) || 8,
        },
        ts: Date.now(),
      });
      const timeoutSec = Math.min(Math.max(Number(args.timeout_sec) || 45, 5), 300);
      const result = await store.wait(id, timeoutSec * 1000);
      if (result && result.timeout) {
        return mcpResult(req.id, '超时：扩展未在时限内返回（扩展是否已加载？浏览器是否在线？）', true);
      }
      {
        const warns = validateRule(rule);
        const payload = Object.assign({ requestId: id, task_id: id }, result);
        if (warns.length) payload.warnings = warns;
        return mcpResult(req.id, JSON.stringify(payload, null, 2), false);
      }
    }

    if (name === 'collector_api_call') {
      if (!args.url) return mcpResult(req.id, 'collector_api_call 需要 url（目标接口所在页面地址）', true);
      if (!args.api) return mcpResult(req.id, 'collector_api_call 需要 api（接口标识，见规则里的 params.api）', true);
      const id = store.enqueue({
        kind: 'collect',
        rule: {
          strategy: 'api_call',
          params: { api: args.api, appId: args.appId, v: args.v, body: String(args.body || '{}'), maxText: args.maxText, signOverride: args.signOverride },
          world: 'MAIN',
          url_prefix: args.url || '',
        },
        ts: Date.now(),
      });
      const timeoutSec = Math.min(Math.max(Number(args.timeout_sec) || 45, 5), 300);
      const result = await store.wait(id, timeoutSec * 1000);
      if (result && result.timeout) {
        return mcpResult(req.id, '超时：扩展未在时限内返回（浏览器是否在线？目标页面是否已打开？）', true);
      }
      return mcpResult(req.id, JSON.stringify({ requestId: id, task_id: id, ...result }, null, 2), false);
    }

    if (name === 'collector_sign') {
      if (!args.url) return mcpResult(req.id, 'collector_sign 需要 url（提供签名函数的页面地址）', true);
      if (!args.api) return mcpResult(req.id, 'collector_sign 需要 api（签名函数标识）', true);
      const id = store.enqueue({
        kind: 'collect',
        rule: {
          strategy: 'call_signer',
          params: { api: args.api, appId: args.appId, v: args.v, body: String(args.body || '{}') },
          world: 'MAIN',
          url_prefix: args.url || '',
        },
        ts: Date.now(),
      });
      const timeoutSec = Math.min(Math.max(Number(args.timeout_sec) || 45, 5), 300);
      const result = await store.wait(id, timeoutSec * 1000);
      if (result && result.timeout) {
        return mcpResult(req.id, '超时：扩展未在时限内返回（浏览器是否在线？目标页面是否已打开？）', true);
      }
      return mcpResult(req.id, JSON.stringify({ requestId: id, task_id: id, ...result }, null, 2), false);
    }

    if (name === 'collector_get_cookies') {
      const id = store.enqueue({
        kind: 'getcookies',
        rule: {
          domain: args.domain || '',
          url: args.url || '',
          tab_id: args.tab_id != null ? Number(args.tab_id) : 0,
        },
        ts: Date.now(),
        ...(args.target_inst ? { targetInst: String(args.target_inst) } : {}),
      });
      const timeoutSec = Math.min(Math.max(Number(args.timeout_sec) || 45, 5), 300);
      const result = await store.wait(id, timeoutSec * 1000);
      if (result && result.timeout) {
        return mcpResult(req.id, '超时：扩展未在时限内返回（扩展是否已加载？浏览器是否在线？）', true);
      }
      return mcpResult(req.id, JSON.stringify({ requestId: id, task_id: id, ...result }, null, 2), false);
    }

    if (name === 'collector_collect') {
      const rules = loadRules(settings.rulesPath);
      let rule = null;
      if (args.rule_id) {
        rule = rules[args.rule_id];
        if (!rule) return mcpResult(req.id, `规则不存在: ${args.rule_id}`, true);
      } else if (args.url || args.strategy) {
        rule = {
          id: '_inline',
          name: 'inline',
          url: args.url || '',
          url_prefix: args.url || '',
          strategy: args.strategy || 'snapshot',
          params: args.params || {},
          world: args.world || '',
        };
      } else {
        return mcpResult(req.id, '需要 rule_id 或 url+strategy', true);
      }
      // 运行时下发：params.script → 从 scripts 目录加载代码改写为 run_script
      try {
        rule = resolveRule(rule, settings);
      } catch (e) {
        return mcpResult(req.id, String(e.message), true);
      }
      const timeoutSec = Math.min(Math.max(Number(args.timeout_sec) || 45, 5), 300);
      const id = store.enqueue({ rule, rule_id: args.rule_id || '_inline', ts: Date.now(), ...(args.target_inst ? { targetInst: String(args.target_inst) } : {}) });
      const result = await store.wait(id, timeoutSec * 1000);
      if (result && result.timeout) {
        return mcpResult(req.id, '超时：扩展未在时限内返回（扩展是否已加载？浏览器是否在线？查看扩展控制台排查）', true);
      }
      return mcpResult(req.id, JSON.stringify({ requestId: id, task_id: id, ...result }, null, 2), false);
    }

    if (name === 'collector_scripts_list') {
      return mcpResult(req.id, JSON.stringify({ scripts: listScripts(settings.scriptsDir) }, null, 2), false);
    }

    // 异步解耦：投递立即返回 requestId，结果按 requestId 关联取回
    if (name === 'collector_task') {
      const rules = loadRules(settings.rulesPath);
      let rule = null;
      if (args.rule_id) {
        rule = rules[args.rule_id];
        if (!rule) return mcpResult(req.id, `规则不存在: ${args.rule_id}`, true);
      } else if (args.url || args.strategy) {
        rule = {
          id: '_inline',
          name: 'inline',
          url: args.url || '',
          url_prefix: args.url || '',
          strategy: args.strategy || 'snapshot',
          params: args.params || {},
          world: args.world || '',
        };
      } else {
        return mcpResult(req.id, '需要 rule_id 或 url+strategy', true);
      }
      try {
        rule = resolveRule(rule, settings);
      } catch (e) {
        return mcpResult(req.id, String(e.message), true);
      }
      const id = store.enqueue({ rule, rule_id: args.rule_id || '_inline', ts: Date.now(), ...(args.target_inst ? { targetInst: String(args.target_inst) } : {}) });
      return mcpResult(req.id, JSON.stringify({ requestId: id, task_id: id, queued: true }, null, 2), false);
    }

    if (name === 'collector_task_result') {
      const requestId = String(args.requestId || '');
      if (!requestId) return mcpResult(req.id, 'collector_task_result 需要 requestId', true);
      if (!store.has(requestId)) return mcpResult(req.id, 'NOT_FOUND: 无此 requestId: ' + requestId + '（可能已过期，结果默认保留 10 分钟）', true);
      const timeoutSec = Math.min(Math.max(Number(args.timeout_sec) || 45, 5), 300);
      const result = await store.wait(requestId, timeoutSec * 1000);
      if (result && result.timeout) {
        return mcpResult(req.id, `超时：requestId=${requestId} 未在时限内返回（扩展是否在线？）`, true);
      }
      return mcpResult(req.id, JSON.stringify({ requestId, ...result }, null, 2), false);
    }

    if (name === 'collector_status') {
      const stats = store.stats();
      const exts = (stats.exts || []).map((e) => ({
        ext: e.ext,
        online: e.online,
        version: e.version,
        lastSeen: e.ts,
      }));
      // 实例列表：inst 为本浏览器实例的持久 ID，投递任务时用 target_inst 定向，避免多实例争抢
      const instances = (stats.instances || []).map((i) => ({
        inst: i.inst,
        ext: i.ext,
        online: i.online,
        version: i.version,
        lastSeen: i.ts,
      }));
      return mcpResult(
        req.id,
        JSON.stringify(
          {
            bridgeVersion: settings.bridgeVersion,
            ts: Date.now(),
            extensions: exts,
            instances: instances,
            tasks: stats.counts,
            hotStrategies: Object.keys(loadHotStrategies(settings.hotPath)),
            statusLog: stats.statusLog,
          },
          null,
          2
        ),
        false
      );
    }

    if (name === 'collector_hot_eval') {
      const name = String(args.name || '').trim();
      const code = String(args.code || '');
      if (!name || !code) return mcpResult(req.id, '需要 name 和 code', true);
      // 持久化（SW 重启后自动重推）
      const hot = loadHotStrategies(settings.hotPath);
      hot[name] = code;
      saveHotStrategies(settings.hotPath, hot);
      const id = store.enqueue({ kind: 'hot_eval', rule: { name, code }, ts: Date.now() });
      const timeoutSec = Math.min(Math.max(Number(args.timeout_sec) || 45, 5), 300);
      const result = await store.wait(id, timeoutSec * 1000);
      if (result && result.timeout) {
        return mcpResult(req.id, '超时：扩展未在时限内返回（扩展是否在线？）', true);
      }
      return mcpResult(req.id, JSON.stringify({ requestId: id, task_id: id, name, ...result }, null, 2), false);
    }

    return mcpResult(req.id, `未知工具: ${name}`, true);
  } catch (e) {
    return mcpResult(req.id, '采集桥错误: ' + String((e && e.message) || e), true);
  }
}

// ---------------- HTTP relay（供扩展轮询） ----------------
function startHttp(settings, store) {
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const send = (code, obj) => {
      res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(obj));
    };
    // 只接受回环 Host：防止 DNS rebinding 把恶意域名解到 127.0.0.1 后绕过同源策略
    const host = String(req.headers.host || '');
    if (!/^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(host)) {
      return send(403, { error: '只允许通过 127.0.0.1 / localhost 访问' });
    }

    // 免 token 端点：health 只回显版本与注册信息，供扩展自动探测（不泄露敏感数据）
    const isPublic = u.pathname === '/api/health';
    if (!isPublic && u.searchParams.get('token') !== settings.token) return send(401, { error: 'bad token' });

    if (u.pathname === '/api/health') {
      const ext = u.searchParams.get('ext') || '';
      const inst = u.searchParams.get('inst') || '';
      const h = (ext || inst) ? store.heartbeatGet(ext, inst) : null;
      return send(200, {
        ok: true,
        bridge: 'pagepilot-bridge',
        bridgeVersion: settings.bridgeVersion,
        register: {
          // 扩展探测后携带自身 ext 标识即完成注册；如需强 token 可在此下发 code
          mode: 'auto',
          hint: 'PagePilot: 扩展探测到本桥即自动注册',
        },
        ext,
        inst,
        extOnline: h ? Date.now() - h.ts < 10000 : false,
        extVersion: h ? h.version : null,
        extLastSeen: h ? h.ts : null,
        ts: Date.now(),
      });
    }
    if (u.pathname === '/api/hot') {
      // 供扩展启动时一次性同步持久化热策略（仅拉取代码字符串，不投递 hot_eval 任务、不触发 debugger attach）
      const hotMap = loadHotStrategies(settings.hotPath);
      return send(200, { ok: true, hot: hotMap, ts: Date.now() });
    }
    if (u.pathname === '/api/poll') {
      // 心跳：扩展每次轮询即上报存活 + 版本；inst 为实例持久 ID（可选，用于多实例隔离）
      const ext = u.searchParams.get('ext') || '';
      const v = u.searchParams.get('v') || '';
      const hot = u.searchParams.get('hot') || '';
      const inst = u.searchParams.get('inst') || '';
      if (ext) store.heartbeatSet(ext, v, inst);
      // 热策略不再由桥自动重推：扩展 SW 重启后会从 chrome.storage.local 恢复持久化策略，
      // 仅在任务真正命中该策略时才 debugger attach 注入一次（按需），避免周期弹"正在调试此浏览器"。
      // 如确需重推，可手动调用 collector_hot_eval 投递 hot_eval 任务。
      const task = store.poll(inst, ext);
      return send(200, task ? { task, bridgeVersion: settings.bridgeVersion } : { task: null, bridgeVersion: settings.bridgeVersion });
    }
    if (u.pathname === '/api/llm' && req.method === 'POST') {
      // LLM 转发：Key 只在 Node 侧（环境变量），浏览器与规则文件都不持有它。
      // 支持的 mode：
      //   rule  —— 自然语言 + 页面结构摘要 → 采集规则（结构化校验后才返回）
      //   raw   —— 透传 messages（调试/自定义场景）
      collectBody(req, res, 256 * 1024, async (body) => {
        let payload = {};
        try { payload = JSON.parse(body || '{}'); } catch (e) { return send(400, { error: '请求体不是合法 JSON' }); }
        const llm = require('./llm.js');
        const client = llm.createLlm(settings);
        const mode = String(payload.mode || 'rule');
        try {
          if (mode === 'rule') {
            const ctx = payload.context || {};
            const out = await client.complete({
              messages: llm.buildRuleMessages(ctx),
              json: true,
              temperature: 0.1,
            });
            const check = llm.validateRuleShape(out.json);
            if (!check.ok) {
              return send(422, { ok: false, error: '模型输出未通过结构校验', details: check.errors, raw: out.json });
            }
            return send(200, { ok: true, rule: out.json, warnings: check.warnings || [], model: out.model, usage: out.usage });
          }
          if (mode === 'raw') {
            if (!Array.isArray(payload.messages) || !payload.messages.length) {
              return send(400, { error: 'raw 模式需要非空 messages 数组' });
            }
            const out = await client.complete({
              messages: payload.messages,
              json: !!payload.json,
              temperature: payload.temperature,
            });
            return send(200, { ok: true, json: out.json, text: out.text, model: out.model, usage: out.usage });
          }
          return send(400, { error: '未知 mode: ' + mode + '（可选 rule|raw）' });
        } catch (e) {
          const code = (e && e.code) || 'LLM_ERROR';
          // 只回错误码与说明，不回传 Authorization / Key
          return send(code === 'NO_KEY' ? 503 : 502, { ok: false, code, error: String((e && e.message) || e) });
        }
      });
      return;
    }
    if (u.pathname === '/api/collect' && req.method === 'POST') {
      // 通用同步采集端点（供外部脚本/自动化工具一行调用）：rule_id 或 url+strategy+params → 阻塞等待结果
      collectBody(req, res, 2 * 1024 * 1024, async (body) => {
        try {
          const p = JSON.parse(body);
          // 热策略注入：strategy='hot_eval' 时投递 hot_eval 任务（扩展背景侧注册 chrome.tabs 等能力，如 close_tabs 关闭标签页）
          if (p.strategy === 'hot_eval') {
            const hname = String(p.name || '').trim();
            const hcode = String(p.code || '');
            if (!hname || !hcode) return send(400, { error: 'hot_eval 需要 name 和 code' });
            if (hcode.length > 200 * 1024) {
              return send(400, { error: '热策略代码过长（' + hcode.length + ' 字节，上限 200KB）' });
            }
            // 先做语法预检再落盘：否则一段语法错误的代码会被永久写入 hot.json，
            // 之后每次 SW 启动都会加载它、每次命中策略都注入失败，只能手工改文件才能清除。
            // 语法预检要同时容忍两种写法：表达式（async (ctx)=>{}）与语句（赋值语句，常带结尾分号）。
            // 只包 `return (...)` 会把带分号的合法代码误判为语法错误。
            const syntaxOk = (function () {
              try { new Function('return (' + hcode + ')'); return true; } catch (e1) {}
              // 再用 vm 做脚本级解析：与浏览器注入时的解析规则一致。
              // 不能用 new Function(hcode)——它允许顶层 return，会放过非法代码。
              try { new vm.Script(hcode); return true; } catch (e2) { return String((e2 && e2.message) || e2); }
            })();
            if (syntaxOk !== true) {
              return send(400, { error: '热策略代码语法错误: ' + syntaxOk + '（未写入磁盘）' });
            }
            const hot = loadHotStrategies(settings.hotPath);
            hot[hname] = hcode;
            saveHotStrategies(settings.hotPath, hot);
            const hid = store.enqueue({ kind: 'hot_eval', rule: { name: hname, code: hcode }, ts: Date.now() });
            const htimeoutMs = Math.min(Math.max(Number(p.timeout_sec) || 45, 5), 300) * 1000;
            const hr = await store.wait(hid, htimeoutMs);
            if (hr && hr.timeout) return send(504, { error: 'hot_eval timeout (扩展是否在线？)' });
            return send(200, { requestId: hid, ...hr });
          }
          const rules = loadRules(settings.rulesPath);
          let rule = null;
          if (p.rule_id) {
            rule = rules[p.rule_id];
            if (!rule) return send(404, { error: '规则不存在: ' + p.rule_id });
          } else if (p.url || p.strategy) {
            rule = {
              id: '_inline',
              name: 'inline',
              url: p.url || '',
              url_prefix: p.url || '',
              strategy: p.strategy || 'snapshot',
              params: p.params || {},
              world: p.world || '',
            };
          } else {
            return send(400, { error: '需要 rule_id 或 url+strategy' });
          }
          try {
            rule = resolveRule(rule, settings);
          } catch (e) {
            return send(400, { error: e.message });
          }
          const id = store.enqueue({ rule, rule_id: p.rule_id || '_inline', ts: Date.now(), ...(p.target_inst ? { targetInst: String(p.target_inst) } : {}) });
          const timeoutMs = Math.min(Math.max(Number(p.timeout_sec) || 60, 5), 300) * 1000;
          const r = await store.wait(id, timeoutMs);
          if (r && r.timeout) return send(504, { error: 'collect timeout (扩展是否在线？)' });
          {
            const warns = validateRule(rule);
            const payload = Object.assign({ requestId: id }, r);
            if (warns.length) payload.warnings = warns;
            return send(200, payload);
          }
        } catch (e) {
          send(400, { error: 'bad json' });
        }
      });
      return;
    }

    if (u.pathname === '/api/rpc' && req.method === 'POST') {
      // PagePilot /rpc —— 任何语言统一 JSON-RPC 入口：
      //   POST /api/rpc?token=...   body: {"id":1,"method":"collector_status","params":{}}
      // 复用 handleToolCall（同 MCP 工具集），响应 {"jsonrpc":"2.0","id":..,"result":..|"error":..}
      collectBody(req, res, 2 * 1024 * 1024, async (body) => {
        try {
          const p = JSON.parse(body);
          let method = String(p.method || '');
          let rawArgs = p.params && typeof p.params === 'object' ? p.params : {};
          // 兼容两种调用风格：
          //   ① 简化式 {"method":"collector_collect","params":{...}}（SDK 用这个）
          //   ② 标准 MCP {"method":"tools/call","params":{"name":"...","arguments":{...}}}
          // 不兼容 ② 时，标准 MCP 客户端会收到"未知工具: collector_tools/call"，极难自查。
          if (method === 'tools/call') {
            const inner = rawArgs && rawArgs.name ? String(rawArgs.name) : '';
            if (!inner) return send(400, { error: 'tools/call 需要 params.name' });
            method = inner;
            rawArgs = rawArgs.arguments && typeof rawArgs.arguments === 'object' ? rawArgs.arguments : {};
          }
          if (!method) return send(400, { error: 'missing method' });
          // method 即工具名，允许省略 collector_ 前缀（与纯插件通道一致）
          const name = method.indexOf('collector_') === 0 ? method : 'collector_' + method;
          const fakeReq = {
            id: p.id != null ? p.id : 1,
            jsonrpc: '2.0',
            method: 'tools/call',
            params: { name, arguments: rawArgs },
          };
          const resp = await handleToolCall(fakeReq, store, settings);
          // handleToolCall 返回 {jsonrpc,id,result:{content:[{type:'text',text}]}} 或 {error}
          if (!resp) return send(500, { error: 'unknown method: ' + method });
          if (resp.error) return send(200, { jsonrpc: '2.0', id: p.id != null ? p.id : 1, error: resp.error });
          const text = (resp.result && resp.result.content || [])
            .filter((c) => c.type === 'text').map((c) => c.text).join('\n');
          let parsed = null;
          try { parsed = JSON.parse(text); } catch (e) { parsed = text; }
          return send(200, { jsonrpc: '2.0', id: p.id != null ? p.id : 1, result: parsed });
        } catch (e) {
          return send(400, { error: 'bad rpc: ' + String((e && e.message) || e) });
        }
      });
      return;
    }

    if (u.pathname === '/api/status' && req.method === 'POST') {
      collectBody(req, res, 256 * 1024, (body) => {
        try {
          const s = JSON.parse(body);
          store.status({ ext: s.ext || '', level: s.level || 'info', msg: String(s.msg || '') });
          send(200, { ok: true });
        } catch (e) {
          send(400, { error: 'bad json' });
        }
      });
      return;
    }
    if (u.pathname === '/api/api_call' && req.method === 'POST') {
      collectBody(req, res, 2 * 1024 * 1024, async (body) => {
        try {
          const p = JSON.parse(body);
          const id = store.enqueue({
            kind: 'collect',
            rule: {
              strategy: 'api_call',
              params: { api: p.api, appId: p.appId, v: p.v, body: String(p.body || '{}'), maxText: p.maxText },
              world: 'MAIN',
              url_prefix: p.url || '',
            },
            ts: Date.now(),
          });
          const r = await store.wait(id, 50000);
          if (r && r.timeout) return send(504, { error: 'api_call timeout' });
          if (r && r.ok && r.data) return send(200, { status: r.data.status, body: r.data.body, error: r.data.error });
          return send(502, { error: (r && r.error) || 'api_call failed' });
        } catch (e) {
          send(400, { error: 'bad json' });
        }
      });
      return;
    }
    if (u.pathname === '/api/sign' && req.method === 'POST') {
      collectBody(req, res, 256 * 1024, async (body) => {
        try {
          const p = JSON.parse(body);
          const id = store.enqueue({
            kind: 'collect',
            rule: {
              strategy: 'call_signer',
              params: { api: p.api, appId: p.appId, v: p.v, body: String(p.body || '{}') },
              world: 'MAIN',
            },
            ts: Date.now(),
          });
          const r = await store.wait(id, 50000);
          if (r && r.timeout) return send(504, { error: 'sign timeout' });
          if (r && r.ok && r.data) return send(200, { sign: r.data.sign, token: r.data.token, stk: r.data.stk, error: r.data.error });
          return send(502, { error: (r && r.error) || 'sign failed' });
        } catch (e) {
          send(400, { error: 'bad json' });
        }
      });
      return;
    }
    if (u.pathname === '/api/result' && req.method === 'POST') {
      // 单条上限 32MB；更大结果由扩展分片上报（见下方 chunk 分支），避免"结果过大直接失败"
      readBody(req, res, 32 * 1024 * 1024, (body) => {
        try {
          const r = JSON.parse(body);
          // ---- 分片上报：{ id, chunk: { seq, total, data } } ----
          if (r && r.chunk && r.chunk.total) {
            const key = String(r.id || '');
            const total = Math.min(Number(r.chunk.total) || 0, 200);
            const seq = Number(r.chunk.seq) || 0;
            if (!key || total <= 0 || seq <= 0 || seq > total) {
              return send(400, { error: 'chunk 参数非法' });
            }
            let buf = chunkBuf.get(key);
            if (!buf || buf.total !== total) {
              buf = { total, parts: new Array(total + 1).fill(''), got: 0, bytes: 0, ts: Date.now() };
              chunkBuf.set(key, buf);
            }
            const data = String(r.chunk.data == null ? '' : r.chunk.data);
            if (!buf.parts[seq]) {
              buf.parts[seq] = data;
              buf.got++;
            }
            buf.bytes += data.length;
            buf.ts = Date.now();
            if (buf.bytes > CHUNK_TOTAL_MAX) {
              chunkBuf.delete(key);
              return send(413, { error: '分片总量超过上限 ' + Math.round(CHUNK_TOTAL_MAX / 1048576) + 'MB' });
            }
            if (buf.got < buf.total) {
              return send(200, { ok: true, received: buf.got, total: buf.total });
            }
            // 收齐：拼装后按普通结果处理
            chunkBuf.delete(key);
            const full = buf.parts.slice(1).join('');
            let parsed;
            try {
              parsed = JSON.parse(full);
            } catch (e) {
              return send(400, { error: '分片拼装后不是合法 JSON: ' + e.message });
            }
            const okChunk = store.result(parsed.id, parsed);
            if (okChunk && settings.resultOut && full.length <= 8 * 1024 * 1024) {
              try { fs.writeFileSync(settings.resultOut, full); } catch (e2) {}
            }
            return send(200, { ok: okChunk, assembled: true, bytes: full.length });
          }
          const okRes = store.result(r.id, r);
          // 落盘只保留 8MB 以内的结果：这是"看一眼最近一次结果"的便利文件，不是数据仓库
          if (okRes && settings.resultOut && body.length <= 8 * 1024 * 1024) {
            try {
              fs.writeFileSync(settings.resultOut, body);
            } catch {}
          }
          send(200, { ok: okRes, saved: body.length <= 8 * 1024 * 1024 });
        } catch (e) {
          send(400, { error: 'bad json' });
        }
      });
      return;
    }
    // 阅读器：按路径读取本地文本文件（受 token 保护；供扩展阅读页 reader.html 使用）
    if (u.pathname === '/api/readfile' && req.method === 'POST') {
      collectBody(req, res, 64 * 1024, (body) => {
        try {
          const p = JSON.parse(body);
          const raw = String(p.path || '').trim();
          // 兼容 file:///C:/... 前缀
          const pathStr = raw.replace(/^file:\/\/\//i, '');
          if (!pathStr) return send(400, { error: '需要 path' });
          const maxBytes = Math.min(Math.max(Number(p.maxBytes) || 2 * 1024 * 1024, 1024), 20 * 1024 * 1024);
          const st = fs.statSync(pathStr);
          if (!st.isFile()) return send(400, { error: '不是文件: ' + pathStr });
          if (st.size > maxBytes) return send(413, { error: `文件过大(${st.size} 字节)，上限 ${maxBytes} 字节；可用 maxBytes 参数调高（最高 20MB）` });
          const buf = fs.readFileSync(pathStr);
          // 编码探测：GBK/UTF-16 等非 UTF-8 文本正确还原；二进制直接拒绝
          const decoded = decodeText(buf);
          if (decoded.binary) {
            return send(415, { error: '二进制文件不支持预览: ' + pathStr + '（编码判定: ' + decoded.encoding + '）' });
          }
          const content = decoded.text;
          const name = path.basename(pathStr);
          const ext = path.extname(name).replace(/^\./, '').toLowerCase();
          return send(200, { ok: true, name, ext, path: pathStr, size: st.size, content, encoding: decoded.encoding });
        } catch (e) {
          send(400, { error: '读取失败: ' + String((e && e.message) || e) });
        }
      });
      return;
    }
    // 优雅关闭：受 token 保护（调用方需持有效 token），扩展"关闭桥"按钮使用
    if (u.pathname === '/api/shutdown' && req.method === 'POST') {
      try {
        send(200, { ok: true, msg: 'shutting down' });
      } catch (e) {}
      // 延迟退出，确保响应先送达
      setTimeout(() => process.exit(0), 50);
      return;
    }
    send(404, { error: 'not found' });
  });
  // 端口绑定：被占用时自动 +1 重试，成功后写 active-port.json 供扩展发现。
  // 上限必须与扩展探测表一致（47891..47899）；否则桥可能监听在扩展永远扫不到的端口，
  // 表现为"桥在跑但扩展显示离线"，且双方都没有报错。
  const PORT_MIN = 47891;
  const PORT_MAX = 47899;
  const portFile = path.join(settings.configDir || path.join(__dirname, '..', 'config'), 'active-port.json');
  const listenOn = (port) => {
    const onError = (err) => {
      if (err && err.code === 'EADDRINUSE' && port < PORT_MAX) {
        try { server.close(() => {}); } catch {}
        listenOn(port + 1);
      } else if (err && err.code === 'EADDRINUSE') {
        process.stderr.write('[pagepilot-bridge] 端口 ' + PORT_MIN + '-' + PORT_MAX + ' 均被占用，HTTP 中继未启动（MCP stdio 仍可用）；扩展只探测该区间，请先关闭多余的桥实例\n');
      } else {
        process.stderr.write('[pagepilot-bridge] http listen failed on 127.0.0.1:' + port + ' (' + (err && err.code) + ')\n');
      }
    };
    server.once('error', onError);
    server.listen(port, '127.0.0.1', () => {
      server.removeListener('error', onError);
      settings.port = port;
      try {
        fs.writeFileSync(portFile, JSON.stringify({ bridge: 'pagepilot-bridge', port, pid: process.pid, ts: Date.now() }, null, 2));
      } catch (e) {}
      process.stderr.write('[pagepilot-bridge] http listening on 127.0.0.1:' + port + '\n');
    });
  };
  // 自定义端口（不落在 47891-47899）时不自动顺延：这类端口扩展不会自动探测，
  // 需在设置页把桥地址填成 http://127.0.0.1:<port>，因此只尝试一次并给出明确错误。
  const startPort = Number(settings.port) || PORT_MIN;
  if (startPort < PORT_MIN || startPort > PORT_MAX) {
    listenOn(startPort);
    setTimeout(() => {
      if (server.listening) return;
      process.stderr.write(
        '[pagepilot-bridge] 自定义端口 ' + startPort + ' 监听失败；扩展不会自动探测该端口，请在设置页把桥地址写成 http://127.0.0.1:' + startPort + '\n'
      );
    }, 800);
  } else {
    listenOn(startPort);
  }
  return server;
}

function main() {
  const argv = process.argv.slice(2);
  const argOf = (name) => {
    const i = argv.indexOf('--' + name);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const configPath = argOf('config') || path.join(__dirname, '..', 'config', 'settings.json');
  const settings = JSON.parse(fs.readFileSync(configPath, 'utf8'));

  // ===== 路径一律相对化 =====
  // 项目内所有路径都写成相对项目根的相对路径（config/settings.json），
  // 这里统一以「项目根 = bridge/ 的上一级」为基准解析，
  // 因此无论从哪个工作目录启动桥（双击 bat / 任务计划 / MCP 客户端 / 任意 cwd），都指向同一份文件。
  const PROJECT_ROOT = path.resolve(__dirname, '..');
  const resolveFromRoot = (p) => {
    if (typeof p !== 'string' || !p) return p;
    return path.isAbsolute(p) ? p : path.resolve(PROJECT_ROOT, p); // 兼容旧配置里的绝对路径
  };
  for (const k of ['rulesPath', 'scriptsDir', 'hotPath', 'resultOut']) {
    if (settings[k]) settings[k] = resolveFromRoot(settings[k]);
  }
  settings.configDir = path.resolve(path.dirname(configPath));
  settings.projectRoot = PROJECT_ROOT;
  const store = createStore();
  startHttp(settings, store);

  // --no-mcp：仅 HTTP（适合后台服务/任务计划/无 stdin 环境），不监听 stdin MCP
  if (argv.indexOf('--no-mcp') >= 0) {
    process.stderr.write(`[pagepilot-bridge] http=127.0.0.1:${settings.port} mcp=off (--no-mcp)\n`);
    return;
  }
  const readline = require('readline');
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', async (line) => {
    line = line.trim();
    if (!line) return;
    let req;
    try {
      req = JSON.parse(line);
    } catch {
      return;
    }
    const resp = await handleMcpRequest(req, store, settings);
    if (resp) process.stdout.write(JSON.stringify(resp) + '\n');
  });
  rl.on('close', () => process.exit(0));
  process.stderr.write(`[pagepilot-bridge] http=127.0.0.1:${settings.port} mcp=stdio\n`);
}

module.exports = { createStore, handleMcpRequest, handleToolCall, loadRules, validateRule, startHttp, main };
if (require.main === module) main();
