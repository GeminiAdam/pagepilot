// ============================================================
// 最小 WebSocket 服务端（Node 内置模块，零依赖）
// ------------------------------------------------------------
// 用途：A 通道需要"调用方做服务端、扩展拨进来"，Node 无内置 WS 服务端，
//       为避免强制 npm install ws，这里实现 RFC6455 必需子集：
//       握手（Sec-WebSocket-Accept）+ 文本帧（含 126/127 长度分支）+ 分片 + ping/pong + close。
// 不支持：扩展协商（permessage-deflate 等）——握手时不回显 Sec-WebSocket-Extensions 即可。
// ============================================================
import http from 'node:http';
import crypto from 'node:crypto';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function acceptKey(key) {
  return crypto.createHash('sha1').update(key + GUID).digest('base64');
}

function encodeText(str) {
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
  head[0] = 0x81;
  return Buffer.concat([head, payload]);
}

function controlFrame(opcode, payload) {
  const body = payload || Buffer.alloc(0);
  return Buffer.concat([Buffer.from([0x80 | opcode, body.length]), body]);
}

export function createWsServer(opts = {}) {
  const port = Number(opts.port) || 47870;
  const host = opts.host || '127.0.0.1';
  const onConnection = opts.onConnection || (() => {});
  const clients = new Set();

  const server = http.createServer((req, res) => {
    if (req.url && req.url.startsWith('/health')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ server: 'pagepilot-agent', clients: clients.size, ts: Date.now() }));
      return;
    }
    res.writeHead(426);
    res.end('WebSocket only');
  });

  server.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key'];
    if (!key) { socket.destroy(); return; }
    socket.write([
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      'Sec-WebSocket-Accept: ' + acceptKey(key),
      '\r\n',
    ].join('\r\n'));
    socket.setNoDelay(true);

    const conn = {
      socket,
      send: (obj) => {
        if (socket.destroyed) return;
        try { socket.write(encodeText(typeof obj === 'string' ? obj : JSON.stringify(obj))); } catch (e) {}
      },
      close: () => { try { socket.write(controlFrame(0x8)); socket.end(); } catch (e) {} },
    };
    clients.add(conn);
    onConnection(conn, req);

    let acc = Buffer.alloc(0);
    let frag = null;
    socket.on('data', (chunk) => {
      acc = Buffer.concat([acc, chunk]);
      for (;;) {
        if (acc.length < 2) return;
        const b0 = acc[0], b1 = acc[1];
        const fin = (b0 & 0x80) !== 0;
        const opcode = b0 & 0x0f;
        const masked = (b1 & 0x80) !== 0;
        let len = b1 & 0x7f;
        let off = 2;
        if (len === 126) { if (acc.length < off + 2) return; len = acc.readUInt16BE(off); off += 2; }
        else if (len === 127) { if (acc.length < off + 8) return; len = Number(acc.readBigUInt64BE(off)); off += 8; }
        let mask = null;
        if (masked) { if (acc.length < off + 4) return; mask = acc.slice(off, off + 4); off += 4; }
        if (acc.length < off + len) return;

        let payload = acc.slice(off, off + len);
        acc = acc.slice(off + len);
        if (mask) {
          const out = Buffer.allocUnsafe(payload.length);
          for (let i = 0; i < payload.length; i++) out[i] = payload[i] ^ mask[i & 3];
          payload = out;
        }

        if (opcode === 0x8) { conn.close(); clients.delete(conn); return; }
        if (opcode === 0x9) { try { socket.write(controlFrame(0xa, payload)); } catch (e) {} continue; }
        if (opcode === 0xa) continue;
        if (opcode === 0x1 || opcode === 0x0) {
          frag = opcode === 0x1 ? payload : (frag ? Buffer.concat([frag, payload]) : payload);
          if (fin) {
            const txt = frag.toString('utf8');
            frag = null;
            let msg = null;
            try { msg = JSON.parse(txt); } catch (e) { continue; }
            if (conn.onMessage) conn.onMessage(msg);
          }
        }
      }
    });
    // 关闭/异常时通知上层：否则上层会一直持有已失效的连接（如扩展掉线后仍以为在线）
    const drop = () => {
      clients.delete(conn);
      if (typeof conn.onClose === 'function') {
        try { conn.onClose(); } catch (e) {}
      }
    };
    socket.on('close', drop);
    socket.on('error', drop);
  });

  return {
    port,
    clients,
    listen: () => new Promise((res) => server.listen(port, host, () => res(server.address().port))),
    close: () => { for (const c of clients) c.close(); clients.clear(); server.close(); },
    server,
  };
}
