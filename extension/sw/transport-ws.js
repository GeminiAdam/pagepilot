// ============================================================
// PagePilot · 传输层 A —— WebSocket 出连客户端
// ------------------------------------------------------------
// 形态：扩展主动连调用方的 ws://127.0.0.1:<port>/pagepilot
//       （调用方跑一个 WS server，扩展拨过去；不占监听端口、无守护进程）
// 协议：纯 JSON 文本帧，与传输层 B/D 完全一致（见 rpc-core.js 头部说明）
// 可靠性：
//   - 断线指数退避重连（1s → 2x → 上限 15s，带 ±20% 抖动防雪崩）
//   - 30s 心跳，写 ping；60s 无 pong 视为半死连接，主动断开重连
//   - MV3 SW 休眠会导致 socket 被回收，由 hub 的 alarm 唤醒后自动重连
// ============================================================
globalThis.PPWs = (function () {
  'use strict';

  const STORE_KEY = 'ppTransportWs'; // { url, token, auto:true }
  const state = {
    enabled: false,
    status: 'idle', // idle | connecting | open | closed | error
    url: '',
    connectedAt: 0,
    lastError: '',
    retries: 0,
    lastMsgAt: 0,
    sent: 0,
    recv: 0,
  };

  let ws = null;
  let retryTimer = null;
  let backoff = 1000;
  let hbTimer = null;
  let lastPong = 0;
  let cfg = { url: '', token: '' };
  let opening = false;

  async function loadCfg() {
    try {
      const r = await chrome.storage.local.get(STORE_KEY);
      const v = (r && r[STORE_KEY]) || null;
      if (v) {
        cfg.url = String(v.url || '');
        cfg.token = String(v.token || '');
        state.enabled = v.auto !== false && !!cfg.url;
      }
    } catch (e) {}
    state.url = cfg.url;
    return cfg;
  }

  async function saveCfg(patch) {
    cfg = Object.assign({}, cfg, patch || {});
    try {
      await chrome.storage.local.set({ [STORE_KEY]: { url: cfg.url, token: cfg.token, auto: true } });
    } catch (e) {}
    state.url = cfg.url;
    return cfg;
  }

  function withToken(url) {
    if (!cfg.token) return url;
    return url + (url.indexOf('?') >= 0 ? '&' : '?') + 'token=' + encodeURIComponent(cfg.token);
  }

  function scheduleReconnect() {
    if (!cfg.url || !state.enabled) return;
    if (retryTimer) return;
    const jitter = 0.8 + Math.random() * 0.4;
    const wait = Math.min(backoff, 15000) * jitter;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      backoff = Math.min(backoff * 2, 15000);
      connect();
    }, wait);
  }

  function stopHeartbeat() {
    if (hbTimer) { clearInterval(hbTimer); hbTimer = null; }
  }

  function startHeartbeat() {
    stopHeartbeat();
    lastPong = Date.now();
    hbTimer = setInterval(() => {
      if (!ws || ws.readyState !== 1) return;
      // 半死连接检测：发过 ping 但长时间无任何入站消息
      if (Date.now() - lastPong > 60000) {
        state.lastError = '心跳超时（60s 无响应）';
        try { ws.close(); } catch (e) {}
        return;
      }
      send({ type: 'ping', t: Date.now() });
    }, 30000);
  }

  function send(obj) {
    if (!ws || ws.readyState !== 1) return false;
    try {
      ws.send(JSON.stringify(obj));
      state.sent++;
      state.lastMsgAt = Date.now();
      return true;
    } catch (e) {
      return false;
    }
  }

  async function handle(obj) {
    if (!obj || typeof obj !== 'object') return;
    lastPong = Date.now();
    state.recv++;
    if (obj.type === 'ping') { send({ type: 'pong', t: obj.t || Date.now() }); return; }
    if (obj.type === 'pong') return;
    if (obj.type === 'hello') { send(helloFrame()); return; }

    // RPC 请求：{ id, method, params }（含 MCP tools/call 形式）→ 内核执行 → 回包
    const id = obj.id != null ? obj.id : null;
    try {
      const res = await globalThis.PPRpc.dispatch(obj);
      send({ type: 'res', id: res.id != null ? res.id : id, ok: res.ok, data: res.data, error: res.error });
    } catch (e) {
      send({ type: 'res', id: id, ok: false, error: { code: 'TRANSPORT', message: String((e && e.message) || e) } });
    }
  }

  function helloFrame() {
    const C = (globalThis.__ppCore && globalThis.__ppCore.CONFIG) || {};
    return {
      type: 'hello',
      ext: C.extName || 'pagepilot',
      name: C.extDisplayName || 'PagePilot',
      version: C.extVersion || '',
      inst: (globalThis.__ppCore && globalThis.__ppCore.instId && globalThis.__ppCore.instId()) || '',
      transport: 'ws',
      capabilities: Object.keys(globalThis.PPRpc.methods || {}),
      ts: Date.now(),
    };
  }

  function connect() {
    if (!cfg.url) { state.status = 'idle'; return; }
    if (opening) return;
    if (ws && (ws.readyState === 0 || ws.readyState === 1)) return;

    opening = true;
    state.status = 'connecting';
    let sock = null;
    try {
      sock = new WebSocket(withToken(cfg.url));
    } catch (e) {
      opening = false;
      state.status = 'error';
      state.lastError = String((e && e.message) || e);
      scheduleReconnect();
      return;
    }
    ws = sock;

    sock.onopen = () => {
      opening = false;
      backoff = 1000;
      state.status = 'open';
      state.lastError = '';
      state.connectedAt = Date.now();
      state.retries = 0;
      send(helloFrame());
      startHeartbeat();
    };

    sock.onmessage = (ev) => {
      let obj = null;
      try { obj = JSON.parse(ev.data); } catch (e) { return; }
      // handle 内部异常若外泄，会让 SW 记录未捕获错误并可能丢掉后续消息，这里就地兜住
      try { handle(obj); } catch (e) { state.lastError = 'handle 异常: ' + String((e && e.message) || e); }
    };

    sock.onerror = () => {
      // 具体原因浏览器不暴露，由 onclose 统一处理
      state.lastError = 'socket error';
    };

    sock.onclose = () => {
      opening = false;
      const wasOpen = state.status === 'open';
      state.status = 'closed';
      stopHeartbeat();
      // 断开即刻让挂起调用失败，不必等到各自的超时
      try { if (globalThis.PPRpc && globalThis.PPRpc.failAllPending) globalThis.PPRpc.failAllPending('WS 连接已断开'); } catch (e) {}
      ws = null;
      if (wasOpen) state.retries++;
      if (state.enabled) scheduleReconnect();
    };
  }

  function disconnect() {
    state.enabled = false;
    if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
    stopHeartbeat();
    if (ws) { try { ws.close(); } catch (e) {} ws = null; }
    state.status = 'closed';
  }

  async function configure(patch) {
    await saveCfg(patch || {});
    state.enabled = !!cfg.url && (patch && patch.enabled === false ? false : true);
    if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
    if (ws) { try { ws.close(); } catch (e) {} ws = null; }
    backoff = 1000;
    if (state.enabled && cfg.url) connect();
    return status();
  }

  function status() {
    return {
      enabled: state.enabled,
      status: state.status,
      url: state.url,
      connectedAt: state.connectedAt,
      lastError: state.lastError,
      retries: state.retries,
      sent: state.sent,
      recv: state.recv,
      lastMsgAt: state.lastMsgAt,
    };
  }

  async function init() {
    await loadCfg();
    if (state.enabled && cfg.url) connect();
    return status();
  }

  return {
    init: init,
    connect: connect,
    disconnect: disconnect,
    configure: configure,
    status: status,
    send: send,
    isOpen: () => !!ws && ws.readyState === 1,
  };
})();
