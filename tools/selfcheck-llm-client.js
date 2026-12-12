// llm-client 回归（扩展自带 AI）：direct 优先、bridge 兜底、Key 不出现在日志/存储
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const ROOT = path.join(__dirname, '..');
const src = fs.readFileSync(path.join(ROOT, 'extension/llm-client.js'), 'utf8');

const results = [];
const ck = (n, ok, d) => { results.push(ok); console.log((ok ? '  ✅ ' : '  ❌ ') + n.padEnd(38) + String(d || '').slice(0, 46)); };

function make(opts) {
  const o = opts || {};
  const calls = [];
  const sandbox = {
    PPLLMConfig: {
      getConfig: async () => ({ endpoint: 'https://api.example.com/v1/chat/completions', model: 'm1', keyMode: 'session', hasKey: !!o.hasKey, temperature: 0.2, maxTokens: 100 }),
      getKey: async () => (o.hasKey ? 'sk-test-123456' : ''),
    },
    chrome: {
      runtime: {
        sendMessage: (msg, cb) => cb(o.bridge ? { url: 'http://127.0.0.1:48071', token: 'tok' } : {}),
      },
    },
    fetch: async (url, init) => {
      calls.push({ url, body: init && init.body, headers: (init && init.headers) || {} });
      if (url.indexOf('/api/llm') >= 0) {
        if (o.bridgeFails) return { ok: false, status: 503, json: async () => ({ ok: false, code: 'NO_KEY', error: '未找到环境变量' }) };
        return { ok: true, status: 200, json: async () => ({ ok: true, text: '来自桥' }) };
      }
      if (o.directFails) return { ok: false, status: 401, text: async () => 'bad key' };
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          model: 'm1',
          usage: { total_tokens: 7 },
          choices: [{ message: { content: '来自直连', tool_calls: o.toolCalls || [] } }],
        }),
      };
    },
    console,
    JSON,
    Promise,
    AbortController,
    setTimeout,
    clearTimeout,
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(src, sandbox);
  return { LLM: sandbox.PPLLM, calls };
}

(async () => {
  // 1) 有 Key → 直连
  {
    const { LLM, calls } = make({ hasKey: true });
    const out = await LLM.chat({ messages: [{ role: 'user', content: 'hi' }] });
    ck('有 Key 时走 direct', out.provider === 'direct' && out.text === '来自直连', out.provider);
    ck('请求带 Authorization', /^Bearer sk-/.test(calls[0].headers.Authorization || ''));
    ck('请求体含 model 与 messages', /"model":"m1"/.test(calls[0].body) && /"messages"/.test(calls[0].body));
  }

  // 2) 工具调用原样带回
  {
    const { LLM } = make({ hasKey: true, toolCalls: [{ id: 't1', function: { name: 'read_page', arguments: '{}' } }] });
    const out = await LLM.chat({ messages: [], tools: [{ type: 'function', function: { name: 'read_page' } }] });
    ck('回传 toolCalls', Array.isArray(out.toolCalls) && out.toolCalls[0].function.name === 'read_page');
  }

  // 3) 无 Key → 走桥
  {
    const { LLM, calls } = make({ hasKey: false, bridge: true });
    const out = await LLM.chat({ messages: [{ role: 'user', content: 'hi' }] });
    ck('无 Key 时走 bridge', out.provider === 'bridge', out.provider);
    ck('桥请求带 token 与 raw 模式', /\/api\/llm\?token=tok$/.test(calls[0].url) && /"mode":"raw"/.test(calls[0].body));
  }

  // 4) 直连失败 → 自动降级到桥
  {
    const { LLM } = make({ hasKey: true, bridge: true, directFails: true });
    const out = await LLM.chat({ messages: [] });
    ck('直连失败后降级桥', out.provider === 'bridge', out.provider);
  }

  // 5) 全部失败 → 明确报错且聚合原因
  {
    const { LLM } = make({ hasKey: true, bridge: true, directFails: true, bridgeFails: true });
    let err = null;
    try { await LLM.chat({ messages: [] }); } catch (e) { err = e; }
    ck('全失败时抛出并聚合原因', err && /direct:/.test(err.message) && /bridge:/.test(err.message), (err && err.message || '').slice(0, 24));
  }

  // 6) providers 列表已去掉 builtin
  {
    const { LLM } = make({ hasKey: true });
    ck('provider 仅 direct/bridge', LLM.providers().join('>') === 'direct>bridge', LLM.providers().join('>'));
  }

  // 7) 源码不含把 Key 写入日志/存储
  {
    const stripped = src.replace(/PPLLMConfig/g, '');
    ck('无 Key 落入 storage', !/storage[\s\S]{0,60}(Key|key)/.test(stripped));
    ck('无 Key 打印到 console', !/console\.(log|info|warn|error)\([^)]*(Key|key)/.test(src));
  }

  const bad = results.filter((x) => !x).length;
  console.log(bad ? '\n' + bad + ' 项失败' : '\n🎉 llm-client 回归通过');
  process.exit(bad ? 1 : 0);
})();
