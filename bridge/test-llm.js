// /api/llm 与规则生成契约回归：用本地 mock 模型服务，不依赖外网与真实 Key
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const ROOT = path.join(__dirname, '..');
const llm = require(path.join(ROOT, 'bridge/llm.js'));

const results = [];
const ck = (n, ok, d) => { results.push(ok); console.log((ok ? '  ✅ ' : '  ❌ ') + n.padEnd(38) + String(d || '').slice(0, 44)); };
const post = (port, p, obj) => new Promise((resolve) => {
  const body = JSON.stringify(obj);
  const q = http.request({ host: '127.0.0.1', port, method: 'POST', path: p, headers: { 'Content-Type': 'application/json' } }, (r) => {
    let d = '';
    r.on('data', (c) => (d += c));
    r.on('end', () => { let j = null; try { j = JSON.parse(d); } catch (e) {} resolve({ code: r.statusCode, json: j, raw: d }); });
  });
  q.on('error', (e) => resolve({ code: 0, json: { error: e.message } }));
  q.end(body);
});

(async () => {
  // ---------- mock 上游 ----------
  let mode = 'good';
  const mock = http.createServer((req, res) => {
    let b = '';
    req.on('data', (c) => (b += c));
    req.on('end', () => {
      const reply = (obj) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
      if (mode === 'good') {
        reply({
          model: 'mock-1',
          usage: { total_tokens: 42 },
          choices: [{ message: { content: JSON.stringify({
            strategy: 'rows',
            selector: '#grid tbody tr',
            confidence: 'high',
            notes: '',
          }) } }],
        });
      } else if (mode === 'fenced') {
        // 前后带解释与代码围栏：必须能抽出 JSON
        reply({ choices: [{ message: { content: '结果如下：\n```json\n{"strategy":"rows","selector":"table tr"}\n```' } }] });
      } else if (mode === 'badshape') {
        reply({ choices: [{ message: { content: JSON.stringify({ strategy: 'page_drive', selector: 'tr' }) } }] });
      } else if (mode === 'garbage') {
        reply({ choices: [{ message: { content: '抱歉，我无法完成。' } }] });
      } else if (mode === '500') {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end('{"error":"boom"}');
      }
    });
  });
  await new Promise((r) => mock.listen(48051, '127.0.0.1', r));

  const bridge = require(path.join(ROOT, 'bridge/bridge.js'));
  const base = JSON.parse(fs.readFileSync(path.join(ROOT, 'config/settings.example.json'), 'utf8'));
  const settings = Object.assign({}, base, {
    port: 48052,
    llm: { endpoint: 'http://127.0.0.1:48051/v1/chat/completions', model: 'mock-1', keyEnv: 'PP_LLM_TEST_KEY', timeoutMs: 5000 },
    rulesPath: path.join(os.tmpdir(), 'pp-llm-rules.json'),
    hotPath: path.join(os.tmpdir(), 'pp-llm-hot.json'),
    resultOut: path.join(os.tmpdir(), 'pp-llm-result.json'),
  });
  fs.writeFileSync(settings.rulesPath, '{}', 'utf8');
  const server = bridge.startHttp(settings, bridge.createStore());
  await new Promise((r) => setTimeout(r, 300));
  const q = '/api/llm?token=' + encodeURIComponent(settings.token);

  // 1) 无 Key → 503 NO_KEY（且错误信息不泄露 Key）
  delete process.env.PP_LLM_TEST_KEY;
  {
    const r = await post(settings.port, q, { mode: 'rule', context: { url: 'https://a.com', request: '取列表' } });
    ck('无 Key 返回 503 + NO_KEY', r.code === 503 && r.json && r.json.code === 'NO_KEY', r.code + ' ' + (r.json && r.json.code));
  }

  process.env.PP_LLM_TEST_KEY = 'sk-test-not-real';
  // 2) 正常路径
  mode = 'good';
  {
    const r = await post(settings.port, q, { mode: 'rule', context: { url: 'https://a.com', request: '取列表' } });
    ck('正常返回结构化规则', r.code === 200 && r.json && r.json.ok && r.json.rule.selector === '#grid tbody tr', r.code);
    ck('回传 model 与 usage', r.json && r.json.model === 'mock-1' && r.json.usage && r.json.usage.total_tokens === 42);
  }

  // 3) 模型加了代码围栏/解释文字 → 仍能解析
  mode = 'fenced';
  {
    const r = await post(settings.port, q, { mode: 'rule', context: {} });
    ck('容忍代码围栏与前后文字', r.code === 200 && r.json.rule.selector === 'table tr', r.code);
  }

  // 4) 结构不合规 → 422 并给出原因
  mode = 'badshape';
  {
    const r = await post(settings.port, q, { mode: 'rule', context: {} });
    ck('结构不合规返回 422', r.code === 422 && /page_drive/.test(JSON.stringify(r.json.details)), r.code);
  }

  // 5) 非 JSON 输出 → 502 BAD_JSON
  mode = 'garbage';
  {
    const r = await post(settings.port, q, { mode: 'rule', context: {} });
    ck('非 JSON 输出返回 502', r.code === 502 && r.json.code === 'BAD_JSON', r.code + ' ' + (r.json && r.json.code));
  }

  // 6) 上游 5xx → 502 且不回传 Key
  mode = '500';
  {
    const r = await post(settings.port, q, { mode: 'rule', context: {} });
    const leak = /sk-test-not-real/.test(r.raw);
    ck('上游错误映射为 502', r.code === 502, r.code);
    ck('错误信息不含 Key', !leak, leak ? '泄露！' : '干净');
  }

  // 7) 鉴权：无 token → 401
  {
    const r = await post(settings.port, '/api/llm', { mode: 'rule', context: {} });
    ck('缺 token 返回 401', r.code === 401, r.code);
  }

  // 8) raw 模式参数校验
  {
    const r = await post(settings.port, q, { mode: 'raw', messages: [] });
    ck('raw 空 messages 返回 400', r.code === 400, r.code);
  }

  // 9) 结构校验函数单测
  {
    const v1 = llm.validateRuleShape({ strategy: 'rows', selector: 'tr' });
    const v2 = llm.validateRuleShape({ strategy: 'page_drive', extract: { rowSelector: 'tr', fields: [{ name: 'a', selector: 'td' }], keyField: 'b' } });
    const v3 = llm.validateRuleShape({ strategy: 'rows', extract: { rowSelector: 'tr' } });
    ck('rows 合法', v1.ok);
    ck('keyField 不在 fields 时告警', v2.ok && v2.warnings.length === 1, JSON.stringify(v2.warnings || []).slice(0, 30));
    ck('rows 带 extract 时提示被忽略', v3.warnings.length === 1);
  }

  try { server.close(); } catch (e) {}
  try { mock.close(); } catch (e) {}
  const bad = results.filter((x) => !x).length;
  console.log(bad ? '\n' + bad + ' 项失败' : '\n🎉 LLM 转发与规则契约回归通过');
  process.exit(bad ? 1 : 0);
})();
