// 离屏文档：Service Worker 没有 DOM，无法直接写剪贴板，由这里代写。
// 关键价值：写入发生在扩展自身上下文，不会触发页面的 copy 事件，
// 因此站点用于拦截复制的脚本（改内容、弹登录、禁用选区）完全不会被执行。
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  // 就绪探测：Service Worker 在 createDocument 之后用它确认监听器已注册
  if (msg && msg.type === 'pp-offscreen-ping') {
    sendResponse({ ready: true });
    return undefined;
  }
  if (!msg || msg.type !== 'pp-offscreen-copy') return undefined;
  const text = String(msg.text == null ? '' : msg.text);
  (async () => {
    try {
      await navigator.clipboard.writeText(text);
      sendResponse({ ok: true, method: 'clipboard', len: text.length });
    } catch (e) {
      try {
        const ta = document.createElement('textarea');
        ta.value = text;
        document.body.appendChild(ta);
        ta.select();
        const ok = document.execCommand('copy');
        document.body.removeChild(ta);
        sendResponse({ ok: ok, method: 'execCommand', len: text.length });
      } catch (e2) {
        sendResponse({ ok: false, error: String((e2 && e2.message) || e) });
      }
    }
  })();
  return true; // 异步响应
});
