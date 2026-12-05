// ============================================================
// PagePilot · 传输层 B —— Native Messaging 客户端
// ------------------------------------------------------------
// 形态：扩展 chrome.runtime.connectNative('com.pagepilot.host')
//       Chrome 按需拉起宿主进程（无常驻、无端口占用、无防火墙干扰），
//       宿主在 127.0.0.1:47880 上开 WebSocket 给 agent/脚本连。
// 帧格式（Chrome 规定，宿主侧必须遵守）：
//   宿主 → Chrome：4 字节小端长度 + UTF-8 JSON（无分隔符）
//   Chrome → 宿主：裸 JSON 对象连续拼接（无长度前缀）
// 说明：本传输层只负责收发，业务分发仍走 PPRpc.dispatch。
// ============================================================
globalThis.PPNative = (function () {
  'use strict';

  const HOST_NAME = 'com.pagepilot.host';
  const STORE_KEY = 'ppTransportNative'; // { enabled:bool }
  const state = {
    enabled: false,
    status: 'idle', // idle | connecting | open | closed | error | missing
    lastError: '',
    retries: 0,
    connectedAt: 0,
    sent: 0,
    recv: 0,
    lastMsgAt: 0,
    hostPort: null,
  };

  let port = null;
  let retryTimer = null;
  let backoff = 1500;
  let fails = 0;

  async function loadCfg() {
    try {
      const r = await chrome.storage.local.get(STORE_KEY);
      const v = (r && r[STORE_KEY]) || null;
      state.enabled = !!(v && v.enabled);
    } catch (e) {}
  }

  async function saveCfg(patch) {
    state.enabled = !!(patch && patch.enabled);
    try { await chrome.storage.local.set({ [STORE_KEY]: { enabled: state.enabled } }); } catch (e) {}
  }

  function helloFrame() {
    const C = (globalThis.__ppCore && globalThis.__ppCore.CONFIG) || {};
    return {
      type: 'hello',
      ext: C.extName || 'pagepilot',
      name: C.extDisplayName || 'PagePilot',
      version: C.extVersion || '',
      inst: (globalThis.__ppCore && globalThis.__ppCore.instId && globalThis.__ppCore.instId()) || '',
      transport: 'native',
      capabilities: Object.keys(globalThis.PPRpc.methods || {}),
      ts: Date.now(),
    };
  }

  function send(obj) {
    if (!port) return false;
    try {
      port.postMessage(obj);
      state.sent++;
      state.lastMsgAt = Date.now();
      return true;
    } catch (e) {
      state.lastError = String((e && e.message) || e);
      return false;
    }
  }

  async function handle(obj) {
    if (!obj || typeof obj !== 'object') return;
    state.recv++;
    state.lastMsgAt = Date.now();
    if (obj.type === 'ping') { send({ type: 'pong', t: obj.t || Date.now() }); return; }
    if (obj.type === 'pong') return;
    // 宿主就绪/异常：宿主实际监听端口由它自己上报（47880 被占用时会顺延）
    if (obj.type === 'host_ready') {
      state.hostPort = obj.port || null;
      state.status = 'open';
      state.lastError = '';
      return;
    }
    if (obj.type === 'host_error') {
      state.lastError = String(obj.error || '宿主异常');
      state.status = 'error';
      return;
    }
    if (obj.type === 'hello') { send(helloFrame()); return; }

    const id = obj.id != null ? obj.id : null;
    try {
      const res = await globalThis.PPRpc.dispatch(obj);
      send({ type: 'res', id: res.id != null ? res.id : id, ok: res.ok, data: res.data, error: res.error });
    } catch (e) {
      send({ type: 'res', id: id, ok: false, error: { code: 'TRANSPORT', message: String((e && e.message) || e) } });
    }
  }

  function scheduleReconnect() {
    if (!state.enabled || retryTimer) return;
    // 宿主未安装属"确定性失败"，重试到 5 次后停下，避免每 15s 刷屏
    if (state.status === 'missing' && fails >= 5) return;
    const wait = Math.min(backoff, 15000) * (0.8 + Math.random() * 0.4);
    retryTimer = setTimeout(() => {
      retryTimer = null;
      backoff = Math.min(backoff * 2, 15000);
      connect();
    }, wait);
  }

  function connect() {
    if (!state.enabled) { state.status = 'idle'; return; }
    if (port) return; // 已连接

    state.status = 'connecting';
    let p = null;
    try {
      p = chrome.runtime.connectNative(HOST_NAME);
    } catch (e) {
      state.status = 'missing';
      state.lastError = '宿主启动失败: ' + String((e && e.message) || e);
      fails++;
      scheduleReconnect();
      return;
    }
    port = p;

    p.onMessage.addListener((msg) => {
      if (state.status !== 'open') {
        state.status = 'open';
        state.connectedAt = Date.now();
        fails = 0;
        backoff = 1500;
      }
      handle(msg);
    });

    p.onDisconnect.addListener(() => {
      const le = chrome.runtime.lastError;
      const msg = le ? (le.message || String(le)) : '';
      port = null;
      state.status = 'closed';
      state.lastError = msg || '宿主连接断开';
      // 同上：传输断开时让挂起调用立刻失败
      try { if (globalThis.PPRpc && globalThis.PPRpc.failAllPending) globalThis.PPRpc.failAllPending(msg || '原生宿主连接断开'); } catch (e) {}
      // Chrome 对"宿主未找到"给出的文案含 not found / 无法连接 等
      if (/not found|not installed|not installed|no such|拒绝访问|找不到/i.test(msg)) {
        state.status = 'missing';
        fails++;
      } else {
        fails = 0;
      }
      if (state.enabled) scheduleReconnect();
    });

    // 握手：宿主收到 hello 后回 hello，确认双向通路
    state.status = 'open';
    state.connectedAt = Date.now();
    send(helloFrame());
  }

  function disconnect() {
    state.enabled = false;
    if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
    if (port) { try { port.disconnect(); } catch (e) {} port = null; }
    state.status = 'closed';
  }

  async function configure(patch) {
    await saveCfg(patch || {});
    if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
    if (port) { try { port.disconnect(); } catch (e) {} port = null; }
    fails = 0;
    backoff = 1500;
    if (state.enabled) connect();
    return status();
  }

  function status() {
    return {
      enabled: state.enabled,
      status: state.status,
      hostName: HOST_NAME,
      hostPort: state.hostPort || null,
      lastError: state.lastError,
      retries: fails,
      connectedAt: state.connectedAt,
      sent: state.sent,
      recv: state.recv,
      lastMsgAt: state.lastMsgAt,
    };
  }

  async function init() {
    await loadCfg();
    if (state.enabled) connect();
    return status();
  }

  return {
    init: init,
    connect: connect,
    disconnect: disconnect,
    configure: configure,
    status: status,
    send: send,
    isOpen: () => !!port && state.status === 'open',
  };
})();
