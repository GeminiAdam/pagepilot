// 回归：桥配置必须跨 Service Worker 重启存活（MV3 SW 没有 localStorage，曾导致配置丢失）
// 用法：node bridge/test-bridge-store.js
const fs = require('fs');
const path = require('path');

const src = fs.readFileSync(path.join(__dirname, '..', 'extension', 'background.js'), 'utf8');

function slice(name) {
  const i = src.indexOf('function ' + name);
  if (i < 0) throw new Error('未找到 ' + name);
  let d = 0;
  for (let k = i; k < src.length; k++) {
    if (src[k] === '{') d++;
    else if (src[k] === '}') { d--; if (d === 0) return src.slice(i, k + 1); }
  }
  throw new Error('括号不匹配 ' + name);
}

function makeEnv() {
  // 模拟 chrome.storage.local（异步回调式），数据跨"重启"保留
  const disk = {};
  const chrome = {
    runtime: { lastError: null },
    storage: {
      local: {
        get: (key, cb) => setTimeout(() => cb({ [key]: disk[key] }), 0),
        set: (obj, cb) => { Object.assign(disk, obj); if (cb) setTimeout(cb, 0); },
        remove: (key, cb) => { delete disk[key]; if (cb) setTimeout(cb, 0); },
      },
    },
  };
  const code = [
    'const BRIDGE_STORE_KEY = "pagepilotBridge";',
    'let bridgeCache = null;',
    'let bridgeLoaded = false;',
    slice('bridgeStore'),
    slice('loadBridgeStore'),
    slice('bridgeSave'),
    'return { bridgeStore, loadBridgeStore, bridgeSave, reset: () => { bridgeLoaded = false; bridgeCache = null; } };',
  ].join('\n');
  const api = new Function('chrome', code)(chrome);
  return { api, disk };
}

(async () => {
  const results = [];
  const { api, disk } = makeEnv();

  // 1) 保存后立即可读（同一次 SW 生命周期）
  api.bridgeSave({ url: 'http://127.0.0.1:47960', token: 'tk', manual: true, ts: 1 });
  results.push(['保存后内存可见', api.bridgeStore() && api.bridgeStore().url === 'http://127.0.0.1:47960']);

  // 2) 模拟 SW 重启：内存清空，从 storage 恢复
  api.reset();
  const restored = await api.loadBridgeStore();
  results.push(['重启后从 storage 恢复', !!restored && restored.url === 'http://127.0.0.1:47960' && restored.manual === true]);

  // 3) 确认真的写进了 storage（而不是只存在内存里）
  results.push(['数据已落 storage', !!disk['pagepilotBridge'] && disk['pagepilotBridge'].token === 'tk']);

  // 4) 清除后重启应回到 null
  delete disk['pagepilotBridge'];
  api.reset();
  const cleared = await api.loadBridgeStore();
  results.push(['清除后重启为 null', cleared === null]);

  let bad = 0;
  for (const [name, ok] of results) {
    if (!ok) bad++;
    console.log('  ' + (ok ? '✅' : '❌') + ' ' + name);
  }
  console.log(bad ? '\n' + bad + ' 项失败' : '\n🎉 桥配置持久化测试通过');
  process.exit(bad ? 1 : 0);
})();
