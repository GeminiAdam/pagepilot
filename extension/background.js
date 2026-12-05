// PagePilot 扩展 - 后台服务
// 流程：轮询本地桥接服务(/api/poll)领取任务 -> 定位/打开目标页 -> 按策略注入采集 -> 回传结果(/api/result)
// 注：采用"内置策略 + 参数"模式（不使用 eval/new Function，规避页面 CSP 限制）
//
// 纯插件模式（v0.4.0）：以下三条通道任一即可驱动同一套策略内核，策略实现零改动
//   D bridge —— 桥轮询（默认，兼容既有脚本）
//   A ws     —— 扩展出连调用方 WebSocket
//   B native —— Chrome 拉起原生宿主，agent 连宿主
// SW 为 classic worker，用 importScripts 加载；顺序：内核 → 通道 → 调度
try {
  importScripts('sw/rpc-core.js', 'sw/transport-ws.js', 'sw/transport-native.js', 'sw/transport-hub.js');
} catch (e) {
  console.error('[pagepilot] 传输层加载失败（降级为纯桥模式）:', e);
}

// 默认本地对等密钥：用于区分"带 token 的调用"与"误调用"，**不是机密**。
// 它随源码公开（桥的启动脚本也用同一值），因此不承担身份认证职责；
// 真正的隔离来自：桥只绑 127.0.0.1 + Host 头校验。
// 需要更强隔离时：改 config/settings.json 的 token，并在扩展设置页手动填入同一值。
const DEFAULT_LOCAL_TOKEN = 'pp-bd13a47d861029cca9a9f3c2';

const CONFIG = {
  bridgeUrl: 'http://127.0.0.1:47891',
  bridgeName: 'pagepilot-bridge',
  token: DEFAULT_LOCAL_TOKEN,
  extName: 'pagepilot',
  extDisplayName: 'PagePilot',
  pollMs: 1500,
  // 版本握手：与桥 settings.bridgeVersion 必须一致，不一致时报错停用
  bridgeVersion: '1.0.0',
  extVersion: (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.getManifest) ? chrome.runtime.getManifest().version : '0.0.0',
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ============ PagePilot: 动态桥配置（探测 + 手动覆盖 + 自动注册码） ============
const DEFAULT_BRIDGE_PORTS = [47891, 47892, 47893, 47894, 47895, 47896, 47897, 47898, 47899, 47890];

// 暂停领取任务标志（多浏览器切换用）：暂停后本实例不再 poll 领取任务，
// 任务自然由另一浏览器实例（如 Edge）接管；桥进程保持运行。
const PAUSE_KEY = 'pagepilotPaused';
let paused = false;
const BRIDGE_STORE_KEY = 'pagepilotBridge'; // { url, token, manual: bool, ts }
let bridgeCache = null; // { url, token, manual }

// 桥配置持久化：必须用 chrome.storage.local。
// MV3 的 Service Worker 里没有 localStorage（访问会抛错），原来的实现把异常吞掉了，
// 表现为"手工填的桥地址在 SW 休眠重启后消失"——尤其是桥不在 47891-47899 时，
// 自动探测找不到，用户就会遇到"桥明明在跑却连不上"。
let bridgeLoaded = false;

function bridgeStore() {
  return bridgeCache;
}

function loadBridgeStore() {
  if (bridgeLoaded) return Promise.resolve(bridgeCache);
  return new Promise((resolve) => {
    try {
      chrome.storage.local.get(BRIDGE_STORE_KEY, (r) => {
        if (!chrome.runtime.lastError) bridgeCache = (r && r[BRIDGE_STORE_KEY]) || null;
        bridgeLoaded = true;
        resolve(bridgeCache);
      });
    } catch (e) {
      bridgeLoaded = true;
      resolve(bridgeCache);
    }
  });
}

function bridgeSave(s) {
  bridgeCache = s;
  try {
    chrome.storage.local.set({ [BRIDGE_STORE_KEY]: s });
  } catch (e) {}
}

// ============ 实例标识（多浏览器隔离）============
// 桥的心跳与任务投递按实例区分，避免两个浏览器在同一桥上互相抢任务。
// 存 chrome.storage.local 而非 localStorage：MV3 SW 中 localStorage 并不存在（实测 hasLocalStorage=false）。
const INST_KEY = 'pagepilotInstId';
let instId = '';

async function ensureInstId() {
  const gen = () => (crypto && crypto.randomUUID)
    ? crypto.randomUUID()
    : 'inst-' + Date.now() + '-' + Math.random().toString(16).slice(2, 10);

  // 实例 ID 必须跨 SW 重启保持稳定，否则定向投递会失准（实测同一实例在不同时刻
  // 报了 ab237934 / b3957948 两个 ID）。
  // 关键点：set 必须 await —— 之前是 fire-and-forget，SW 在写盘前被回收就会丢 ID。
  try {
    const r = await Promise.race([
      chrome.storage.local.get(INST_KEY),
      new Promise((_, rej) => setTimeout(() => rej(new Error('storage-timeout')), 2500)),
    ]);
    if (r && r[INST_KEY]) { instId = String(r[INST_KEY]); return instId; }
  } catch (e) {
    // 读超时：可能是 storage 慢，不代表没有值；下面仍尝试写入并回读确认
  }

  const id = gen();
  instId = id;
  try {
    await chrome.storage.local.set({ [INST_KEY]: id });
    const back = await chrome.storage.local.get(INST_KEY);
    if (back && back[INST_KEY]) {
      instId = String(back[INST_KEY]);
      return instId;
    }
  } catch (e) {
    try { console.log('[pagepilot] instId 未持久化，本次使用内存值:', instId); } catch (e2) {}
  }
  return instId;
}

// 探测某端口桥是否存活，返回其 url；health 无需 token
async function probePort(port) {
  try {
    const r = await fetch('http://127.0.0.1:' + port + '/api/health?token=' + encodeURIComponent(CONFIG.token), { method: 'GET' });
    if (!r.ok) return null;
    let d = null;
    try { d = await r.json(); } catch (e) { return null; }
    if (!d || d.bridge !== CONFIG.bridgeName) return null;
    return 'http://127.0.0.1:' + port;
  } catch (e) { return null; }
}

// 探测候选端口，返回第一个可用桥 URL；都不可用返回 null
async function discoverBridge() {
  for (const port of DEFAULT_BRIDGE_PORTS) {
    const url = await probePort(port);
    if (url) return url;
  }
  return null;
}

// 取得当前生效桥 URL：手动配置 > 缓存 > 探测
async function getActiveBridgeUrl(forceDiscover) {
  const st = await loadBridgeStore();
  if (!forceDiscover && st && st.url) return st.url;
  const found = await discoverBridge();
  if (found) {
    bridgeSave({ url: found, token: CONFIG.token, manual: false, ts: Date.now() });
    return found;
  }
  return null;
}

// 启动/周期调用：把命中桥写回 CONFIG.bridgeUrl（现有调用点同步读取，无需改动）
async function resolveBridgeToConfig() {
  const st = await loadBridgeStore();
  const url = await getActiveBridgeUrl(!st || !st.url);
  if (url) {
    CONFIG.bridgeUrl = url;
    return url;
  }
  return CONFIG.bridgeUrl; // 保留默认 47891，等桥起来
}

// 轮询前调用：桥失联且无手动配置时重新探测
async function ensureBridge() {
  const st = await loadBridgeStore();
  if (st && st.manual) return CONFIG.bridgeUrl; // 手动配置：不自动改
  const url = await discoverBridge();
  if (url && url !== CONFIG.bridgeUrl) {
    CONFIG.bridgeUrl = url;
    bridgeSave({ url, token: CONFIG.token, manual: false, ts: Date.now() });
  } else if (!url && CONFIG.bridgeUrl) {
    // 桥失联：保留配置，等下次探测恢复（避免抖动）
  }
  return CONFIG.bridgeUrl;
}

// options 页请求当前桥信息

// ---------------- 右键「复制所选」：绕过站点复制限制 ----------------
// 原理：文本由扩展读取、由扩展上下文写剪贴板（offscreen 文档），全程不触发页面的 copy 事件，
// 所以站点用来拦截复制的脚本（改写内容、弹登录框、禁用选区）根本不会执行。
const CTX_MENU_ID = 'pp-copy-selection';

function ensureContextMenus() {
  try {
    chrome.contextMenus.removeAll(() => {
      if (chrome.runtime.lastError) return;
      // 限定可注入的页面类型：chrome:// / edge:// / 应用店页面无法执行脚本，菜单出现在那里只会失败
      const urlPatterns = ['http://*/*', 'https://*/*', 'file:///*'];
      chrome.contextMenus.create(
        { id: CTX_MENU_ID, title: '复制所选（忽略站点限制）', contexts: ['selection'], documentUrlPatterns: urlPatterns },
        () => void chrome.runtime.lastError
      );
      chrome.contextMenus.create(
        { id: 'pp-copy-page', title: '复制本页纯文本（忽略站点限制）', contexts: ['page'], documentUrlPatterns: urlPatterns },
        () => void chrome.runtime.lastError
      );
    });
  } catch (e) {}
}

let offscreenCreating = null;
// createDocument 返回只代表"文档已创建"，此时 offscreen.js 未必执行完并注册好监听器。
// 直接发消息会拿到 "Receiving end does not exist"，表现为 SW 冷启动后第一次复制必失败。
// 因此创建后做一次就绪握手（ping 重试），确认对端可响应再继续。
async function waitOffscreenReady(tries) {
  const n = tries || 30;
  for (let i = 0; i < n; i++) {
    try {
      const r = await Promise.race([
        chrome.runtime.sendMessage({ type: 'pp-offscreen-ping' }),
        new Promise((res) => setTimeout(() => res(null), 300)),
      ]);
      if (r && r.ready) return true;
    } catch (e) {
      // 对端尚未就绪，继续重试
    }
    await new Promise((res) => setTimeout(res, 50));
  }
  return false;
}

async function ensureOffscreen() {
  let has = false;
  try {
    has = await chrome.offscreen.hasDocument();
  } catch (e) {}
  if (has) {
    // 文档存在但无响应 = 假死（渲染进程崩溃等），关掉重建一次
    if (await waitOffscreenReady(3)) return true;
    try {
      await chrome.offscreen.closeDocument();
    } catch (e) {}
    has = false;
  }
  if (!has) {
    if (!offscreenCreating) {
      offscreenCreating = chrome.offscreen
        .createDocument({
          url: 'offscreen.html',
          reasons: ['CLIPBOARD'],
          justification: '把选中文本写入系统剪贴板',
        })
        .catch(() => {})
        .finally(() => {
          offscreenCreating = null;
        });
    }
    await offscreenCreating;
  }
  // 无论刚创建还是已存在，都确认一次可响应（已存在时通常 1 次就通过）
  return await waitOffscreenReady(has ? 3 : 30);
}

async function copyTextViaExtension(text) {
  if (!text) return { ok: false, error: '没有可复制的内容' };
  try {
    const ready = await ensureOffscreen();
    if (!ready) return { ok: false, error: '剪贴板服务未就绪（offscreen 文档无响应）' };
    const r = await Promise.race([
      chrome.runtime.sendMessage({ type: 'pp-offscreen-copy', text }),
      new Promise((res) => setTimeout(() => res({ ok: false, error: '剪贴板写入超时' }), 3000)),
    ]);
    if (r && r.ok) return r;
    return { ok: false, error: (r && r.error) || '剪贴板写入失败' };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
}

function badgeFlash(text, color) {
  try {
    chrome.action.setBadgeBackgroundColor({ color: color || '#2e7d32' });
    chrome.action.setBadgeText({ text: text });
    setTimeout(() => chrome.action.setBadgeText({ text: '' }), 1800);
  } catch (e) {}
}

chrome.runtime.onInstalled.addListener(ensureContextMenus);
chrome.runtime.onStartup.addListener(ensureContextMenus);

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId !== CTX_MENU_ID && info.menuItemId !== 'pp-copy-page') return;
  try {
    let text = '';
    if (tab && tab.id != null) {
      const r = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        // 优先取完整选区（扩展传回的 selectionText 可能被截断），整页模式取可见文本
        func: (wantPage) => {
          if (wantPage) return String((document.body && document.body.innerText) || '').trim();
          return String((window.getSelection && window.getSelection().toString()) || '').trim();
        },
        args: [info.menuItemId === 'pp-copy-page'],
      });
      text = (r && r[0] && r[0].result) || '';
    }
    if (!text) text = String(info.selectionText || '');
    const res = await copyTextViaExtension(text);
    // 排障用：成功时记录走的哪条通道（clipboard / execCommand），失败记录原因
    try {
      console.log(
        '[pagepilot] 复制' + (res.ok ? '成功' : '失败') +
          (res.ok ? '（' + (res.method || 'clipboard') + '，' + (res.len || text.length) + ' 字符）' : '：' + (res.error || ''))
      );
    } catch (e) {}
    badgeFlash(res.ok ? '✓' : '×', res.ok ? '#2e7d32' : '#c62828');
  } catch (e) {
    badgeFlash('×', '#c62828');
  }
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  // 诊断 + SW 唤醒探测
  if (msg && msg.type === 'pagepilot-ping') {
    sendResponse({ ok: true, t: Date.now(), swAlive: true });
    return true;
  }
  if (msg && msg.type === 'pagepilot-status') {
    // 供设置页查看当前调度参数与队列深度
    (async () => {
      try {
        let data = null;
        if (globalThis.PPRpc && globalThis.PPRpc.dispatch) {
          const r = await globalThis.PPRpc.dispatch({ id: 1, method: 'collector_status', params: {} });
          data = r && r.data;
        }
        sendResponse({ ok: true, status: data || { queue: queueStats() } });
      } catch (e) {
        sendResponse({ ok: true, status: { queue: queueStats() } });
      }
    })();
    return true;
  }
  if (msg && msg.type === 'pagepilot-bridge-get') {
    (async () => {
      const st = (await loadBridgeStore()) || {};
      const url = await getActiveBridgeUrl(false);
      sendResponse({ url: url || CONFIG.bridgeUrl, token: CONFIG.token, manual: !!st.manual, store: st, inst: instId || null });
    })();
    return true;
  }
  if (msg && msg.type === 'pagepilot-bridge-set') {
    try {
      bridgeSave({ url: msg.url, token: msg.token || CONFIG.token, manual: true, ts: Date.now() });
      CONFIG.bridgeUrl = msg.url;
      if (msg.token) CONFIG.token = msg.token;
      sendResponse({ ok: true });
    } catch (e) { sendResponse({ ok: false, err: String(e) }); }
    return true;
  }
  if (msg && msg.type === 'pagepilot-bridge-clear') {
    // 恢复自动探测：清掉手动配置（同样不能碰 localStorage，MV3 SW 里没有）
    bridgeCache = null;
    try {
      chrome.storage.local.remove(BRIDGE_STORE_KEY, () => {
        sendResponse({ ok: !chrome.runtime.lastError, err: chrome.runtime.lastError ? chrome.runtime.lastError.message : undefined });
      });
    } catch (e) { sendResponse({ ok: false, err: String(e) }); }
    return true;
  }
  // 暂停/恢复领取任务（多浏览器切换：Chrome 暂停后任务由 Edge 接管，桥不关）
  if (msg && msg.type === 'pagepilot-pause-get') {
    (async () => {
      try {
        const r = await chrome.storage.local.get(PAUSE_KEY);
        paused = !!(r && r[PAUSE_KEY]);
      } catch (e) {}
      sendResponse({ ok: true, paused });
    })();
    return true;
  }
  if (msg && msg.type === 'pagepilot-pause-set') {
    (async () => {
      paused = !!msg.paused;
      try { await chrome.storage.local.set({ [PAUSE_KEY]: paused }); } catch (e) {}
      sendResponse({ ok: true, paused });
    })();
    return true;
  }
  // reverse 工作台直连：就地构造任务并执行（不经桥入队/轮询，立即返回）
  if (msg && msg.type === 'pagepilot-exec') {
    (async () => {
      try {
        const { rule, rule_id } = msg;
        if (!rule || !rule.strategy) { sendResponse({ ok: false, error: '需要 rule.strategy' }); return; }
        // 组装与桥任务同构的 task 对象
        const task = { id: 'exec-' + Date.now(), kind: rule.strategy === 'sniff' ? 'sniff'
          : (rule.strategy === 'getcookies' ? 'getcookies' : 'collect'), rule, rule_id: rule_id || '_exec', ts: Date.now() };
        // sniff 需要监听器常驻，走 startSniff 异步返回；其余任务需自行 postResult 前捕获结果 ——
        // 这里直接调用 runTask 的同步内核会依赖 postResult(桥)。因此对 collect 类手动执行：
        if (task.kind === 'sniff') {
          // sniff 由桥任务驱动：改为直接执行嗅探内核（startSniff 本身会 postResult 到桥，这里取不到）
          // 简化：先支持 collect 类；sniff 建议用户仍走抓包页（经桥）。
          sendResponse({ ok: false, error: 'sniff 请使用桥 /rpc（collector_sniff）或在抓包页经桥执行' });
          return;
        }
        const hotFn = await ensureHotStrategy(rule.strategy);
        let out;
        if (typeof hotFn === 'function') {
          const tab = await findOrCreateTab(rule);
          await waitReady(tab.id);
          out = await hotFn({ tabId: tab.id, params: rule.params || {}, rule, sleep });
        } else {
          if (rule.strategy === 'page_drive') { sendResponse({ ok: false, error: 'page_drive 请走桥 /rpc（collector_collect）' }); return; }
          const tab = await findOrCreateTab(rule);
          await waitReady(tab.id);
          const strategy = rule.strategy || 'snapshot';
          const params = rule.params || {};
          if (strategy === 'api_call' && !params.__cookieHeader) {
            try {
              // 站点无关：默认取目标页面 URL 生效的全部 Cookie（含父域），
              // 需要限定域时由规则传 params.cookieDomain。
              const filter = params.cookieDomain ? { domain: String(params.cookieDomain) } : { url: tab.url };
              const cookies = await chrome.cookies.getAll(filter);
              if (cookies.length) params.__cookieHeader = cookies.map((c) => c.name + '=' + c.value).join('; ');
            } catch (e) {}
          }
          const results = await chrome.scripting.executeScript({
            target: { tabId: tab.id },
            func: runExtractor,
            args: [strategy, params],
            world: 'MAIN',
          });
          out = ((results || [])[0] || {}).result;
        }
        // 统一语义：runExtractor 返回 {ok, data|error}，直连对外也返回 {ok, data|error}
        if (out && typeof out === 'object' && 'ok' in out) {
          sendResponse({ ok: !!out.ok, data: out.ok ? out.data : undefined, error: out.ok ? undefined : (out.error || undefined) });
        } else {
          sendResponse({ ok: true, data: out });
        }
      } catch (e) {
        sendResponse({ ok: false, error: String((e && e.message) || e) });
      }
    })();
    return true;
  }
  // 实时查询当前抓包进度（不断开会话，只取快照）
  if (msg && msg.type === 'pagepilot-sniff-peek') {
    try {
      if (!sniff) { sendResponse({ ok: false, error: '当前没有进行中的抓包' }); return; }
      const entries = (sniff.entries || []).map(({ requestId, ...rest }) => rest);
      sendResponse({ ok: true, data: { count: entries.length, entries, diag: { allRequests: sniff.allRequests || 0, docRequests: sniff.docRequests || 0 } } });
    } catch (e) { sendResponse({ ok: false, error: String((e && e.message) || e) }); }
    return true;
  }
  // 手动抓包：开始（持续记录，不自动结束）
  if (msg && msg.type === 'pagepilot-sniff-start') {
    (async () => {
      try {
        // 直接复用 startSniff 内核，但用独立 taskId（'manual'）避免走桥 postResult
        const rule = {
          url_prefix: msg.url_prefix || '',
          url_filter: msg.url_filter || '',
          reload: !!msg.reload,
          duration_sec: 3600, // 极长兜底；由用户手动停止
        };
        await startSniff({ id: 'manual-' + Date.now(), rule });
        sendResponse({ ok: true, ts: Date.now() });
      } catch (e) {
        sendResponse({ ok: false, error: String((e && e.message) || e) });
      }
    })();
    return true;
  }
  // 手动停止抓包：立即结束并把结果直接返回（不经桥）；若正被桥任务使用则仍回传桥
  if (msg && msg.type === 'pagepilot-sniff-stop') {
    (async () => {
      try {
        if (!sniff) { sendResponse({ ok: false, error: '当前没有进行中的抓包' }); return; }
        const manual = sniff.taskId && String(sniff.taskId).indexOf('manual-') === 0;
        if (manual) {
          // 直连模式：捕获结果自己返回，不让 finishSniff 走桥 postResult
          const snap = Object.assign({}, sniff);
          // 从 debugger 拆下（复用 finishSniff 的清理，但拦截其 postResult）
          sniff = null;
          try { await chrome.debugger.detach({ tabId: snap.tabId }); } catch (e) {}
          chrome.debugger.onEvent.removeListener(onDebuggerEvent);
          const cleaned = (snap.entries || []).map(({ requestId, ...rest }) => rest);
          sendResponse({ ok: true, data: { count: cleaned.length, entries: cleaned, diag: { allRequests: snap.allRequests || 0, docRequests: snap.docRequests || 0, filtered: cleaned.length } } });
        } else {
          await finishSniff(); // 桥任务模式：结果回传桥
          sendResponse({ ok: true });
        }
      } catch (e) {
        sendResponse({ ok: false, error: String((e && e.message) || e) });
      }
    })();
    return true;
  }
  return undefined;
});


// 热策略注册表（运行时把策略代码注入本扩展后台，之后新增策略无需重载扩展）
globalThis.__ppHot = globalThis.__ppHot || {};

// 热策略持久化：SW 重启后 __ppHot 会被清空，代码存入 chrome.storage.local，
// 之后按需恢复（命中任务时才 debugger attach 一次），避免桥每 30s 自动重推导致周期弹"正在调试此浏览器"。
const HOT_STORAGE_KEY = 'ppHotStrategies';
let pendingHot = {}; // { name: code }：SW 启动时从 storage 载入，尚未注入 __ppHot

async function loadPendingHot() {
  try {
    const got = await chrome.storage.local.get(HOT_STORAGE_KEY);
    pendingHot = (got && got[HOT_STORAGE_KEY]) || {};
  } catch (e) {
    pendingHot = {};
  }
  // 迁移兜底：本地 storage 为空时，从桥一次性拉取持久化热策略代码（不执行、不 attach），
  // 之后仍按需注入。确保旧版本内存热策略在扩展重载后仍可用。
  if (Object.keys(pendingHot).length === 0) {
    try {
      const r = await fetch(CONFIG.bridgeUrl + '/api/hot?token=' + CONFIG.token);
      if (r.ok) {
        const d = await r.json();
        const map = (d && d.hot) || {};
        if (Object.keys(map).length) {
          pendingHot = Object.assign({}, map);
          await chrome.storage.local.set({ [HOT_STORAGE_KEY]: pendingHot });
        }
      }
    } catch (e) {}
  }
}

async function persistHotStrategy(name, code) {
  try {
    pendingHot[name] = code;
    await chrome.storage.local.set({ [HOT_STORAGE_KEY]: pendingHot });
  } catch (e) {}
}

// 把某个热策略代码注入当前 SW（debugger 自 attach + Runtime.evaluate，见 runHotEval 同款实现）
async function evalHotCode(code) {
  if (!HAS_DEBUGGER) throw new Error('当前为轻量版(PagePilot Core)，不支持热策略');
  const targets = await new Promise((res) => chrome.debugger.getTargets((t) => res(t || [])));
  const url = chrome.runtime.getURL('background.js');
  const t = (targets || []).find((x) => x.url === url);
  if (!t) throw new Error('未找到本扩展 SW 调试目标: ' + url);
  const attachOk = await new Promise((res) =>
    chrome.debugger.attach({ targetId: t.id }, DEBUGGER_VERSION, () => res(!chrome.runtime.lastError))
  );
  if (!attachOk) throw new Error('SW attach 失败: ' + JSON.stringify(chrome.runtime.lastError || {}));
  let ev = null;
  try {
    ev = await new Promise((res) =>
      chrome.debugger.sendCommand(
        { targetId: t.id },
        'Runtime.evaluate',
        { expression: code, returnByValue: true },
        (r) => res(r)
      )
    );
  } finally {
    // 必须无条件释放：否则 SW 被 debugger 常驻附着，后续所有热策略注入都会 attach 失败
    await new Promise((res) => chrome.debugger.detach({ targetId: t.id }, () => res()));
  }
  const exc = ev && ev.result && ev.result.exceptionDetails;
  if (exc) throw new Error('热策略执行异常: ' + JSON.stringify(exc).slice(0, 600));
}

// 按需恢复：SW 重启后 __ppHot 丢失，命中任务且策略已持久化时，注入一次并返回该策略函数
async function ensureHotStrategy(name) {
  if (typeof (globalThis.__ppHot || {})[name] === 'function') return globalThis.__ppHot[name];
  const code = pendingHot[name];
  if (typeof code !== 'string' || !code) return null;
  try {
    await evalHotCode(code);
    return (globalThis.__ppHot || {})[name] || null;
  } catch (e) {
    return null;
  }
}

// 首条消息缓存：后台未就绪时先排队，就绪后按序处理
// ---------------- 任务调度：每站点一把读写锁 ----------------
// 事实依据（findOrCreateTab）：同一 url_prefix 复用同一标签页，无前缀则落到"最近访问的页"。
// 但"落在同一标签页"并不等于必须串行——
//   · 只读任务（取 DOM/取 Cookie/页面内签名与请求）不改变页面状态，同站可并发；
//   · 写任务（翻页、点击、填值、导航、任意脚本）会改变页面，必须与同站所有任务互斥；
//   · 全局型（sniff / hot_eval / tabs_ctl）动调试器或全局标签页，与所有任务互斥。
// 因此每个站点用一把读写锁：读者共享，写者独占；跨站点互不影响。
const GLOBAL_KEY = '__global__';
// 调度参数默认值；可在「扩展设置页 → 调度与节奏」中覆盖（存 chrome.storage.local 的 ppSched）
const SCHED_DEFAULTS = { maxPerKey: 16, maxTotal: 48, defaultDelaySec: 3, allowReadParallel: true, tabCreateMax: 4 };
let sched = Object.assign({}, SCHED_DEFAULTS);

function normalizeSched(v) {
  const o = Object.assign({}, SCHED_DEFAULTS, v || {});
  o.maxPerKey = Math.min(200, Math.max(1, Number(o.maxPerKey) || SCHED_DEFAULTS.maxPerKey));
  o.maxTotal = Math.min(500, Math.max(1, Number(o.maxTotal) || SCHED_DEFAULTS.maxTotal));
  o.defaultDelaySec = Math.min(60, Math.max(0.5, Number(o.defaultDelaySec) || SCHED_DEFAULTS.defaultDelaySec));
  o.allowReadParallel = o.allowReadParallel !== false;
  o.tabCreateMax = Math.min(8, Math.max(1, Number(o.tabCreateMax) || SCHED_DEFAULTS.tabCreateMax));
  return o;
}

// 设置变更时同步生效（无需重载扩展）
function applySched(o) {
  try {
    if (o && o.tabCreateMax) tabCreateMax = o.tabCreateMax;
  } catch (e) {}
}

try {
  chrome.storage.local.get('ppSched', (r) => {
    if (!chrome.runtime.lastError) { sched = normalizeSched(r && r.ppSched); applySched(sched); }
  });
  chrome.storage.onChanged.addListener((ch, area) => {
    if (area === 'local' && ch.ppSched) { sched = normalizeSched(ch.ppSched.newValue); applySched(sched); }
  });
} catch (e) {}
globalThis.__ppSchedGet = () => Object.assign({}, sched);

// 写任务：会改变页面状态或长时间占用页面
const WRITER_STRATEGIES = new Set([
  'page_drive', 'tabs_ctl', 'input', 'dom_event', 'click_text', 'click_pagination',
  'run_script', 'probe_install', 'probe_read', 'sniff', 'hot_eval', 'list_scripts',
]);
const GLOBAL_STRATEGIES = new Set(['sniff', 'hot_eval', 'tabs_ctl']);

// 站点锁：key -> { writer: Promise, readers: Set<Promise> }
const siteLocks = new Map();
let globalWriter = Promise.resolve();
const pendingByKey = new Map();
let pendingTotal = 0;

function taskHost(task) {
  const rule = (task && task.rule) || {};
  const u = rule.url_prefix || rule.url || '';
  try {
    const h = new URL(u).host;
    if (h) return h;
  } catch (e) {}
  return '';
}

// 分类：返回 { key, writer, global }
function classifyTask(task) {
  const rule = (task && task.rule) || {};
  const kind = task.kind || '';
  const strat = rule.strategy || '';
  const isGlobal = kind === 'sniff' || kind === 'hot_eval' || GLOBAL_STRATEGIES.has(strat);
  let writer;
  if (isGlobal) writer = true;
  else if (kind === 'getcookies') writer = false; // 走 chrome.cookies，不动页面
  else if (!strat) writer = true; // 未知策略：保守当写者
  else writer = WRITER_STRATEGIES.has(strat) || sched.allowReadParallel === false; // 关闭并行时全部按写者
  const host = taskHost(task);
  if (isGlobal) return { key: GLOBAL_KEY, writer: true, global: true };
  // 无主机名（无 url_prefix 且非 inline url）：目标页不确定，保守按全局写者处理
  if (!host) return { key: GLOBAL_KEY, writer: true, global: true };
  return { key: host, writer: !!writer, global: false };
}

function queueStats() {
  const byKey = {};
  for (const [k, v] of pendingByKey) if (v > 0) byKey[k] = v;
  return {
    total: pendingTotal,
    byKey: byKey,
    maxPerKey: sched.maxPerKey,
    maxTotal: sched.maxTotal,
    defaultDelaySec: sched.defaultDelaySec,
    allowReadParallel: sched.allowReadParallel,
  };
}
globalThis.__ppQueueStats = queueStats;
let versionWarned = false;

async function postStatus(level, msg) {
  try {
    await fetch(`${CONFIG.bridgeUrl}/api/status?token=${CONFIG.token}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ext: CONFIG.extName, level, msg }),
    });
  } catch (e) {}
}

async function poll() {
  if (paused) return; // 已暂停领取任务：保持心跳之外不再 poll 领任务（切换浏览器执行端用）
  // 独占通道模式（ws/native/off）下不再向桥领任务，避免同一任务被两条通道重复领取
  if (globalThis.PPHub && !globalThis.PPHub.bridgeEnabled()) return;
  try {
    // 轮询即心跳：上报扩展版本与热策略加载数（桥不再据此自动重推，热策略由扩展按需恢复）
    const hotCount = Object.keys(globalThis.__ppHot || {}).length;
    // inst：本实例持久 ID，桥据此区分多个浏览器，任务可定向投递（解决多实例争抢）
    const instQs = instId ? `&inst=${encodeURIComponent(instId)}` : '';
    const r = await fetch(
      `${CONFIG.bridgeUrl}/api/poll?ext=${CONFIG.extName}&v=${CONFIG.extVersion}&hot=${hotCount}&token=${CONFIG.token}${instQs}`
    );
    if (!r.ok) return;
    const data = await r.json();
    // 版本握手：桥版本不匹配 → 明确报错并停止取任务（不静默失效）
    if (data.bridgeVersion && data.bridgeVersion !== CONFIG.bridgeVersion) {
      // 只提示一次，但每次都不取任务——否则会出现"首次跳过、之后照跑"的静默不一致
      if (!versionWarned) {
        versionWarned = true;
        const msg = `桥版本不匹配: 扩展=${CONFIG.bridgeVersion}, 桥=${data.bridgeVersion}（请重启桥或重载扩展）`;
        console.error('[pagepilot] ' + msg);
        postStatus('error', msg);
      }
      return;
    }
    if (data && data.task) {
      scheduleTask(data.task);
    }
  } catch (e) {
    // 桥未启动时静默重试
  }
}

// 调度：同站点排队、跨站点并行；全局型任务与其它所有任务互斥（排队快照避免死锁）
function scheduleTask(task) {
  const c = classifyTask(task);
  const key = c.key;

  // 队列过载：立即回失败，别让调用方干等到 timeout
  const keyPending = pendingByKey.get(key) || 0;
  if ((c.global && keyPending >= 1) || keyPending >= sched.maxPerKey || pendingTotal >= sched.maxTotal) {
    const msg = c.global
      ? '队列繁忙：全局独占任务已有 ' + keyPending + ' 个在排队/运行，请稍后重试'
      : '队列繁忙：站点 ' + key + ' 已排队 ' + keyPending + ' 个（上限 ' + sched.maxPerKey + '），请稍后重试或改用 collector_task 异步投递';
    postResult(task.id, { ok: false, error: msg, ts: Date.now() }).catch(() => {});
    return Promise.resolve();
  }

  pendingByKey.set(key, keyPending + 1);
  pendingTotal++;

  const run = async () => {
    try {
      await runTask(task);
    } catch (e) {
      try {
        await postResult(task.id, { ok: false, error: String((e && e.message) || e), ts: Date.now() });
      } catch (_) {}
    } finally {
      const left = (pendingByKey.get(key) || 1) - 1;
      // 归零即删除条目：长期运行会命中大量不同站点，留着 0 值的键会让两个 Map 无界增长
      if (left > 0) pendingByKey.set(key, left);
      else pendingByKey.delete(key);
      pendingTotal--;
      if (left <= 0) {
        const lk = siteLocks.get(key);
        if (lk && lk.readers.size === 0) siteLocks.delete(key);
      }
    }
  };

  // ---- 全局独占：等待当刻所有站点锁空闲（快照，避免与后入队任务互等） ----
  if (c.global) {
    const snapshot = Promise.all(Array.from(siteLocks.values()).map((l) => l.writer));
    const p = globalWriter.then(() => snapshot).then(run);
    globalWriter = p.catch(() => {});
    return p;
  }

  const lock = siteLocks.get(key) || { writer: Promise.resolve(), readers: new Set() };
  siteLocks.set(key, lock);

  if (c.writer) {
    // 写者：等前一个写者 + **入队当刻**已存在的读者。
    // 快照必须在此刻取：若延迟到执行时再取，之后入队的读者（它要等本写者）就会被算进来，
    // 形成「写者等读者、读者等写者」的循环死锁（压测 200 任务时必现）。
    const readersNow = Promise.all(Array.from(lock.readers));
    const p = lock.writer.then(() => readersNow).then(() => globalWriter).then(run);
    lock.writer = p.catch(() => {});
    return p;
  }

  // 读者：只需等当前写者与全局写者，可与同站其它读者并发
  const p = Promise.all([lock.writer, globalWriter]).then(run);
  lock.readers.add(p);
  p.finally(() => {
    lock.readers.delete(p);
    // run() 的 finally 执行时该 promise 仍挂在 readers 里，回收会因此被跳过；
    // 这里在读者真正结束后补一次回收，否则每个访问过的站点都会永久留一条锁记录
    if (lock.readers.size === 0 && (pendingByKey.get(key) || 0) === 0) siteLocks.delete(key);
  }).catch(() => {});
  return p;
}

async function runTask(task) {
  // 轻量版(core)能力守卫：无 debugger 权限时抓包/热策略直接拒绝（getcookies 与页面执行不受影响）
  if (!HAS_DEBUGGER) {
    const strat = (task.rule && task.rule.strategy) || '';
    // 除了 kind，还要看 strategy：collector_collect 走的是 kind=collect，
    // 若规则本身是 sniff/hot_eval，会绕过 kind 判断直达 startSniff，在轻量版里撞上 chrome.debugger 未定义。
    const needDebugger = task.kind === 'sniff' || task.kind === 'hot_eval' || strat === 'sniff' || strat === 'hot_eval';
    if (needDebugger) {
      await postResult(task.id, { ok: false, error: '当前为轻量版(PagePilot Core)，该功能需完整版', ts: Date.now() });
      return;
    }
  }
  if (task.kind === 'sniff') return startSniff(task);
  if (task.kind === 'getcookies') return runGetCookies(task);
  if (task.kind === 'hot_eval') return runHotEval(task);
  const rule = (task && task.rule) || {};
  // 内置标签页管理（core/full 通用）：仅需 tabs 权限，不依赖 debugger/热策略
  if (rule.strategy === 'tabs_ctl') return runTabsCtl(task);
  // CDP 真实输入（Input.dispatchMouseEvent/KeyEvent）：需 debugger 权限，仅完整版
  if (rule.strategy === 'input') {
    if (!HAS_DEBUGGER) {
      await postResult(task.id, { ok: false, error: 'input(CDP 真实输入) 需完整版(debugger 权限)；轻量版可用 dom_event 策略做 JS 合成点击', ts: Date.now() });
      return;
    }
    return runCdpInput(task);
  }
  // 热策略优先：运行时推送注册的策略直接执行（见 collector_hot_eval）
  // SW 重启后 __ppHot 被清空：先按需从 storage 恢复（命中任务才 debugger attach 一次），不依赖桥自动重推
  const hotFn = await ensureHotStrategy(rule.strategy);
  if (typeof hotFn === 'function') {
    try {
      const tab = await findOrCreateTab(rule);
      await waitReady(tab.id);
      const data = await hotFn({ tabId: tab.id, params: rule.params || {}, rule, sleep });
      await postResult(task.id, { ok: true, data, ts: Date.now() });
    } catch (e) {
      await postResult(task.id, { ok: false, error: String((e && e.message) || e), ts: Date.now() });
    }
    return;
  }
  if (rule.strategy === 'page_drive') return runPageDrive(task);
  try {
    const tab = await findOrCreateTab(rule);
    await waitReady(tab.id);
    const strategy = rule.strategy || 'snapshot';
    const params = rule.params || {};
    // api_call：显式附加 Cookie 头（默认取目标页面 URL 生效的全部 Cookie，含父域），保证请求带全登录态
    if (strategy === 'api_call' && !params.__cookieHeader) {
      try {
        const filter = params.cookieDomain ? { domain: String(params.cookieDomain) } : { url: tab.url };
        const cookies = await chrome.cookies.getAll(filter);
        if (cookies.length) params.__cookieHeader = cookies.map((c) => c.name + '=' + c.value).join('; ');
      } catch (e) {}
    }
    const results = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: runExtractor,
      args: [strategy, params],
      // run_script 必须进 MAIN world（访问页面 SDK/对象；无显式 world 时默认 MAIN）
      // world 取值大小写不敏感：写成 main / isolated 也能生效。
      // 旧实现严格比较大写，world:"main" 会静默落到 ISOLATED，脚本却拿不到页面全局对象。
      world: (function () {
        const w = String(rule.world || '').toUpperCase();
        if (w === 'ISOLATED') return 'ISOLATED';
        if (w === 'MAIN' || strategy === 'run_script' || strategy === 'api_call' || strategy === 'call_signer') return 'MAIN';
        return 'ISOLATED';
      })(),
    });
    const out = results && results[0] && results[0].result;
    const tab2 = await chrome.tabs.get(tab.id).catch(() => null);
    await postResult(task.id, {
      ok: !!(out && out.ok),
      data: out && out.ok ? out.data : undefined,
      error: out && !out.ok ? out.error : undefined,
      url: tab2 ? tab2.url : null,
      title: tab2 ? tab2.title : null,
      ts: Date.now(),
    });
  } catch (e) {
    await postResult(task.id, { ok: false, error: String((e && e.message) || e), ts: Date.now() });
  }
}

// CDP 真实输入：通过 chrome.debugger 的 Input 域注入真实鼠标/键盘事件（isTrusted=true，等价真人操作）
// 参数：{ type:'mouse'|'key'|'text', action?, x?, y?, button?, key?, code?, text?, delayMs? }
async function runCdpInput(task) {
  const rule = (task && task.rule) || {};
  const p = rule.params || {};
  try {
    const tab = await findOrCreateTab(rule);
    await waitReady(tab.id);
    const delay = (ms) => new Promise((r) => setTimeout(r, ms));
    const send = (method, params) => new Promise((resolve, reject) =>
      chrome.debugger.sendCommand({ tabId: tab.id }, method, params, (res) => {
        if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message));
        else resolve(res);
      })
    );
    // CDP Input 必须先 attach 到目标 tab
    await new Promise((res, rej) => chrome.debugger.attach({ tabId: tab.id }, DEBUGGER_VERSION, () => {
      if (chrome.runtime.lastError) rej(new Error(chrome.runtime.lastError.message)); else res();
    }));
    try {
      const type = String(p.type || 'mouse');
      const delayMs = Math.min(Math.max(Number(p.delayMs) || 0, 0), 3000);
      let done = [];
      if (type === 'mouse') {
        const action = String(p.action || 'click');
        const x = Number(p.x) || 0, y = Number(p.y) || 0;
        const button = String(p.button || 'left');
        const clickCount = Number(p.clickCount) || 1;
        if (action === 'click' || action === 'move') await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
        if (action === 'click' || action === 'down') await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button, clickCount });
        if (action === 'click' || action === 'up') await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button, clickCount });
        done = { type, action, x, y, button };
      } else if (type === 'key') {
        const key = String(p.key || 'Enter');
        const code = String(p.code || '');
        const action = String(p.action || 'press');
        if (action === 'down' || action === 'press') await send('Input.dispatchKeyEvent', { type: 'keyDown', key, code });
        if (action === 'up' || action === 'press') await send('Input.dispatchKeyEvent', { type: 'keyUp', key, code });
        done = { type, action, key };
      } else if (type === 'text') {
        const text = String(p.text || '');
        await send('Input.insertText', { text });
        done = { type, text };
      } else {
        throw new Error('未知 input type: ' + type + '（可选 mouse|key|text）');
      }
      if (delayMs > 0) await delay(delayMs);
      await new Promise((res) => chrome.debugger.detach({ tabId: tab.id }, () => res()));
      await postResult(task.id, { ok: true, data: { ...done, url: tab.url }, ts: Date.now() });
    } catch (inner) {
      await new Promise((res) => chrome.debugger.detach({ tabId: tab.id }, () => res()));
      throw inner;
    }
  } catch (e) {
    await postResult(task.id, { ok: false, error: String((e && e.message) || e), ts: Date.now() });
  }
}

// 内置标签页管理：core/full 通用（仅需 tabs 权限，不依赖 debugger 与热策略）
// 参数：{ action:'list'|'close', tabIds?:[], urlPattern?:'', keepUrl?:'', includeExtensionPages?:bool }
async function runTabsCtl(task) {
  const rule = (task && task.rule) || {};
  const p = rule.params || {};
  try {
    const tabs = await chrome.tabs.query({});
    const action = String(p.action || 'list');
    const isInternal = (u) => /^(chrome|edge|about|devtools):\/\//i.test(u || '') || /^chrome-extension:\/\//i.test(u || '');
    if (action === 'list') {
      await postResult(task.id, {
        ok: true,
        data: {
          count: tabs.length,
          tabs: tabs.map((t) => ({ id: t.id, url: (t.url || '').slice(0, 140), title: (t.title || '').slice(0, 60), active: !!t.active })),
        },
        ts: Date.now(),
      });
      return;
    }
    if (action !== 'close') throw new Error('未知 action: ' + action + '（可选 list|close）');
    let targets = [];
    if (Array.isArray(p.tabIds) && p.tabIds.length) {
      const want = p.tabIds.map((x) => Number(x));
      targets = tabs.filter((t) => want.indexOf(t.id) >= 0);
    } else if (p.urlPattern) {
      const pat = String(p.urlPattern);
      // 长度上限：灾难性回溯的正则（如 (a+)+$）跑在每个标签页 URL 上会卡死 SW
      if (pat.length > 300) throw new Error('urlPattern 过长（' + pat.length + ' 字符，上限 300）');
      let re;
      try { re = new RegExp(pat); } catch (e) { throw new Error('正则无效: ' + e.message); }
      targets = tabs.filter((t) => t.url && re.test(t.url));
    } else if (p.keepUrl) {
      targets = tabs.filter((t) => !(t.url && t.url.indexOf(String(p.keepUrl)) >= 0));
    } else {
      throw new Error('close 需要 tabIds / urlPattern / keepUrl 之一');
    }
    const toClose = targets.filter((t) => (p.includeExtensionPages ? true : !isInternal(t.url)));
    // dryRun：破坏性操作先给清单，让调用方确认后再真正执行
    if (p.dryRun) {
      await postResult(task.id, {
        ok: true,
        data: {
          dryRun: true,
          total: tabs.length,
          matched: targets.length,
          wouldClose: toClose.map((t) => ({ id: t.id, url: (t.url || '').slice(0, 120), title: (t.title || '').slice(0, 60) })),
        },
        ts: Date.now(),
      });
      return;
    }
    const closed = [];
    let okCount = 0;
    for (const t of toClose) {
      try {
        await chrome.tabs.remove(t.id);
        closed.push({ id: t.id, url: (t.url || '').slice(0, 100) });
        okCount++;
      } catch (e) {
        closed.push({ id: t.id, error: String((e && e.message) || e) });
      }
    }
    await postResult(task.id, {
      ok: true,
      data: { total: tabs.length, matched: targets.length, closedCount: okCount, failed: closed.length - okCount, closed },
      ts: Date.now(),
    });
  } catch (e) {
    await postResult(task.id, { ok: false, error: String((e && e.message) || e), ts: Date.now() });
  }
}

// 注入到页面执行（会被序列化，只能使用函数体内部逻辑 + args）
async function runExtractor(strategy, params) {
  try {
    let data;
    if (strategy === 'snapshot') {
      data = {
        title: document.title,
        url: location.href,
        text: (document.body && document.body.innerText || '').slice(0, (params && params.maxText) || 2000),
      };
    } else if (strategy === 'rows') {
      // rows 用 params.selector；page_drive 才用 params.extract.rowSelector。
      // 两者名字接近，写错会静默回退到 tr 抓整表（连表头一起），因此这里兼容别名。
      const sel = params.selector || params.rowSelector || 'tr';
      const cap = Number(params.max) > 0 ? Number(params.max) : 50;
      const all = Array.from(document.querySelectorAll(sel));
      const rows = all.slice(0, cap);
      data = {
        selector: sel,
        rowCount: rows.length,
        total: all.length,
        truncated: all.length > rows.length, // 曾经静默截断到 50，调用方无从判断
        rows: rows.map((r) => (r.innerText || '').replace(/\s+/g, ' ').trim()).filter(Boolean),
      };
    } else if (strategy === 'json_field') {
      // 读取页面全局 JSON 字段（如 __INITIAL_STATE__、window 上的对象路径）
      const path = (params.path || '').split('.');
      let v = window;
      for (const k of path) {
        if (v == null) break;
        v = v[k];
      }
      data = { path: params.path, value: v == null ? null : JSON.stringify(v).slice(0, (params && params.maxText) || 5000) };
    } else if (strategy === 'probe_install') {
      // 注入通用请求探针（须在 MAIN world 执行；页面不刷新则探针常驻）
      // 站点无关：需要观察的请求头名由 params.headerNames 提供（默认 ['x-sign']），
      //           可选 params.urlFilter 只记录 URL 含该子串的请求。
      const headerNames = (Array.isArray(params.headerNames) ? params.headerNames : [params.headerNames || 'x-sign'])
        .map((x) => String(x).toLowerCase())
        .filter(Boolean);
      const urlFilter = params.urlFilter ? String(params.urlFilter) : '';
      if (!window.__ppProbeInstalled) {
        window.__ppProbeLog = [];
        const rec = (kind, detail) => {
          const stack = new Error().stack || '';
          window.__ppProbeLog.push({ kind, ts: Date.now(), detail, stack: String(stack).slice(0, 4000) });
          if (window.__ppProbeLog.length > 300) window.__ppProbeLog.shift();
        };
        const hitName = (n) => headerNames.indexOf(String(n).toLowerCase()) >= 0;
        try {
          const oo = XMLHttpRequest.prototype.open;
          XMLHttpRequest.prototype.open = function (m, u) {
            try { this.__ppUrl = u; } catch (e) {}
            return oo.apply(this, arguments);
          };
          const os = XMLHttpRequest.prototype.setRequestHeader;
          XMLHttpRequest.prototype.setRequestHeader = function (n, v) {
            if (hitName(n)) {
              try { rec('xhr_header_set', { name: n, v: String(v).slice(0, 600), url: this.__ppUrl || '' }); } catch (e) {}
            }
            return os.apply(this, arguments);
          };
          const of = window.fetch;
          window.fetch = function (input, init) {
            try {
              const url = typeof input === 'string' ? input : (input && input.url) || '';
              let found = null;
              let foundName = null;
              if (init && init.headers) {
                if (typeof init.headers.get === 'function') {
                  for (const n of headerNames) { const v = init.headers.get(n); if (v) { found = v; foundName = n; break; } }
                } else {
                  for (const n of headerNames) {
                    const v = init.headers[n] || init.headers[n.toUpperCase()];
                    if (v) { found = v; foundName = n; break; }
                  }
                }
              }
              if (found) rec('fetch_header', { name: foundName, v: String(found).slice(0, 600), url });
              if (urlFilter && url.indexOf(urlFilter) >= 0) rec('fetch_url_match', { url: url.slice(0, 200) });
            } catch (e) {}
            return of.apply(this, arguments);
          };
          const hs = Headers.prototype.set;
          Headers.prototype.set = function (n, v) {
            if (hitName(n)) {
              try { rec('headers_set', { name: n, v: String(v).slice(0, 600) }); } catch (e) {}
            }
            return hs.apply(this, arguments);
          };
        } catch (e) {
          try { rec('probe_error', { e: String(e) }); } catch (_) {}
        }
        window.__ppProbeInstalled = true;
      }
      data = { installed: !!window.__ppProbeInstalled, logCount: (window.__ppProbeLog || []).length };
    } else if (strategy === 'probe_read') {
      const cap = Math.max(1, Math.min(Number((params && params.max) || 100), 300)); // 探针日志本身上限 300 条
      const log = (window.__ppProbeLog || []).slice(-cap);
      data = { count: log.length, log };
    } else if (strategy === 'list_scripts') {
      // 枚举页面已加载的全部脚本资源（用于定位签名 SDK 文件）
      const res = (performance.getEntriesByType && performance.getEntriesByType('resource')) || [];
      data = {
        count: res.length,
        scripts: res
          .filter((r) => /\.js(\?|$)/i.test(r.name) && !/\.css/i.test(r.name))
          .map((r) => r.name)
          .slice(-Math.max(1, Math.min(Number((params && params.max) || 200), 1000))),
      };
    } else if (strategy === 'api_call') {
      // 浏览器内执行带签名的 API 请求（保留浏览器指纹与 Cookie，规避服务端对 Node 直连的识别）
      // 站点无关：目标地址、请求头、签名器名称、是否需要令牌，全部由规则 params 提供。
      const P = params || {};
      const bodyStr = typeof P.body === 'string' ? P.body : JSON.stringify(P.body || {});
      if (!P.apiUrl) return { ok: false, error: 'api_call 缺少 params.apiUrl（目标接口地址）' };
      const signerName = P.signerGlobal || '';
      const T = window[signerName];
      // 签名结果的取值：签名器实现各异，按常见字段名兜底（sign / token / value / 字符串本身）
      const signValue = (o) => {
        if (!o) return '';
        if (typeof o === 'string') return o;
        return o.sign || o.token || o.value || '';
      };
      const signOverride = P.signOverride || '';
      if (typeof T !== 'function' && !signOverride) {
        return { ok: false, error: '页面签名器不可用: 需在 params.signerGlobal 指定页面签名器的全局名' };
      }
      try {
        let r = null;
        if (signOverride) {
          // 外部已提供签名（如离线产物），直接复用，不再调用页面签名器
          r = { sign: signOverride };
        } else {
          // 复用签名器实例（反复 new 会导致 token 轮换，被服务端风控）
          if (!window.__ppSigner) window.__ppSigner = new T({ appId: P.appId, preRequest: false, debug: false, onSign: () => {} });
          r = await window.__ppSigner.sign({ body: bodyStr, appId: P.appId, api: P.api, v: P.v });
        }
        // 可选：页面提供的令牌回调（如 jsToken），函数名与请求头名由规则指定
        const dyn = {};
        if (P.tokenGlobal && typeof window[P.tokenGlobal] === 'function') {
          try {
            const tv = await new Promise((resolve) => window[P.tokenGlobal]((t) => resolve((t && (t.jsToken || t)) || null), 3000));
            if (tv) dyn[P.tokenHeader || 'x-token'] = tv;
          } catch (e) {}
        }
        const headers = Object.assign(
          { 'content-type': 'application/json;charset=UTF-8', referer: location.href },
          P.headers || {},
          dyn
        );
        const sv = signValue(r);
        if (sv) headers[P.signHeader || 'x-sign'] = sv;
        // 目标地址校验：默认只允许同源，跨域需显式 allowCrossOrigin。
        // 规则可来自外部脚本，缺这道门等于允许把页面上下文（含 Cookie、指纹）发往任意站点。
        let target = null;
        try { target = new URL(P.apiUrl, location.href); } catch (e) {
          return { ok: false, error: 'apiUrl 无效: ' + String(P.apiUrl) };
        }
        const sameOrigin = target.origin === location.origin;
        if (!sameOrigin && !P.allowCrossOrigin) {
          return {
            ok: false,
            error: 'api_call 目标跨域(' + target.origin + ')，默认拒绝；确需跨域请显式传 params.allowCrossOrigin=true',
          };
        }
        // fetch 禁止设置 Cookie 请求头（会被浏览器丢弃），因此"跨域 + 指定 cookieDomain"无法按预期带 Cookie。
        // 过去这里是静默失效：请求发出去了，但服务端收到的 Cookie 与预期不同，极难排查。
        if (!sameOrigin && P.__cookieHeader) {
          return {
            ok: false,
            error:
              '跨域请求无法携带页面 Cookie：浏览器禁止设置 Cookie 头。请把 apiUrl 改为同源地址，或去掉 params.cookieDomain',
          };
        }
        const resp = await fetch(P.apiUrl, {
          method: P.method || 'POST',
          credentials: 'include',
          headers,
          body: bodyStr,
        });
        const text = await resp.text();
        data = { status: resp.status, body: text.slice(0, P.maxText || 30000), sign: r };
      } catch (e) {
        return { ok: false, error: String((e && e.stack) || e) };
      }
    } else if (strategy === 'call_signer') {
      // 中继签名：调用页面签名器现场生成签名（须 MAIN world）
      // 站点无关：签名器全局名、api/appId/v 均由规则 params 提供，核心不内置任何厂商常量。
      const P = params || {};
      const api = P.api || '';
      const appId = P.appId || '';
      const v = P.v || '';
      const bodyStr = typeof P.body === 'string' ? P.body : JSON.stringify(P.body || {});
      const signerName = P.signerGlobal || '';
      const T = window[signerName];
      if (typeof T !== 'function') return { ok: false, error: '页面签名器不可用: 需在 params.signerGlobal 指定页面签名器的全局名' };
      try {
        // 复用签名器实例（反复 new 会导致 token 轮换，被服务端风控）
        if (!window.__ppSigner) window.__ppSigner = new T({ appId, preRequest: false, debug: false, onSign: () => {} });
        const signer = window.__ppSigner;
        const r = await signer.sign({ body: bodyStr, appId, api, v });
        // 可选：页面提供的令牌回调（函数名由规则指定，如 params.tokenGlobal='getJsToken'）
        let token = null;
        if (P.tokenGlobal && typeof window[P.tokenGlobal] === 'function') {
          try {
            token = await new Promise((resolve) => {
              window[P.tokenGlobal]((t) => resolve((t && (t.jsToken || t)) || null), 3000);
            });
          } catch (e) {}
        }
        // 签名器内部状态（可选导出，便于离线复现调试）
        let lsTkAlgo = null;
        let lsVk = null;
        if (P.storageKeys) {
          try { lsTkAlgo = localStorage.getItem(P.storageKeys.tkAlgo); } catch (e) {}
          try { lsVk = localStorage.getItem(P.storageKeys.vk); } catch (e) {}
        }
        data = {
          sign: r,
          stk: r && r._stk,
          token,
          api,
          v,
          signerToken: signer._token || null,
          signerAlgo: signer._algo || null,
          signerFp: signer._fingerprint || null,
          lsTkAlgo: lsTkAlgo ? String(lsTkAlgo).slice(0, 2000) : null,
          lsVk: lsVk ? String(lsVk).slice(0, 1000) : null,
        };
      } catch (e) {
        return { ok: false, error: String((e && e.stack) || e) };
      }
    } else if (strategy === 'click_text') {
      // 按文本点击任意元素（如"查询"），触发一次页面请求
      const text = String((params && params.text) || '').trim();
      const tag = (params && params.tag) || 'li,a,button,span,div';
      let target = null;
      const all = Array.from(document.querySelectorAll(tag));
      for (const el of all) {
        if ((el.innerText || el.textContent || '').trim() === text) {
          target = el;
          break;
        }
      }
      if (target) target.click();
      data = { clicked: !!target, text };
    } else if (strategy === 'click_pagination') {
      // 尝试点击分页控件（第2页/下一页），触发一次新的签名请求
      const clicked = [];
      const sel = '[class*="page"],[class*="Page"],[class*="pagination"],[class*="Pagination"]';
      const cands = Array.from(document.querySelectorAll(sel)).filter((el) => el.children.length < 8);
      let target = null;
      for (const el of cands) {
        const t = (el.innerText || el.textContent || '').trim();
        if (t === '下一页' || t === '2' || /next/i.test(el.className || '') || /Next/i.test(el.className || '')) {
          target = el;
          break;
        }
      }
      if (target) {
        target.click();
        clicked.push((target.innerText || '').trim() || target.className);
      }
      data = { clicked };
    } else if (strategy === 'dom_info') {
      // 侦察页面 DOM 结构：给定候选选择器，返回匹配数量 + 首个元素 HTML 片段（供编写 page_drive 规则）
      const sels = (params && params.selectors) || [];
      const res = [];
      for (const sel of sels) {
        if (!sel) continue;
        let els;
        try { els = document.querySelectorAll(sel); } catch (e) { res.push({ sel, error: String(e.message) }); continue; }
        res.push({ sel, count: els.length, sample: els.length ? els[0].outerHTML.slice(0, 600) : null });
      }
      data = { url: location.href, selectors: res };
    } else if (strategy === 'run_script') {
      // 运行时下发：推送 JS 到页面执行（MAIN world，可访问页面 SDK/对象；受页面 CSP 限制 eval 时回报错）
      const code = String((params && params.code) || '');
      let result;
      try {
        result = (0, eval)(code);
        if (result && typeof result.then === 'function') result = await result;
      } catch (e) {
        return { ok: false, error: String((e && e.stack) || e) };
      }
      // 返回的是结构化值：能序列化就还原成对象，超长或不可序列化时退回字符串
      const limit = (params && params.maxText) || 20000;
      let out;
      let truncated = false;
      try {
        const json = JSON.stringify(result);
        if (json === undefined) { out = String(result); truncated = true; }
        else if (json.length > limit) { out = json.slice(0, limit); truncated = true; }
        else out = json;
      } catch (e) {
        out = String(result);
        truncated = true;
      }
      let value = out;
      if (!truncated) {
        try { value = JSON.parse(out); } catch (e) { value = out; }
      }
      data = { url: location.href, result: value };
    } else if (strategy === 'dom_event') {
      // 合成 DOM 事件（core/full 通用，无需 debugger）：派发 click/keydown/input 等，模拟页面交互
      // 局限：isTrusted=false，过不了 isTrusted 校验、不触发浏览器原生弹窗；大多数页面 JS 监听器可触发
      const sel = String(params.selector || '');
      const idx = Number(params.index) || 0;
      const evType = String(params.event || 'click');
      const el = sel ? (document.querySelectorAll(sel)[idx]) : (document.activeElement || document.body);
      if (!el) return { ok: false, error: '未找到元素: ' + sel };
      const init = { bubbles: true, cancelable: true };
      let ev;
      if (evType.indexOf('key') === 0) {
        ev = new KeyboardEvent(evType, { bubbles: true, cancelable: true, key: String(params.key || 'Enter'), code: String(params.code || ''), keyCode: Number(params.keyCode) || 0 });
      } else if (evType === 'input' || evType === 'change') {
        if (params.value !== undefined && ('value' in el)) el.value = String(params.value);
        ev = new Event(evType, init);
      } else if (evType.indexOf('mouse') === 0 || evType === 'click' || evType === 'dblclick') {
        ev = new MouseEvent(evType, { bubbles: true, cancelable: true, clientX: Number(params.x) || 0, clientY: Number(params.y) || 0, button: 0 });
      } else {
        ev = new Event(evType, init);
      }
      const dispatched = el.dispatchEvent(ev);
      data = {
        selector: sel, event: evType, dispatched,
        tag: el.tagName, text: String((el.innerText !== undefined ? el.innerText : el.value) || '').slice(0, 200),
      };
    } else {
      return { ok: false, error: '未知策略: ' + strategy };
    }
    return { ok: true, data };
  } catch (e) {
    return { ok: false, error: String((e && e.stack) || e) };
  }
}

// url_prefix 匹配必须看主机边界：
//   "https://a.com" 不应匹配 "https://a.com.evil.com"（否则会注入到别人的页面）。
//   允许省略协议；prefix 以 / 结尾时按字面前缀匹配。
function matchUrlPrefix(url, prefix) {
  if (!url || !prefix) return false;
  const u = String(url);
  const p = String(prefix).trim();
  if (!p) return false;
  const candidates = [u];
  const noScheme = u.replace(/^[a-z]+:\/\//i, '');
  if (noScheme !== u) candidates.push(noScheme);
  for (const c of candidates) {
    if (p.indexOf('://') >= 0 ? false : true) {
      // 省略协议的 prefix 只能与去协议后的 url 比
      if (c === u && noScheme !== u) continue;
    }
    if (c === p) return true;
    if (!c.startsWith(p)) continue;
    if (p.endsWith('/')) return true;
    const next = c.charAt(p.length);
    if (next === '' || next === '/' || next === '?' || next === '#') return true;
  }
  return false;
}

// 同站并发只读任务会同时调用本函数：query→未命中→create 之间存在 TOCTOU，
// 若不加在途去重，两个任务会各建一个标签页（重复请求、结果错乱）。
const tabCreating = new Map(); // prefix -> Promise<tab>

// 建页闸门：不同前缀的任务会各自建页，若同时放行会一次弹出十几个标签页。
// 限制并发建页数，超出的排队（用户可感知的是"标签页一张张出现"而不是瞬间爆开）。
let tabCreateMax = Number(SCHED_DEFAULTS.tabCreateMax) || 4; // 可在设置页调整（1~8）
let tabCreateActive = 0;
const tabCreateQueue = [];
function acquireTabSlot() {
  return new Promise((resolve) => {
    const run = () => {
      tabCreateActive++;
      resolve(() => {
        tabCreateActive--;
        const next = tabCreateQueue.shift();
        if (next) next();
      });
    };
    if (tabCreateActive < tabCreateMax) run();
    else tabCreateQueue.push(run);
  });
}

async function findOrCreateTab(rule) {
  const prefix = rule.url_prefix || '';
  const tabs = await chrome.tabs.query({});
  if (prefix) {
    const hit = tabs.find((t) => matchUrlPrefix(t.url, prefix));
    if (hit) return hit;
    if (tabCreating.has(prefix)) return await tabCreating.get(prefix);
    const p = (async () => {
      // 等待期间的并发者可能已经建好，建之前再确认一次
      const again = await chrome.tabs.query({});
      const hit2 = again.find((t) => matchUrlPrefix(t.url, prefix));
      if (hit2) return hit2;
      const release = await acquireTabSlot();
      try {
        return await chrome.tabs.create({ url: prefix });
      } finally {
        release();
      }
    })().finally(() => tabCreating.delete(prefix));
    tabCreating.set(prefix, p);
    return await p;
  }
  // 无 url_prefix：跳过本扩展页面与 chrome:// 内部页（不可注入），
  // 选最近访问的 http(s) 页面（lastAccessed 降序），保证 reverse 工作台自身不被当作目标
  const injectable = tabs
    .filter((t) => t.url && /^https?:/i.test(t.url))
    .sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0));
  if (injectable.length) return injectable[0];
  const active = tabs.find((t) => t.active) || tabs[0];
  return active;
}

async function waitReady(tabId) {
  for (let i = 0; i < 40; i++) {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (!tab) return;
    if (tab.status === 'complete') return;
    await sleep(500);
  }
}

async function postResult(id, result) {
  // 结果上报：单条 <=8MB 直传；更大则分片（桥负责拼装）。
  let body = '';
  try {
    body = JSON.stringify({ id, ...result });
  } catch (e) {
    body = JSON.stringify({ id, ok: false, error: '结果无法序列化：' + String((e && e.message) || e) });
  }
  // 单条 8MB 以内直传；更大则分片上报（桥会拼装），只有超过总量上限才报错
  const RESULT_SINGLE = 8 * 1024 * 1024;
  const RESULT_MAX = 180 * 1024 * 1024;
  let chunks = null;
  if (body.length > RESULT_SINGLE) {
    if (body.length > RESULT_MAX) {
      const mb = (body.length / 1048576).toFixed(1);
      body = JSON.stringify({
        id,
        ok: false,
        error: '结果过大（' + mb + 'MB，上限 ' + Math.round(RESULT_MAX / 1048576) + 'MB）：请缩小采集范围，或用 params.maxText / 规则分页减少单次返回',
        ts: Date.now(),
      });
    } else {
      const CHUNK = 6 * 1024 * 1024;
      const total = Math.ceil(body.length / CHUNK);
      chunks = [];
      for (let i = 0; i < total; i++) chunks.push({ seq: i + 1, total, data: body.slice(i * CHUNK, (i + 1) * CHUNK) });
    }
  }
  // 纯插件通道：结果先交给本地内核（供 WS/Native 调用方阻塞取回），桥不可达也不会丢
  try { if (globalThis.PPRpc) globalThis.PPRpc.onResult(id, result); } catch (e) {}
  try {
    if (chunks) {
      // 分片必须按序发：桥按 seq 拼装，乱序会造成 JSON 断裂
      for (const c of chunks) {
        const resp = await fetch(`${CONFIG.bridgeUrl}/api/result?token=${CONFIG.token}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id, chunk: c }),
        });
        if (!resp || !resp.ok) throw new Error('第 ' + c.seq + '/' + c.total + ' 片上报失败: HTTP ' + (resp ? resp.status : '网络错误'));
      }
      return;
    }
    await fetch(`${CONFIG.bridgeUrl}/api/result?token=${CONFIG.token}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: body,
    }).then((resp) => {
      if (!resp || resp.ok) return;
      try { console.warn('[pagepilot] 结果上报被拒: HTTP ' + resp.status); } catch (e) {}
    });
  } catch (e) {
    // 桥不可达时丢弃
  }
}

// 计算当前页的翻页步骤（click_page_number + pageMode:'auto' 时自动用 pn+1）
function nextStep(next, pn) {
  if (!next) return null;
  if (next.type === 'click_page_number' && next.pageMode === 'auto') {
    return { ...next, page: pn + 1 };
  }
  return next;
}

// ---------------- 页面驱动取数（后台编排分页循环 + 页面内声明式步骤，不直连 API） ----------------
// params:
//   extract: { rowSelector: string|string[], fields: [{name, selector?, attr?, regex?}] , keyField? }
//   steps: 进入列表页后【执行一次】的动作（查询/筛选等），不是每页都跑 [{type:'wait'|'scroll'|'click_selector'|'click_text'|'input'|'eval', ...}]
//   pages: { maxPages, delaySec, next: {type:'click_text', text?, tag?}|{type:'click_selector', selector?}, stopWhenNoNew? }
//   world: 'ISOLATED'(默认) | 'MAIN'
async function runPageDrive(task) {
  const rule = (task && task.rule) || {};
  const params = rule.params || {};
  // 提到 try 外：中途失败时也要把已采到的行交回，避免翻到第 10 页因一次异常全白跑
  const all = [];
  const perPage = [];
  try {
    const tab = await findOrCreateTab(rule);
    await waitReady(tab.id);
    const pagesCfg = params.pages || {};
    const maxPages = Math.max(1, Math.min(Number(pagesCfg.maxPages) || 1, 20));
    // 翻页间隔按站点特性配置：常规 1~3s 足够，风控严的站点显式调高（如 8~15）；下限 0.5s 防止误配成 0
    const delaySec = Math.max(0.5, Number(pagesCfg.delaySec) || sched.defaultDelaySec);
    const keyField = pagesCfg.keyField || (params.extract && params.extract.keyField) || null;
    // 与 runExtractor 一致：world 取值大小写不敏感，避免 world:"main" 静默落到 ISOLATED
    const world = String(rule.world || '').toUpperCase() === 'MAIN' ? 'MAIN' : 'ISOLATED';
    let stopped = null;

    let prevFirstKey = null;
    // 初始步骤只执行一次（如回到第 1 页）：先记录当前首行 key，点击后由下方过渡等待确认内容切换
    if (params.steps && params.steps.length) {
      const pre = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: pageDriveOp,
        args: ['extract', { extract: params.extract }],
        world,
      });
      const preRows = (pre && pre[0] && pre[0].result && pre[0].result.rows) || [];
      prevFirstKey = preRows.length && preRows[0] ? preRows[0][keyField] : null;
      await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: pageDriveOp,
        args: ['steps', params.steps],
        world,
      });
    }
    for (let pn = 1; pn <= maxPages; pn++) {
      // 提取（含 SPA 翻页过渡等待：翻页后轮询直到首行 keyField 与上一页不同，防旧行残留/新行漏采）
      let out = null;
      for (let tryN = 0; tryN < 40; tryN++) {
        const r = await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          func: pageDriveOp,
          args: ['extract', { extract: params.extract, _skipSteps: true }],
          world,
        });
        const o = r && r[0] && r[0].result;
        if (!o || !o.ok) {
          out = o;
          break;
        }
        const rows = o.rows || [];
        const firstKey = rows.length && rows[0] ? rows[0][keyField] : undefined;
        const settled =
          !keyField || !prevFirstKey || (firstKey && firstKey !== prevFirstKey) || (rows.length === 0 && pn === 1) || tryN >= 39;
        if (settled) {
          out = o;
          break;
        }
        await sleep(600);
      }
      if (!out || !out.ok) {
        stopped = (out && out.error) || '提取失败';
        break;
      }
      const rows = out.rows || [];
      if (rows.length) prevFirstKey = rows[0][keyField];
      const before = all.length;
      for (const row of rows) {
        if (!keyField || !row[keyField] || !all.some((x) => x[keyField] === row[keyField])) all.push(row);
      }
      perPage.push({ page: pn, count: rows.length, added: all.length - before, selector: out.usedSelector, url: out.url });
      console.error(`[page_drive] page ${pn}/${maxPages} rows=${rows.length} added=${all.length - before} total=${all.length}`);

      if (pn >= maxPages) break;
      if (pagesCfg.stopWhenNoNew && rows.length === 0) {
        stopped = '空页';
        break;
      }
      if (pagesCfg.stopWhenNoNew && before === all.length) {
        stopped = '无新数据';
        break;
      }

      const c = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: pageDriveOp,
        args: ['click', { next: nextStep(pagesCfg.next, pn) }],
        world,
      });
      const cOut = c && c[0] && c[0].result;
      if (!cOut || !cOut.clicked) {
        stopped = '翻页失败: ' + ((cOut && cOut.error) || '未找到');
        break;
      }
      // 反爬纪律：翻页间隔（含随机抖动）
      const wait = delaySec * 1000 * (0.8 + Math.random() * 0.4);
      await sleep(wait);
    }

    const tab2 = await chrome.tabs.get(tab.id).catch(() => null);
    await postResult(task.id, {
      ok: true,
      data: { total: all.length, pages: perPage, rows: all, stopped, url: tab2 ? tab2.url : null, title: tab2 ? tab2.title : null },
      ts: Date.now(),
    });
  } catch (e) {
    const msg = String((e && e.message) || e);
    // ok 仍为 false（如实反映失败），但把已采数据一并交回：翻到第 10 页因标签页被关而全白跑，代价太大
    await postResult(task.id, {
      ok: false,
      error: msg,
      data: all.length
        ? { total: all.length, pages: perPage, rows: all, partial: true, stopped: '异常中断: ' + msg }
        : undefined,
      ts: Date.now(),
    });
  }
}

// 页面操作（被序列化注入；mode=extract 执行步骤+提取，mode=click 执行翻页点击）
async function pageDriveOp(mode, params) {
  try {
    const sleep2 = (ms) => new Promise((r) => setTimeout(r, ms));

    // 统一页码元素查找：先按 aria-label，再在分页容器里按文本匹配
    const findPageNumber = (want) => {
      const aria = document.querySelector('[aria-label="第 ' + want + ' 页"]');
      if (aria) return { el: aria, via: 'aria' };
      const scope = '[class*="pagination"], [class*="Pagination"], [aria-label*="分页"], [role="navigation"]';
      for (const cont of Array.from(document.querySelectorAll(scope))) {
        for (const c of Array.from(cont.querySelectorAll('li,button,a,span'))) {
          if (c.children.length === 0 && (c.innerText || c.textContent || '').trim() === want) return { el: c, via: 'text' };
        }
      }
      return { el: null, via: '' };
    };
    const clickByText = (want, tag) => {
      const list = tag || 'a,button,li,span,div';
      for (const el of Array.from(document.querySelectorAll(list))) {
        if ((el.innerText || el.textContent || '').trim() === String(want).trim()) return el;
      }
      return null;
    };
    const runSteps = async (steps) => {
      for (const s of steps || []) {
        const t = s.type || '';
        if (t === 'wait') await sleep2(Number(s.ms) || 500);
        else if (t === 'scroll') {
          const d = s.direction || 'down';
          if (d === 'top') window.scrollTo(0, 0);
          else if (d === 'bottom') window.scrollTo(0, document.body.scrollHeight);
          else window.scrollBy(0, Number(s.amount) || (d === 'down' ? 400 : -400));
        } else if (t === 'click_selector') {
          const el = document.querySelector(s.selector);
          if (!el) throw new Error('未找到选择器: ' + s.selector);
          el.click();
        } else if (t === 'click_text') {
          const el = clickByText(s.text, s.tag);
          if (!el) throw new Error('未找到文本: ' + s.text);
          el.click();
        } else if (t === 'click_page_number') {
          const want = String(s.page);
          const f = findPageNumber(want);
          if (!f.el) throw new Error('未找到页码: ' + want);
          f.el.click();
        } else if (t === 'input') {
          const el = document.querySelector(s.selector);
          if (!el) throw new Error('未找到输入框: ' + s.selector);
          const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
          setter.call(el, String(s.value || ''));
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
        } else if (t === 'eval') {
          // 仅 ISOLATED world 可用（MAIN world 受页面 CSP 限制）
          const fn = new Function('return (' + String(s.expr || 'null') + ')');
          fn();
        }
      }
    };

    if (mode === 'steps') {
      try {
        await runSteps(params);
        return { ok: true };
      } catch (e) {
        const msg = String((e && e.message) || e);
        // eval 步骤在 MAIN world 会被页面 CSP 拦下，原始报错对使用者不可读，这里补一句可操作提示
        const hint = /unsafe-eval|Refused to evaluate|Content Security Policy/i.test(msg)
          ? '（该步骤需要 eval：请把规则 world 设为 ISOLATED，或改用 click_selector/click_text 等声明式步骤）'
          : '';
        return { ok: false, error: msg + hint };
      }
    }

    if (mode === 'click') {
      const n = (params && params.next) || {};
      const t = n.type || 'click_text';
      if (t === 'click_text') {
        const el = clickByText(n.text || '下一页', n.tag);
        if (!el) return { ok: false, error: '未找到翻页文本: ' + (n.text || '下一页') };
        el.click();
        return { ok: true, clicked: true, target: (n.text || '下一页') };
      }
      if (t === 'click_selector') {
        const el = document.querySelector(n.selector);
        if (!el) return { ok: false, error: '未找到翻页选择器: ' + n.selector };
        el.click();
        return { ok: true, clicked: true, target: n.selector };
      }
      if (t === 'click_page_number') {
        const want = String(n.page);
        const f = findPageNumber(want);
        if (f.el) {
          f.el.click();
          return { ok: true, clicked: true, target: (f.via === 'aria' ? 'aria page ' : 'page ') + want };
        }
        return { ok: false, error: '未找到页码: ' + want };
      }
      return { ok: false, error: '未知翻页类型: ' + t };
    }

    // mode=extract：执行步骤（可跳过）+ 提取
    if (!(params && params._skipSteps)) await runSteps(params && params.steps);
    const ex = (params && params.extract) || {};
    const rowSelectors = Array.isArray(ex.rowSelector) ? ex.rowSelector : [ex.rowSelector || 'tr'];
    const rows = [];
    let usedSelector = null;
    for (const sel of rowSelectors) {
      if (!sel) continue;
      const els = document.querySelectorAll(sel);
      if (!els.length) continue;
      usedSelector = sel;
      for (const el of els) {
        const row = { _rowText: (el.innerText || '').replace(/\s+/g, ' ').trim() };
        for (const f of ex.fields || []) {
          let v = null;
          if (f.selector) {
            const cell = el.querySelector(f.selector);
            if (cell) v = f.attr ? cell.getAttribute(f.attr) : (cell.innerText || '').replace(/\s+/g, ' ').trim();
          } else {
            v = row._rowText;
          }
          if (v != null && f.regex) {
            const m = String(v).match(new RegExp(f.regex));
            v = m ? (m[1] != null ? m[1] : m[0]) : null;
          }
          row[f.name] = v;
        }
        rows.push(row);
      }
      break;
    }
    return { ok: true, rows, usedSelector, url: location.href };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
}

// ---------------- 热策略加载（debugger 自 attach 本扩展 SW + Runtime.evaluate） ----------------
// 桥经 collector_hot_eval 推送策略代码 → 本任务把代码 eval 进当前 SW 全局，注册到 globalThis.__ppHot，
// 之后以 rule.strategy 命中即可执行 —— 新增/修改采集策略无需重载扩展。
async function runHotEval(task) {
  const code = (task.rule && task.rule.code) ? String(task.rule.code) : '';
  const name = (task.rule && task.rule.name) || 'anonymous';
  try {
    await evalHotCode(code);
    const reg = (globalThis.__ppHot || {})[name];
    // 代码跑通 != 策略注册成功：约定要求代码把自己赋给 __ppHot[name]。
    // 不校验的话，用户漏写赋值会拿到"成功"，之后任务却报"策略不存在"，极难定位。
    if (typeof reg !== 'function') {
      throw new Error('代码已执行，但没有注册到 __ppHot["' + name + '"]。请在代码里写入：' +
        'globalThis.__ppHot = globalThis.__ppHot || {}; globalThis.__ppHot["' + name + '"] = async (ctx) => { ... }');
    }
    await persistHotStrategy(name, code);
    const names = Object.keys(globalThis.__ppHot || {});
    await postResult(task.id, { ok: true, data: { name, loaded: names, codeLen: code.length }, ts: Date.now() });
  } catch (e) {
    await postResult(task.id, { ok: false, error: String((e && e.message) || e), ts: Date.now() });
  }
}

// ---------------- API 嗅探（chrome.debugger Network 域） ----------------
const DEBUGGER_VERSION = '1.3';
let sniff = null; // { taskId, tabId, entries, filter }
// 能力探测：轻量版(core)未声明 debugger 权限 → chrome.debugger 为 undefined，抓包/热策略不可用
const HAS_DEBUGGER = typeof chrome !== 'undefined' && !!chrome.debugger;

// url_filter 解析器：默认按子串包含；写成 /pattern/flags 时按正则匹配。
// 非法正则直接抛错——静默抓不到请求最难排查。
const URL_FILTER_MAX = 300;
function buildUrlFilter(raw) {
  const text = String(raw == null ? '' : raw);
  if (!text) return { kind: 'none', raw: '', fn: null };
  const m = /^\/(.+)\/([gimsuy]*)$/.exec(text);
  if (m) {
    if (text.length > URL_FILTER_MAX) throw new Error('url_filter 过长（' + text.length + ' 字符，上限 ' + URL_FILTER_MAX + '）');
    let re = null;
    try {
      re = new RegExp(m[1], m[2].replace(/g/g, '')); // 去掉 g：带 g 的 test 有 lastIndex 状态
    } catch (e) {
      throw new Error('url_filter 正则无效: ' + ((e && e.message) || e));
    }
    return { kind: 'regex', raw: text, fn: (u) => re.test(u) };
  }
  return { kind: 'substring', raw: text, fn: (u) => u.includes(text) };
}
async function startSniff(task) {
  if (!HAS_DEBUGGER) {
    await postResult(task.id, { ok: false, error: '当前为轻量版(PagePilot Core)，未启用抓包功能（需完整版）', ts: Date.now() });
    return;
  }
  const rule = (task && task.rule) || {};
  try {
    let tab;
    const prefix = rule.url_prefix || '';
    const tabs = await chrome.tabs.query({});
    if (prefix) {
      tab = tabs.find((t) => matchUrlPrefix(t.url, prefix)) || (await chrome.tabs.create({ url: prefix }));
    } else {
      // 选最近访问的可注入网页（http/https，排除扩展页），保证抓的是目标站点而非工作台/空白页
      const injectable = tabs
        .filter((t) => t.url && /^https?:/i.test(t.url))
        .sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0));
      tab = injectable[0] || tabs.find((t) => t.active) || tabs[0];
    }
    await waitReady(tab.id);
    if (sniff) {
      // 已有抓包会话，先结束旧会话
      await finishSniff();
    }
    // url_filter 两套语义并存：默认子串，/pattern/flags 走正则（解析逻辑见 buildUrlFilter）
    const f = buildUrlFilter(rule.url_filter);
    sniff = { taskId: task.id, tabId: tab.id, entries: [], filterFn: f.fn, filterKind: f.kind, filterRaw: f.raw, dropped: 0, allRequests: 0, docRequests: 0 };
    // 先摘再挂：重复启动时避免同一函数被注册两次（事件会被处理两遍，条目翻倍）
    try { chrome.debugger.onEvent.removeListener(onDebuggerEvent); } catch (e) {}
    chrome.debugger.onEvent.addListener(onDebuggerEvent);
    try {
      await chrome.debugger.attach({ tabId: tab.id }, DEBUGGER_VERSION);
    } catch (eAttach) {
      // attach 抛错时若不摘监听器，每次失败都会留下一个，越积越多
      try { chrome.debugger.onEvent.removeListener(onDebuggerEvent); } catch (e2) {}
      sniff = null;
      throw eAttach;
    }
    try {
      await chrome.debugger.sendCommand({ tabId: tab.id }, 'Network.enable');
      if (rule.reload !== false) await chrome.tabs.reload(tab.id);
    } catch (e2) {
      // 附着成功后失败必须释放：否则"正在调试此浏览器"横幅常驻，且后续 attach 全部报已附着
      try { await chrome.debugger.detach({ tabId: tab.id }); } catch (_) {}
      try { chrome.debugger.onEvent.removeListener(onDebuggerEvent); } catch (_) {}
      sniff = null;
      throw e2;
    }
    // 手动会话不自动结束（由用户停止）；桥任务按 duration 自动结束
    if (!task.id || String(task.id).indexOf('manual-') !== 0) {
      const duration = Math.min(Math.max(Number(rule.duration_sec) || 8, 3), 30) * 1000;
      setTimeout(() => finishSniff(), duration);
    }
  } catch (e) {
    await postResult(task.id, { ok: false, error: String((e && e.message) || e), ts: Date.now() });
  }
}

async function onDebuggerEvent(src, method, params) {
  if (!sniff || src.tabId !== sniff.tabId) return;
  try {
    if (method === 'Network.requestWillBeSent') {
      const { requestId, request, type } = params;
      sniff.allRequests++; // 诊断：无论类型都计数
      if (type === 'Document') sniff.docRequests++;
      const isApi = type === 'XHR' || type === 'Fetch' || type === 'Other';
      if (isApi && (!sniff.filterFn || sniff.filterFn(request.url))) {
        if (sniff.entries.length >= 60) {
          sniff.dropped = (sniff.dropped || 0) + 1; // 曾经静默丢弃，返回里看不出被截断
          return;
        }
        sniff.entries.push({
          requestId,
          method: request.method,
          url: request.url,
          postData: request.postData || '',
          headers: request.headers,
          type,
        });
      }
    } else if (method === 'Network.responseReceived') {
      const e = sniff.entries.find((x) => x.requestId === params.requestId);
      if (e) {
        e.status = params.response.status;
        e.mimeType = params.response.mimeType;
      }
    } else if (method === 'Network.loadingFinished') {
      const e = sniff.entries.find((x) => x.requestId === params.requestId);
      if (e && !e.response) {
        try {
          const b = await chrome.debugger.sendCommand({ tabId: sniff.tabId }, 'Network.getResponseBody', {
            requestId: params.requestId,
          });
          e.response = { status: e.status, body: (b && b.body ? b.body : '').slice(0, 200000) };
        } catch {
          // 部分请求（如流式/二进制）无法取响应体，跳过
        }
      }
      // POST 且 requestWillBeSent 未带 body → 用 CDP 补取请求体（fetch/JSON body 常需此步）
      if (e && !e.postData && e.method === 'POST') {
        try {
          const pd = await chrome.debugger.sendCommand({ tabId: sniff.tabId }, 'Network.getRequestPostData', {
            requestId: params.requestId,
          });
          if (pd && pd.postData) e.postData = String(pd.postData).slice(0, 100000);
        } catch {
          // 部分 POST（form 提交后已消费/无 body）无法取，跳过
        }
      }
    }
  } catch {
    // 忽略监听异常
  }
}

// 抓包目标标签页被用户关闭时，调试会话会变成孤儿（横幅常驻、sniff 状态悬挂）。
// 这里主动收尾：detach 失败也不影响，finishSniff 内部已做 try/catch。
if (chrome.tabs && chrome.tabs.onRemoved) {
  chrome.tabs.onRemoved.addListener((tabId) => {
    try {
      if (sniff && sniff.tabId === tabId) finishSniff();
    } catch (e) {}
  });
}

async function finishSniff() {
  if (!sniff) return;
  const { taskId, tabId, entries, allRequests, docRequests, dropped: sniffDropped, filterRaw, filterKind } = sniff;
  sniff = null;
  try {
    await chrome.debugger.detach({ tabId });
  } catch {}
  chrome.debugger.onEvent.removeListener(onDebuggerEvent);
  const cleaned = entries.map(({ requestId, ...rest }) => rest);
  await postResult(taskId, {
    ok: true,
    data: {
      count: cleaned.length,
      entries: cleaned,
      truncated: (sniffDropped || 0) > 0,
      dropped: sniffDropped || 0,
      filter: { raw: filterRaw, kind: filterKind },
      diag: { allRequests, docRequests, filtered: cleaned.length },
    },
    ts: Date.now(),
  });
}

// ---------------- 登录态导出（chrome.cookies） ----------------
async function runGetCookies(task) {
  const rule = (task && task.rule) || {};
  try {
    // 取数范围优先级：tab_id（该标签页当前地址） > url > domain > 全部。
    // 用 {url} 过滤得到的是「发往该地址时会带上的 Cookie」（按 path/secure 生效），
    // 比 {domain} 更贴近"这个标签页的登录态"，也不会把同站其它路径的 Cookie 一起带出来。
    const wantTab = Number(rule.tab_id);
    const wantUrl = String(rule.url || '');
    const domain = String(rule.domain || '');
    let filter = {};
    let scope = 'all';
    let tabInfo = null;
    if (wantTab) {
      const tab = await chrome.tabs.get(wantTab).catch(() => null);
      if (!tab || !tab.url) throw new Error('tab_id ' + wantTab + ' 不存在或不可访问');
      if (!/^https?:/i.test(tab.url)) throw new Error('tab_id ' + wantTab + ' 不是 http(s) 页面：' + tab.url);
      filter = { url: tab.url };
      scope = 'tab';
      tabInfo = { id: tab.id, url: tab.url, title: tab.title || '' };
    } else if (wantUrl) {
      if (!/^https?:/i.test(wantUrl)) throw new Error('url 需为 http(s) 地址: ' + wantUrl);
      filter = { url: wantUrl };
      scope = 'url';
    } else if (domain) {
      filter = { domain };
      scope = 'domain';
    }
    const cookies = await chrome.cookies.getAll(filter);
    // data 保持为 Cookie 数组（0.4.43 及之前的形状），范围信息放同级 meta，
    // 避免破坏既有脚本按 data[0].name 取值。
    await postResult(task.id, {
      ok: true,
      data: cookies.map((c) => ({
        name: c.name,
        value: c.value,
        domain: c.domain,
        path: c.path,
        httpOnly: c.httpOnly,
        secure: c.secure,
      })),
      meta: { scope, tab: tabInfo, count: cookies.length },
      ts: Date.now(),
    });
  } catch (e) {
    await postResult(task.id, { ok: false, error: String((e && e.message) || e), ts: Date.now() });
  }
}

// ============ 传输层控制（options 页 / 编程侧共用）============
// 消息类型：pagepilot-transport-get（查询） / pagepilot-transport-set（切换，patch 见 transport-hub.configure）
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg.type !== 'string' || msg.type.indexOf('pagepilot-transport') !== 0) return undefined;
  (async () => {
    try {
      if (!globalThis.PPHub) { sendResponse({ ok: false, err: '传输层未初始化（扩展需重载）' }); return; }
      if (msg.type === 'pagepilot-transport-get') {
        sendResponse({ ok: true, status: globalThis.PPHub.status() });
        return;
      }
      const st = await globalThis.PPHub.configure(msg.patch || {});
      sendResponse({ ok: true, status: st });
    } catch (e) {
      sendResponse({ ok: false, err: String((e && e.message) || e) });
    }
  })();
  return true;
});

(async () => {
  // 恢复暂停领取任务状态（跨 SW 重启持久化）
  try {
    const r = await chrome.storage.local.get(PAUSE_KEY);
    paused = !!(r && r[PAUSE_KEY]);
  } catch (e) {}
  // 实例标识：首次生成后持久化，之后每次 SW 启动复用（同一浏览器 profile 永远同一 ID）
  await ensureInstId();
  // SW 重启后先恢复持久化热策略（storage 本地读，不触发 debugger attach），
  // 再解析桥地址（手动配置 > 缓存 > 探测候选端口），最后启动轮询。
  // 策略在命中任务时按需注入，避免周期弹"正在调试此浏览器"。
  // 顺序很重要：先确定桥地址，热策略迁移时才能访问到真正的桥（否则只会试默认端口）
  await resolveBridgeToConfig();
  await loadPendingHot();

  // 纯插件模式：绑定执行内核 + 启动传输调度（桥是否继续轮询由 PPHub 模式决定）
  try {
    globalThis.__ppCore = {
      runTask: runTask,
      postResult: postResult,
      CONFIG: CONFIG,
      instId: () => instId,
    };
    if (globalThis.PPRpc) globalThis.PPRpc.bind(globalThis.__ppCore);
    if (globalThis.PPHub) await globalThis.PPHub.init(globalThis.__ppCore);
  } catch (e) {
    console.error('[pagepilot] 传输层初始化失败:', e);
  }

  const heartbeatPoll = async () => {
    await ensureBridge(); // 桥失联时尝试重探测
    // SW 被回收后 socket 会断：每轮心跳把该连的通道补连回来
    try { if (globalThis.PPHub && globalThis.PPHub.keepAlive) globalThis.PPHub.keepAlive(); } catch (e) {}
    poll();
  };

  chrome.alarms.create('collector-heartbeat', { periodInMinutes: 0.5 });
  chrome.alarms.onAlarm.addListener((a) => {
    if (a.name === 'collector-heartbeat') heartbeatPoll();
  });

  chrome.runtime.onStartup.addListener(heartbeatPoll);
  chrome.tabs.onUpdated.addListener((tabId, info) => {
    if (info.status === 'complete') heartbeatPoll();
  });

  setInterval(heartbeatPoll, CONFIG.pollMs);
  heartbeatPoll();
})();
