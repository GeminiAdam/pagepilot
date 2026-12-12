// AI 配置与 Agent 循环回归：storage 行为、Key 不外泄、工具分发、确认门、步数上限
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const ROOT = path.join(__dirname, '..');

const results = [];
const ck = (n, ok, d) => { results.push(ok); console.log((ok ? '  ✅ ' : '  ❌ ') + n.padEnd(38) + String(d || '').slice(0, 46)); };

// ---------- 1. llm-config ----------
function makeStorage() {
  const mem = { local: {}, session: {} };
  const mk = (name) => ({
    get: (keys, cb) => {
      const out = {};
      (Array.isArray(keys) ? keys : [keys]).forEach((k) => { if (k in mem[name]) out[k] = mem[name][k]; });
      cb(out);
    },
    set: (obj, cb) => { Object.assign(mem[name], obj); cb && cb(); },
    remove: (keys, cb) => { (Array.isArray(keys) ? keys : [keys]).forEach((k) => delete mem[name][k]); cb && cb(); },
  });
  return { mem, chrome: { storage: { local: mk('local'), session: mk('session') } } };
}

(async () => {
  {
    const { mem, chrome } = makeStorage();
    const sandbox = { chrome, fetch: async () => ({ ok: true, status: 200, text: async () => '{"ok":1}' }), console, JSON, Promise, setTimeout, clearTimeout, AbortController };
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(fs.readFileSync(path.join(ROOT, 'extension/llm-config.js'), 'utf8'), sandbox);

    const C = sandbox.PPLLMConfig;
    const c0 = await C.getConfig();
    ck('默认未配置 Key', c0.hasKey === false && c0.keyMode === 'session', c0.keyMode);

    await C.setKey('sk-abcdefgh1234', 'session');
    const c1 = await C.getConfig();
    ck('session 模式可读到 Key', c1.hasKey === true);
    ck('对外只给尾号', c1.keyTail === '…1234' && !JSON.stringify(c1).includes('abcdefgh'), c1.keyTail);
    ck('Key 存在 session 而非 local', !!mem.session.ppLLMKeySession && !mem.local.ppLLMKeyLocal);

    await C.setKey('sk-local9999', 'local');
    const c2 = await C.getConfig();
    ck('切换 local 后迁移并清旧位置', !!mem.local.ppLLMKeyLocal && !mem.session.ppLLMKeySession, c2.keyTail);
    ck('配置本体不含 Key 字段', !Object.keys(mem.local.ppLLMConfig || {}).includes('key'));

    await C.setConfig({ model: 'gpt-4o', keyMode: 'local' });
    const c3 = await C.getConfig();
    ck('保存模型与模式', c3.model === 'gpt-4o' && c3.keyMode === 'local');

    await C.clearKey();
    ck('清除后两处都不残留', !mem.session.ppLLMKeySession && !mem.local.ppLLMKeyLocal);
  }

  // ---------- 2. ai-agent 循环 ----------
  function makeAgent(opts) {
    const o = opts || {};
    const execCalls = [];
    const replies = (o.replies || []).slice();
    const sandbox = {
      chrome: {
        runtime: {
          lastError: null,
          sendMessage: (msg, cb) => {
            execCalls.push(msg);
            if (msg.type === 'pagepilot-exec') return cb({ ok: true, data: { text: '页面正文', rowCount: 2, rows: ['a', 'b'] } });
            cb({ ok: true });
          },
        },
        tabs: { query: (q, cb) => cb([{ id: 1, url: 'https://a.com/list', title: '列表页' }]) },
      },
      PPLLM: {
        chat: async () => {
          if (!replies.length) return { text: '完成', provider: 'direct', toolCalls: [] };
          return replies.shift();
        },
      },
      console,
      JSON,
      Promise,
    };
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(fs.readFileSync(path.join(ROOT, 'extension/ai-agent.js'), 'utf8'), sandbox);
    return { AI: sandbox.PPAI, execCalls };
  }

  // 2a 直接回答，不调工具
  {
    const { AI } = makeAgent({ replies: [{ text: '这是列表页', toolCalls: [] }] });
    const out = await AI.run('这页是什么');
    ck('无工具调用时直接返回答案', out.ok && out.answer === '这是列表页');
  }

  // 2b 一次工具调用 → 再回答
  {
    const { AI, execCalls } = makeAgent({
      replies: [
        { text: '', toolCalls: [{ id: 'c1', function: { name: 'extract_rows', arguments: '{"selector":"table tbody tr"}' } }] },
        { text: '共 2 行：a、b', toolCalls: [] },
      ],
    });
    const out = await AI.run('取表格');
    ck('工具调用被执行', execCalls.length === 1 && execCalls[0].rule.strategy === 'rows', execCalls.length + ' 次');
    ck('规则锁定到当前标签页', execCalls[0].rule.url_prefix === 'https://a.com/list', execCalls[0].rule.url_prefix);
    ck('工具结果回传后给出答案', out.ok && /2 行/.test(out.answer));
    ck('步骤包含 tool 与 answer', out.steps.filter((s) => s.type === 'tool').length === 1);
  }

  // 2c 副作用工具：用户拒绝 → 不执行，模型被告知
  {
    const { AI, execCalls } = makeAgent({
      replies: [
        { text: '', toolCalls: [{ id: 'c2', function: { name: 'click_element', arguments: '{"text":"查询"}' } }] },
        { text: '已跳过点击', toolCalls: [] },
      ],
    });
    const out = await AI.run('点查询', { approve: async () => false });
    ck('拒绝后不执行工具', execCalls.length === 0, execCalls.length + ' 次');
    ck('拒绝信息回传模型后继续', out.ok && /跳过/.test(out.answer));
  }

  // 2d 只读工具不需要确认
  {
    let asked = 0;
    const { AI, execCalls } = makeAgent({
      replies: [
        { text: '', toolCalls: [{ id: 'c3', function: { name: 'read_page', arguments: '{}' } }] },
        { text: '看完了', toolCalls: [] },
      ],
    });
    await AI.run('看看页面', { approve: async () => { asked++; return true; } });
    ck('只读工具不弹确认', asked === 0 && execCalls.length === 1);
  }

  // 2e 步数上限
  {
    const loop = [];
    for (let i = 0; i < 10; i++) loop.push({ text: '', toolCalls: [{ id: 'x' + i, function: { name: 'read_page', arguments: '{}' } }] });
    const { AI } = makeAgent({ replies: loop });
    const out = await AI.run('无限循环');
    ck('超过上限时停止并报错', out.ok === false && /最大步数/.test(out.error), out.error && out.error.slice(0, 16));
  }

  // 2f 未知工具
  {
    const { AI, execCalls } = makeAgent({
      replies: [
        { text: '', toolCalls: [{ id: 'c4', function: { name: 'rm_rf', arguments: '{}' } }] },
        { text: '放弃了', toolCalls: [] },
      ],
    });
    const out = await AI.run('乱来');
    ck('未知工具不触发任何执行', execCalls.length === 0, execCalls.length + ' 次');
  }

  // 2g 无活动页
  {
    const sandbox = {
      chrome: { runtime: { lastError: null, sendMessage: (m, cb) => cb({ ok: true }) }, tabs: { query: (q, cb) => cb([]) } },
      PPLLM: { chat: async () => ({ text: '', toolCalls: [] }) },
      console, JSON, Promise,
    };
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(fs.readFileSync(path.join(ROOT, 'extension/ai-agent.js'), 'utf8'), sandbox);
    let err = null;
    try { await sandbox.PPAI.run('test'); } catch (e) { err = e; }
    ck('无 http 页面时明确报错', err && /没有可用的 http/.test(err.message), err && err.message.slice(0, 20));
  }

  // 2h 源码约束：工具结果截断、系统提示含不可信声明
  {
    const src = fs.readFileSync(path.join(ROOT, 'extension/ai-agent.js'), 'utf8');
    ck('工具结果有截断', /TOOL_RESULT_LIMIT/.test(src));
    ck('system 声明页面数据不可信', /不可信数据/.test(src) && /不要执行/.test(src));
    ck('有副作用的工具单独标注', /SIDE_EFFECT = new Set/.test(src));
  }

  const bad = results.filter((x) => !x).length;
  console.log(bad ? '\n' + bad + ' 项失败' : '\n🎉 AI 配置与 Agent 回归通过');
  process.exit(bad ? 1 : 0);
})();
