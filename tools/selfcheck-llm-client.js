// llm-client 回归：provider 选择顺序、失败降级、Key 不外泄
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const http = require('http');

const ROOT = path.join(__dirname, '..');
const src = fs.readFileSync(path.join(ROOT, 'extension/llm-client.js'), 'utf8');

const results = [];
const ck = (n, ok, d) => { results.push(ok); console.log((ok ? '  ✅ ' : '  ❌ ') + n.padEnd(38) + String(d || '').slice(0, 46)); };

function makeCtx(opts) {
  const o = opts || {};
  const calls = [];
  const sandbox = {
    chrome: {
      runtime: {
        sendMessage: (msg, cb) => cb(o.bridge === false ? {} : { url: 'http://127.0.0.1:48061', token: 'tok' }),
      },
    },
    fetch: async (url, init) => {
      calls.push({ url, body: init && init.body, headers: (init && init.headers) || {} });
      if (o.bridgeFails) return { ok: false, status: 503, json: async () => ({ ok: false, code: 'NO_KEY', error: '未找到环境变量' }) };
      return { ok: true, status: 200, json: async () => ({ ok: true, rule: { strategy: 'rows', selector: 'tr' }, model: 'mock' }) };
    },
    console,
    JSON,
    Promise,
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(src, sandbox);
  return { sandbox, calls };
}

(async () => {
  // 1) 默认走 bridge
  {
    const { sandbox, calls } = makeCtx({});
    const out = await sandbox.PPLLM.generateRule({ url: 'https://a.com', request: '取列表' });
    ck('默认 provider 是 bridge', out.provider === 'bridge', out.provider);
    ck('请求打到 /api/llm 且带 token', /\/api\/llm\?token=tok$/.test(calls[0].url), calls[0].url.slice(-24));
    ck('请求体含 mode=rule 与 context', /"mode":"rule"/.test(calls[0].body) && /"request"/.test(calls[0].body));
  }

  // 2) bridge 失败 → 无其它 provider 时报聚合错误
  {
    const { sandbox } = makeCtx({ bridgeFails: true });
    let err = null;
    try {
      await sandbox.PPLLM.generateRule({});
    } catch (e) {
      err = e;
    }
    ck('bridge 失败时抛出 NO_PROVIDER', err && err.code === 'NO_PROVIDER', err && err.code);
    ck('错误信息包含 bridge 原因', err && /bridge:/.test(err.message), (err && err.message || '').slice(0, 40));
  }

  // 3) 无桥配置 + 无 builtin + 无 key → 直接失败，不静默
  {
    const { sandbox } = makeCtx({ bridge: false });
    let err = null;
    try {
      await sandbox.PPLLM.generateRule({});
    } catch (e) {
      err = e;
    }
    ck('无任何通道时明确报错', err && /所有模型通道均不可用/.test(err.message), (err && err.message || '').slice(0, 20));
  }

  // 4) direct provider：仅内存持 Key，可随时置空
  {
    const { sandbox } = makeCtx({ bridge: false });
    ck('初始无 direct key', sandbox.PPLLM.hasDirectKey() === false);
    sandbox.PPLLM.setDirectKey('sk-temp');
    ck('设置后可读', sandbox.PPLLM.hasDirectKey() === true);
    sandbox.PPLLM.setDirectKey('');
    ck('可清空', sandbox.PPLLM.hasDirectKey() === false);
  }

  // 5) provider 顺序固定为 bridge → builtin → direct
  {
    const { sandbox } = makeCtx({});
    const names = sandbox.PPLLM.providers();
    ck('provider 顺序安全优先', names.join('>') === 'bridge>builtin>direct', names.join('>'));
  }

  // 6) 源码不含写入 storage 的 Key 逻辑（避免以后手滑）
  {
    const leakStorage = /storage\.(local|sync)[\s\S]{0,80}(Key|key)/.test(src);
    const leakLog = /console\.(log|info)\([^)]*(Key|key)/.test(src);
    ck('不把 Key 写入 storage', !leakStorage);
    ck('不把 Key 打印到 console', !leakLog);
  }

  const bad = results.filter((x) => !x).length;
  console.log(bad ? '\n' + bad + ' 项失败' : '\n🎉 llm-client 回归通过');
  process.exit(bad ? 1 : 0);
})();
