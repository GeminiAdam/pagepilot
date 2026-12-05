#!/usr/bin/env node
// ============================================================
// PagePilot 原生消息宿主（Native Messaging Host）
// ------------------------------------------------------------
// 作用：让"纯浏览器插件"能被 agent / 任意脚本调用，而不需要用户手动
//       启动守护进程。Chrome 在扩展调用 connectNative() 时自动拉起本进程，
//       浏览器关闭或扩展断连时自动退出 —— 常驻与否交给 Chrome 管。
//
// 拓扑：
//   agent/脚本  ──WS(127.0.0.1:47880)──▶  本宿主  ──stdio(native msg)──▶  扩展 SW
//                                            ▲                                │
//                                            └────────── 结果回传 ────────────┘
//
// 帧格式（Chrome 规定，两边不对称，务必注意）：
//   宿主 → Chrome：4 字节小端无符号长度 + UTF-8 JSON
//   Chrome → 宿主：裸 JSON 对象连续拼接，无长度前缀、无换行
//
// 依赖：纯 Node 内置模块（fs/net/http/crypto），无需 npm install。
// 本文件同时实现了一个最小 WebSocket 服务端（握手 + 文本帧 + 分片 + ping/pong），
// 避免为单一依赖引入 ws 包。
// ============================================================
'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');

const HOST_NAME = 'com.pagepilot.host';
const PORT_BASE = Number(process.env.PP_HOST_PORT) || 47880;
const PORT_MAX = PORT_BASE + 19;
const LOG_FILE = path.join(process.env.LOCALAPPDATA || process.env.TEMP || '.', 'PagePilot', 'host.log');
const PORT_FILE = path.join(process.env.LOCALAPPDATA || process.env.TEMP || '.', 'PagePilot', 'host-port.json');

const LOG_MAX = 1.5 * 1024 * 1024; // 超过 1.5MB 滚动，避免长期运行把日志撑大

function rotateLogIfNeeded() {
  try {
    const st = fs.statSync(LOG_FILE);
    if (st.size <= LOG_MAX) return;
    const keep = fs.readFileSync(LOG_FILE);
    // 只保留尾部约 256KB，保证还能看到最近的异常上下文。
    // 按字节切会把 UTF-8 多字节字符劈开，日志首行出现乱码——这里对齐到下一行开头。
    let cut = Math.max(0, keep.length - 256 * 1024);
    const nl = keep.indexOf(0x0a, cut);
    if (nl >= 0) cut = nl + 1;
    fs.writeFileSync(LOG_FILE, keep.slice(cut));
  } catch (e) {
    // 文件不存在或读取失败：无需处理
  }
}

function log(msg) {
  const line = '[' + new Date().toISOString() + '] ' + msg;
  try {
    fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true });
    rotateLogIfNeeded();
    fs.appendFileSync(LOG_FILE, line + '\n');
  } catch (e) {}
  // stderr 会被 Chrome 收集到扩展的 native messaging 错误日志里，便于排障
  try { process.stderr.write(line + '\n'); } catch (e) {}
}

// ---------------- 1. 宿主 → Chrome：长度前缀写 stdout ----------------
// Chrome 对「宿主→扩展」单条消息的上限是 1MB。超限时 Chrome 会直接断开端口，
// 表现为整条 native 通道失效（用户看到"通道断开"，且不会自愈）。
// 这里提前拦截：超限改为回一个带 id 的错误信封，让调用方拿到明确原因。
const MAX_TO_CHROME = 900 * 1024;

function toChrome(obj) {
  let json;
  try { json = JSON.stringify(obj); } catch (e) { return; }
  let buf = Buffer.from(json, 'utf8');
  if (buf.length > MAX_TO_CHROME) {
    const envelope = {
      id: obj && obj.id !== undefined ? obj.id : null,
      ok: false,
      error: { message: '响应超过原生消息上限（1MB），已阻止发送；大结果请改用 bridge/ws 通道' },
    };
    log('toChrome 超限：原 ' + buf.length + ' 字节 > ' + MAX_TO_CHROME + '，改为错误信封');
    buf = Buffer.from(JSON.stringify(envelope), 'utf8');
  }
  const head = Buffer.alloc(4);
  head.writeUInt32LE(buf.length, 0);
  try { process.stdout.write(Buffer.concat([head, buf])); } catch (e) {}
}

// ---------------- 2. Chrome -> 宿主：4 字节长度前缀帧（协议规定，两个方向都带） ----------------
// Chrome 原生消息在两端都是「4 字节原生序长度 + UTF-8 JSON」。早期实现按裸 JSON 扫描括号边界，
// 当长度字节恰好是 { [ " } ]（0x7B/0x5B/0x22/0x7D/0x5D，如长度 123、91、34）时会从长度字节开始计深度，
// 导致该条消息被切错丢弃（约 2%~4% 概率）。此处改为严格按长度前缀分帧。
// 本协议消息都是小指令；单帧超过 8MB 基本可判定是流错位，直接丢弃缓冲区重新同步
const MAX_FRAME = 8 * 1024 * 1024;
let pending = Buffer.alloc(0);

function drainStdin() {
  for (;;) {
    if (pending.length < 4) return;
    const len = pending.readUInt32LE(0);
    if (len <= 0 || len > MAX_FRAME) {
      log("帧长度异常(" + len + ")，丢弃缓冲区等待重新同步");
      pending = Buffer.alloc(0);
      return;
    }
    if (pending.length < 4 + len) return; // 半包，等后续 chunk
    const payload = pending.slice(4, 4 + len).toString("utf8");
    pending = pending.slice(4 + len);
    let msg = null;
    try { msg = JSON.parse(payload); } catch (e) { log("stdin 解析失败: " + e.message); continue; }
    onExtensionMessage(msg);
  }
}

process.stdin.on('data', (chunk) => {
  pending = Buffer.concat([pending, chunk]);
  drainStdin();
});
process.stdin.on('end', () => { log('Chrome 关闭了原生消息管道，宿主退出'); shutdown(0); });
process.stdin.on('error', (e) => { log('stdin 错误: ' + e.message); shutdown(1); });

// ---------------- 3. 扩展消息 → 广播给所有 WS 客户端 ----------------
const clients = new Set();

function onExtensionMessage(msg) {
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'hello') {
    log('扩展握手: ' + (msg.ext || '') + ' v' + (msg.version || ''));
  }
  broadcast(msg);
}

function broadcast(obj) {
  const txt = JSON.stringify(obj);
  for (const c of clients) wsSendText(c, txt);
}

// ---------------- 4. 最小 WebSocket 服务端 ----------------
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function acceptKey(key) {
  return crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
}

function wsEncode(str) {
  const payload = Buffer.from(str, 'utf8');
  const len = payload.length;
  let head;
  if (len < 126) {
    head = Buffer.alloc(2);
    head[1] = len;
  } else if (len < 65536) {
    head = Buffer.alloc(4);
    head[1] = 126;
    head.writeUInt16BE(len, 2);
  } else {
    head = Buffer.alloc(10);
    head[1] = 127;
    head.writeBigUInt64BE(BigInt(len), 2);
  }
  head[0] = 0x81; // FIN + text
  return Buffer.concat([head, payload]);
}

function wsSendText(client, txt) {
  if (!client || client.destroyed) return;
  try { client.write(wsEncode(txt)); } catch (e) {}
}

function wsControl(client, opcode, payload) {
  const body = payload || Buffer.alloc(0);
  const head = Buffer.from([0x80 | opcode, body.length]);
  try { client.write(Buffer.concat([head, body])); } catch (e) {}
}

// 单个连接的帧解析（含分片累积）
function attachFrameParser(socket, onText) {
  let acc = Buffer.alloc(0);
  let frag = null;

  socket.on('data', (chunk) => {
    acc = Buffer.concat([acc, chunk]);
    for (;;) {
      if (acc.length < 2) return;
      const b0 = acc[0];
      const b1 = acc[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let offset = 2;

      if (len === 126) {
        if (acc.length < offset + 2) return;
        len = acc.readUInt16BE(offset);
        offset += 2;
      } else if (len === 127) {
        if (acc.length < offset + 8) return;
        len = Number(acc.readBigUInt64BE(offset));
        offset += 8;
      }
      let maskKey = null;
      if (masked) {
        if (acc.length < offset + 4) return;
        maskKey = acc.slice(offset, offset + 4);
        offset += 4;
      }
      if (acc.length < offset + len) return;

      let payload = acc.slice(offset, offset + len);
      acc = acc.slice(offset + len);

      if (maskKey) {
        const out = Buffer.allocUnsafe(payload.length);
        for (let i = 0; i < payload.length; i++) out[i] = payload[i] ^ maskKey[i & 3];
        payload = out;
      }

      if (opcode === 0x8) { // close
        wsControl(socket, 0x8);
        try { socket.end(); } catch (e) {}
        return;
      }
      if (opcode === 0x9) { wsControl(socket, 0xa, payload); continue; } // ping → pong
      if (opcode === 0xa) continue; // pong

      if (opcode === 0x1 || opcode === 0x0) { // text / continuation
        if (opcode === 0x1) frag = payload;
        else frag = frag ? Buffer.concat([frag, payload]) : payload;
        if (fin) {
          const txt = frag.toString('utf8');
          frag = null;
          onText(txt);
        }
      }
    }
  });
}

const server = http.createServer((req, res) => {
  // 便于脚本探活：GET /health 不需要 WS
  if (req.url && req.url.indexOf('/health') === 0) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      host: HOST_NAME,
      pid: process.pid,
      port: server.address() ? server.address().port : null,
      clients: clients.size,
      bridge: 'native-messaging',
      ts: Date.now(),
    }));
    return;
  }
  res.writeHead(426, { 'Content-Type': 'text/plain' });
  res.end('WebSocket only. Connect ws://127.0.0.1:<port>/');
});

server.on('upgrade', (req, socket) => {
  const key = req.headers['sec-websocket-key'];
  if (!key) { socket.destroy(); return; }
  const headers = [
    'HTTP/1.1 101 Switching Protocols',
    'Upgrade: websocket',
    'Connection: Upgrade',
    'Sec-WebSocket-Accept: ' + acceptKey(key),
    '\r\n',
  ];
  socket.write(headers.join('\r\n'));
  socket.setNoDelay(true);
  clients.add(socket);
  log('WS 客户端接入，当前 ' + clients.size + ' 个');

  attachFrameParser(socket, (txt) => {
    let msg = null;
    try { msg = JSON.parse(txt); } catch (e) { return; }
    // 客户端消息 → Chrome：必须用 4 字节长度前缀帧（Chrome 只认这个方向带前缀）
    toChrome(msg);
  });

  socket.on('close', () => {
    clients.delete(socket);
    log('WS 客户端断开，剩余 ' + clients.size + ' 个');
  });
  socket.on('error', () => { clients.delete(socket); });
});

// ---------------- 5. 监听端口（被占用则 +1 重试） ----------------
let tryPort = PORT_BASE;

function listen() {
  server.once('error', (e) => {
    if (e && e.code === 'EADDRINUSE' && tryPort < PORT_MAX) {
      tryPort++;
      listen();
      return;
    }
    log('端口监听失败: ' + (e && e.message));
    toChrome({ type: 'host_error', error: String((e && e.message) || e) });
    shutdown(1);
  });
  server.listen(tryPort, '127.0.0.1', () => {
    const port = server.address().port;
    log('宿主就绪 pid=' + process.pid + ' ws://127.0.0.1:' + port);
    try {
      fs.mkdirSync(path.dirname(PORT_FILE), { recursive: true });
      fs.writeFileSync(PORT_FILE, JSON.stringify({ host: HOST_NAME, port: port, pid: process.pid, ts: Date.now() }, null, 2));
    } catch (e) {}
    // 告诉扩展实际端口，扩展可在 collector_status 里显示给调用方
    toChrome({ type: 'host_ready', host: HOST_NAME, port: port, pid: process.pid, ts: Date.now() });
  });
}

function shutdown(code) {
  for (const c of clients) { try { c.destroy(); } catch (e) {} }
  clients.clear();
  try { server.close(); } catch (e) {}
  process.exit(code || 0);
}

process.on('SIGTERM', () => shutdown(0));
process.on('SIGINT', () => shutdown(0));
process.on('uncaughtException', (e) => log('未捕获异常: ' + (e && e.stack || e)));

listen();
