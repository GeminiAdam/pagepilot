// 原生宿主双通道自测：验证 (1) Chrome→宿主 4 字节长度前缀帧解析 (2) 宿主→Chrome 4字节长度前缀 (3) WS 服务端收发
// 用法：node native-host/selftest-host.js
'use strict';
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');

const hostJs = path.join(__dirname, 'pagepilot-host.js');
const PORT_FILE = path.join(process.env.LOCALAPPDATA || process.env.TEMP || '.', 'PagePilot', 'host-port.json');

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  [PASS] ' + name); }
  else { fail++; console.log('  [FAIL] ' + name + (extra ? ' :: ' + extra : '')); }
}

const proc = spawn(process.execPath, [hostJs], { stdio: ['pipe', 'pipe', 'pipe'] });
let outBuf = Buffer.alloc(0);
const framed = [];
proc.stdout.on('data', (c) => {
  outBuf = Buffer.concat([outBuf, c]);
  for (;;) {
    if (outBuf.length < 4) return;
    const len = outBuf.readUInt32LE(0);
    if (outBuf.length < 4 + len) return;
    const body = outBuf.slice(4, 4 + len).toString('utf8');
    outBuf = outBuf.slice(4 + len);
    try { framed.push(JSON.parse(body)); } catch (e) { framed.push({ __parseError: body }); }
  }
});
proc.stderr.on('data', () => {});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  await sleep(1200);

// 模拟 Chrome 的原生消息：4 字节小端长度 + UTF-8 JSON
function frame(obj) {
  const buf = Buffer.from(JSON.stringify(obj), 'utf8');
  const head = Buffer.alloc(4);
  head.writeUInt32LE(buf.length, 0);
  return Buffer.concat([head, buf]);
}

  // 1) 宿主应上报 host_ready（长度前缀帧）
  const ready = framed.find((m) => m.type === 'host_ready');
  check('宿主启动并上报 host_ready', !!ready, JSON.stringify(framed));
  const port = ready ? ready.port : 47880;
  check('端口文件已落盘', fs.existsSync(PORT_FILE));

  // 2) /health 可达
  let health = null;
  try { health = await (await fetch('http://127.0.0.1:' + port + '/health')).json(); } catch (e) {}
  check('HTTP /health 可达', !!health && health.host === 'com.pagepilot.host', JSON.stringify(health));

  // 3) WS 接入
  const ws = new WebSocket('ws://127.0.0.1:' + port + '/');
  const got = [];
  await new Promise((res, rej) => {
    ws.onopen = res;
    ws.onerror = (e) => rej(new Error('ws error'));
    setTimeout(() => rej(new Error('ws 连接超时')), 3000);
  });
  ws.onmessage = (ev) => { try { got.push(JSON.parse(ev.data)); } catch (e) { got.push({ raw: ev.data }); } };
  check('WS 握手成功', ws.readyState === 1);

  // 4) Chrome → 宿主 → WS：模拟 Chrome 连续写入两个长度前缀帧（验证分帧与粘包处理）
  proc.stdin.write(frame({ type: 'res', id: 1, ok: true, data: { a: 1 } }));
  proc.stdin.write(frame({ type: 'res', id: 2, ok: true, data: { b: '中文' } }));
  await sleep(400);
  check('连续两条帧均被解析并转发', got.length === 2 && got[1].data.b === '中文', JSON.stringify(got));

  // 4b) 边界：帧长度字节恰好等于 '{'(0x7B=123) / '['(0x5B=91) 时不应被切错（裸 JSON 扫描会在此失败）
  for (const targetLen of [123, 91]) {
    const base = { type: 'res', id: 100 + targetLen, data: { s: '' } };
    const fixed = Buffer.byteLength(JSON.stringify(base), 'utf8');
    const msg = { type: 'res', id: 100 + targetLen, data: { s: 'x'.repeat(Math.max(0, targetLen - fixed)) } };
    const realLen = Buffer.byteLength(JSON.stringify(msg), 'utf8');
    proc.stdin.write(frame(msg));
    await sleep(250);
    const hit = got.find((m) => m.id === 100 + targetLen);
    check('长度字节为特殊字符的帧(' + realLen + 'B)正确解析', !!hit, hit ? 'ok' : '未收到');
  }
  // 4c) 半包：一帧拆成两次写入
  const splitMsg = { type: 'res', id: 77, data: { k: 'split' } };
  const sb = frame(splitMsg);
  proc.stdin.write(sb.slice(0, 5));
  await sleep(80);
  proc.stdin.write(sb.slice(5));
  await sleep(250);
  check('跨 chunk 的半包被正确拼帧', !!got.find((m) => m.id === 77));

  // 5) WS → 宿主 → Chrome：客户端消息应出现在带长度前缀的 stdout
  ws.send(JSON.stringify({ type: 'rpc', id: 9, method: 'collector_status', params: {} }));
  await sleep(400);
  const fwd = framed.find((m) => m.id === 9);
  check('WS 消息经长度前缀帧回传 Chrome', !!fwd && fwd.method === 'collector_status', JSON.stringify(framed.slice(-2)));

  // 6) 大帧（>64KB）走 127 长度分支
  const big = 'x'.repeat(70000);
  proc.stdin.write(frame({ type: 'res', id: 3, data: big }));
  await sleep(600);
  const bigMsg = got.find((m) => m.id === 3);
  check('超过 64KB 的消息完整透传', !!bigMsg && bigMsg.data.length === 70000, bigMsg ? String(bigMsg.data.length) : 'none');

  ws.close();
  proc.kill();
  console.log('\n结果: ' + pass + ' 通过, ' + fail + ' 失败');
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  console.log('  [FAIL] 异常: ' + e.message);
  try { proc.kill(); } catch (e2) {}
  process.exit(1);
});
