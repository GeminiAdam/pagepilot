#!/usr/bin/env node
// ============================================================
// PagePilot 调用客户端（Node 22+，零依赖）
// ------------------------------------------------------------
// 适用于 B 通道（Native Messaging，宿主由 Chrome 自动拉起，推荐）
// 与 D 通道（桥 /api/rpc 的可选替代：桥也提供 WS？否 —— 桥走 HTTP，本客户端只管 WS）
//
// 用法：
//   const pp = await connect();                  // 自动发现宿主端口
//   await pp.call('collector_status', {});
//   await pp.call('collector_collect', { url:'https://example.com', strategy:'snapshot' });
//   await pp.close();
//
// CLI：
//   node pagepilot-client.mjs status
//   node pagepilot-client.mjs rules
//   node pagepilot-client.mjs collect --url https://example.com --strategy snapshot
//   node pagepilot-client.mjs collect --rule jd-series-page-drive --timeout 120
// ============================================================
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { pathToFileURL } from 'node:url';

const PORT_FILE = path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'PagePilot', 'host-port.json');

function candidatePorts() {
  const list = [];
  try {
    const j = JSON.parse(fs.readFileSync(PORT_FILE, 'utf8'));
    if (j && j.port) list.push(Number(j.port));
  } catch (e) {}
  for (let p = 47880; p <= 47899; p++) if (!list.includes(p)) list.push(p);
  return list;
}

async function probe(port) {
  try {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 400);
    const r = await fetch('http://127.0.0.1:' + port + '/health', { signal: ctl.signal });
    clearTimeout(t);
    if (!r.ok) return null;
    const d = await r.json();
    return d && d.host === 'com.pagepilot.host' ? d : null;
  } catch (e) {
    return null;
  }
}

export async function discover() {
  for (const p of candidatePorts()) {
    const h = await probe(p);
    if (h) return { port: p, info: h };
  }
  throw new Error('未发现 PagePilot 宿主。请确认：1) 已运行 native-host/install-host.ps1；2) 扩展已切到 native 模式；3) 浏览器已打开');
}

export async function connect(opts = {}) {
  let port = opts.port;
  if (!port) port = (await discover()).port;

  const ws = new WebSocket('ws://127.0.0.1:' + port + '/');
  await new Promise((res, rej) => {
    const t = setTimeout(() => rej(new Error('WS 连接超时: ' + port)), opts.connectTimeout || 4000);
    ws.onopen = () => { clearTimeout(t); res(); };
    ws.onerror = () => { clearTimeout(t); rej(new Error('WS 连接失败: ' + port)); };
  });

  const pending = new Map();
  let seq = 0;
  let hello = null;

  ws.onmessage = (ev) => {
    let msg = null;
    try { msg = JSON.parse(ev.data); } catch (e) { return; }
    if (msg.type === 'hello') { hello = msg; return; }
    if (msg.type === 'ping') { ws.send(JSON.stringify({ type: 'pong', t: msg.t })); return; }
    if (msg.type === 'pong') return;
    const key = msg.id != null ? String(msg.id) : (msg.type === 'res' ? String(msg.id) : null);
    if (key != null && pending.has(key)) {
      const p = pending.get(key);
      pending.delete(key);
      clearTimeout(p.timer);
      p.resolve(msg);
    }
  };

  ws.onclose = () => {
    for (const [, p] of pending) { clearTimeout(p.timer); p.reject(new Error('连接已关闭')); }
    pending.clear();
  };

  function call(method, params = {}, timeoutSec = 60) {
    const id = ++seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(String(id));
        reject(new Error('调用超时: ' + method));
      }, Math.max(1, timeoutSec) * 1000);
      pending.set(String(id), { resolve: (m) => (m.ok ? resolve(m.data) : reject(new Error((m.error && m.error.message) || '调用失败'))), reject, timer });
      ws.send(JSON.stringify({ type: 'rpc', id, method, params }));
    });
  }

  // 等 hello（扩展在连接后主动发；宿主就绪时会带 host_ready）
  await new Promise((r) => setTimeout(r, 150));

  return {
    port,
    hello: () => hello,
    call,
    close: () => ws.close(),
    raw: ws,
  };
}

// ---------------- CLI ----------------
// 入口判断：必须用 pathToFileURL（Windows 下手工拼 file:// 会少一个斜杠，导致 CLI 永不执行）
const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const [cmd, ...rest] = process.argv.slice(2);
  const args = {};
  for (let i = 0; i < rest.length; i += 2) {
    const k = String(rest[i]).replace(/^--/, '');
    if (k) args[k] = rest[i + 1];
  }
  (async () => {
    const pp = await connect();
    let out;
    if (cmd === 'status' || !cmd) out = await pp.call('collector_status', {});
    else if (cmd === 'rules') out = await pp.call('collector_list_rules', {});
    else if (cmd === 'scripts') out = await pp.call('collector_scripts_list', {});
    else if (cmd === 'collect') {
      const p = { timeout_sec: Number(args.timeout) || 60 };
      if (args.rule) p.rule_id = args.rule;
      if (args.url) p.url = args.url;
      if (args.strategy) p.strategy = args.strategy;
      if (args.params) p.params = JSON.parse(args.params);
      out = await pp.call('collector_collect', p, Number(args.timeout) || 90);
    } else if (cmd === 'cookies') out = await pp.call('collector_get_cookies', { domain: args.domain || '' });
    else { console.error('未知命令: ' + cmd); process.exit(2); }
    console.log(JSON.stringify(out, null, 2));
    pp.close();
  })().catch((e) => { console.error('[pagepilot] ' + e.message); process.exit(1); });
}
