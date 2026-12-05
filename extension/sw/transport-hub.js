// ============================================================
// PagePilot · 传输层调度（Hub）
// ------------------------------------------------------------
// 三条通道并存，调用方/用户可任选其一，也可同时开启：
//   bridge —— 本地桥 HTTP 轮询（D，兼容既有脚本，默认）
//   ws     —— 扩展出连调用方 WebSocket（A）
//   native —— Chrome 拉起原生宿主，agent 连宿主（B）
// 模式语义（chrome.storage.local/ppTransport.mode）：
//   bridge（默认）：只走桥轮询，行为与改造前完全一致 —— 零回归
//   ws / native   ：只走该通道，同时停止桥轮询（避免同一任务被两边重复领取）
//   auto          ：桥轮询保留，且已配置的 ws/native 一律连上
//   off           ：全部停用（排障用）
// ============================================================
globalThis.PPHub = (function () {
  'use strict';

  const STORE_KEY = 'ppTransport'; // { mode }
  const MODES = ['bridge', 'ws', 'native', 'auto', 'off'];
  let mode = 'bridge';
  let bridgeOn = true;
  let core = null;

  async function loadMode() {
    try {
      const r = await chrome.storage.local.get(STORE_KEY);
      const m = (r && r[STORE_KEY] && r[STORE_KEY].mode) || 'bridge';
      mode = MODES.indexOf(m) >= 0 ? m : 'bridge';
    } catch (e) { mode = 'bridge'; }
    return mode;
  }

  async function saveMode(m) {
    mode = m;
    try { await chrome.storage.local.set({ [STORE_KEY]: { mode: m } }); } catch (e) {}
    return mode;
  }

  // 桥轮询是否继续：ws/native 独占模式下关闭，其余保持（auto 也保持）
  function applyMode() {
    bridgeOn = !(mode === 'ws' || mode === 'native' || mode === 'off');
    if (mode === 'bridge' || mode === 'off') {
      // 独占桥模式：断开插件侧的额外通道，避免资源占用
      if (mode === 'off') {
        if (globalThis.PPWs) globalThis.PPWs.disconnect();
        if (globalThis.PPNative) globalThis.PPNative.disconnect();
      }
    }
    return bridgeOn;
  }

  async function init(c) {
    core = c || null;
    await loadMode();
    // 各通道按自身持久化配置自行决定是否连接
    try { if (globalThis.PPWs) await globalThis.PPWs.init(); } catch (e) {}
    try { if (globalThis.PPNative) await globalThis.PPNative.init(); } catch (e) {}
    applyMode();
    return status();
  }

  // SW 被回收后由 alarm 唤醒：把该连的补连回来
  function keepAlive() {
    if (mode === 'off') return;
    const wsSt = globalThis.PPWs && globalThis.PPWs.status();
    if (wsSt && wsSt.enabled && wsSt.status !== 'open') globalThis.PPWs.connect();
    const ntSt = globalThis.PPNative && globalThis.PPNative.status();
    if (ntSt && ntSt.enabled && ntSt.status !== 'open' && ntSt.status !== 'missing') globalThis.PPNative.connect();
  }

  // 统一配置入口：供 RPC(pagepilot_transport) 与 options 页共用
  async function configure(p) {
    p = p || {};
    if (p.mode && MODES.indexOf(p.mode) >= 0) await saveMode(p.mode);

    if (p.wsUrl !== undefined || p.enabled !== undefined) {
      if (globalThis.PPWs) {
        const patch = {};
        if (p.wsUrl !== undefined) patch.url = String(p.wsUrl || '');
        if (p.token !== undefined) patch.token = String(p.token || '');
        if (p.enabled !== undefined) patch.enabled = !!p.enabled;
        await globalThis.PPWs.configure(patch);
      }
    }
    if (p.nativeEnabled !== undefined && globalThis.PPNative) {
      await globalThis.PPNative.configure({ enabled: !!p.nativeEnabled });
    }
    applyMode();
    return status();
  }

  function status() {
    return {
      mode: mode,
      bridgeEnabled: bridgeOn,
      ws: globalThis.PPWs ? globalThis.PPWs.status() : null,
      native: globalThis.PPNative ? globalThis.PPNative.status() : null,
      modes: MODES,
      ts: Date.now(),
    };
  }

  return {
    init: init,
    keepAlive: keepAlive,
    configure: configure,
    status: status,
    bridgeEnabled: () => bridgeOn,
    mode: () => mode,
  };
})();
