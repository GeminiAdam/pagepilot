// AI 配置存取：端点、模型、Key 的保存与读取。
//
// Key 的两种模式：
//   session —— 存 chrome.storage.session（内存，浏览器关闭即失，扩展重启仍在）。默认，推荐。
//   local   —— 存 chrome.storage.local（落盘明文，仅在用户明确选择时使用）。
//
// 约定：任何对外返回都不包含 Key 原文，只给 hasKey 布尔值与脱敏尾号。
(function (global) {
  'use strict';

  const CFG_KEY = 'ppLLMConfig';
  const KEY_SESSION = 'ppLLMKeySession';
  const KEY_LOCAL = 'ppLLMKeyLocal';

  const DEFAULTS = {
    endpoint: 'https://api.openai.com/v1/chat/completions',
    model: 'gpt-4o-mini',
    keyMode: 'session',
    temperature: 0.2,
    maxTokens: 1200,
  };

  function area(name) {
    return name === 'local' ? chrome.storage.local : chrome.storage.session;
  }

  const getRaw = (name, k) => new Promise((res) => area(name).get([k], (o) => res((o && o[k]) || '')));
  const setRaw = (name, k, v) => new Promise((res) => area(name).set({ [k]: v }, () => res(true)));
  const delRaw = (name, k) => new Promise((res) => area(name).remove([k], () => res(true)));

  async function getConfig() {
    const conf = await new Promise((res) => chrome.storage.local.get([CFG_KEY], (o) => res((o && o[CFG_KEY]) || {})));
    const cfg = Object.assign({}, DEFAULTS, conf);
    const key = await getKey(cfg.keyMode);
    return {
      endpoint: cfg.endpoint,
      model: cfg.model,
      keyMode: cfg.keyMode === 'local' ? 'local' : 'session',
      temperature: Number(cfg.temperature) || DEFAULTS.temperature,
      maxTokens: Number(cfg.maxTokens) || DEFAULTS.maxTokens,
      hasKey: !!key,
      keyTail: key ? '…' + key.slice(-4) : '',
    };
  }

  async function setConfig(patch) {
    const cur = await new Promise((res) => chrome.storage.local.get([CFG_KEY], (o) => res((o && o[CFG_KEY]) || {})));
    const next = Object.assign({}, DEFAULTS, cur, patch || {});
    if (next.keyMode !== 'local') next.keyMode = 'session';
    // 配置本体不含 Key
    delete next.key;
    await new Promise((res) => chrome.storage.local.set({ [CFG_KEY]: next }, () => res(true)));
    return getConfig();
  }

  // Key 单独存取：切换模式时迁移并清除旧位置，避免两处残留
  async function getKey(mode) {
    const m = mode === 'local' ? 'local' : 'session';
    return await getRaw(m, m === 'local' ? KEY_LOCAL : KEY_SESSION);
  }

  async function setKey(key, mode) {
    const m = mode === 'local' ? 'local' : 'session';
    const v = String(key || '').trim();
    if (!v) return clearKey();
    await setRaw(m, m === 'local' ? KEY_LOCAL : KEY_SESSION, v);
    // 清掉另一处，防止旧 Key 残留
    await delRaw(m === 'local' ? 'session' : 'local', m === 'local' ? KEY_SESSION : KEY_LOCAL);
    return true;
  }

  async function clearKey() {
    await delRaw('session', KEY_SESSION);
    await delRaw('local', KEY_LOCAL);
    return true;
  }

  // 连通性自检：发一条最小请求，只判可用性与延迟
  async function test() {
    const cfg = await getConfig();
    const key = await getKey(cfg.keyMode);
    if (!key) return { ok: false, error: '未配置 API Key' };
    const t0 = Date.now();
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 20000);
    try {
      const resp = await fetch(cfg.endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
        body: JSON.stringify({
          model: cfg.model,
          messages: [{ role: 'user', content: 'ping' }],
          max_tokens: 8,
        }),
        signal: ctrl.signal,
      });
      clearTimeout(timer);
      const text = await resp.text();
      if (!resp.ok) {
        return { ok: false, error: 'HTTP ' + resp.status + '：' + text.slice(0, 160) };
      }
      return { ok: true, ms: Date.now() - t0, model: cfg.model };
    } catch (e) {
      clearTimeout(timer);
      const msg = e && e.name === 'AbortError' ? '超时（20s）' : String((e && e.message) || e);
      return { ok: false, error: msg };
    }
  }

  global.PPLLMConfig = {
    DEFAULTS,
    getConfig,
    setConfig,
    getKey,
    setKey,
    clearKey,
    test,
  };
})(typeof globalThis !== 'undefined' ? globalThis : window);
