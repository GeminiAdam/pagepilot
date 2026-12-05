#!/usr/bin/env node
// ============================================================
// A 通道示例：调用方做 WebSocket 服务端
// ------------------------------------------------------------
// 同时承担两个角色：
//   ① 扩展接入端点：扩展拨进来并发送 hello，本脚本可以向它发起 rpc
//   ② SDK 代理端点：Python/Node SDK 拨进来并发送 rpc，本脚本转发给扩展后回传结果
//      （此前只实现了 ①，SDK 发来的 rpc 无人应答，表现为"调用永远超时"）
//
// 启动：
//   node sdk/node/agent-server.mjs            # 默认 ws://127.0.0.1:47870
// 扩展侧切换：
//   设置页「传输方式」选 ws，地址填 ws://127.0.0.1:47870
// SDK 侧：
//   python sdk/python/pagepilot_client.py status --port 47870
// ============================================================
import { createWsServer } from './mini-ws.mjs';
import { pathToFileURL } from 'node:url';

const PORT = Number(process.env.PP_WS_PORT) || 47870;

/** 创建一个可复用的 agent 端点：返回 { call, ready, close } */
export async function createAgentEndpoint(port = PORT) {
  let ext = null; // 扩展连接（发过 hello 的那一条）
  let helloInfo = null;
  const pending = new Map(); // 本端发起的调用：id -> {resolve,reject,timer}
  const proxies = new Map(); // SDK 转发中的调用：代理 id -> {client, origId, timer}
  let seq = 0;
  let proxySeq = 0;
  let readyResolve;
  const ready = new Promise((r) => (readyResolve = r));

  function replyToClient(client, origId, ok, data, error) {
    try {
      client.send({ type: 'rpc', id: origId, ok: !!ok, data: data, error: error });
    } catch (e) {}
  }

  function onConnection(c) {
    // 扩展掉线后必须释放引用，否则 SDK 调用会被转发到一棵死连接上，只能等超时
    c.onClose = () => {
      if (ext === c) {
        ext = null;
        console.log('[agent] 扩展已断开');
      }
    };
    c.onMessage = (msg) => {
      if (!msg || typeof msg !== 'object') return;

      // ---- 扩展上线 ----
      if (msg.type === 'hello') {
        helloInfo = msg;
        ext = c;
        console.log('[agent] 扩展已接入:', msg.ext, msg.version, 'inst=' + (msg.inst || ''), '模式=' + msg.transport);
        readyResolve(helloInfo);
        return;
      }
      if (msg.type === 'ping') { c.send({ type: 'pong', t: msg.t }); return; }
      if (msg.type === 'pong') return;
      if (msg.type === 'host_ready') return;

      // ---- SDK 客户端发起调用：转发给扩展 ----
      if (msg.type === 'rpc' && c !== ext) {
        if (!ext) {
          replyToClient(c, msg.id, false, null, { message: '扩展尚未接入（请先把扩展传输方式切到 ws 并填本地址）' });
          return;
        }
        const pid = 'px' + ++proxySeq;
        // 兜底超时：扩展不回包时不能把 SDK 晾着（SDK 自己也有超时，这里提前给明确错误）
        const timer = setTimeout(() => {
          if (proxies.has(pid)) {
            proxies.delete(pid);
            replyToClient(c, msg.id, false, null, { message: '代理调用超时: ' + msg.method });
          }
        }, 60000);
        proxies.set(pid, { client: c, origId: msg.id, timer });
        ext.send({ type: 'rpc', id: pid, method: msg.method, params: msg.params || {} });
        return;
      }

      const key = msg.id != null ? String(msg.id) : null;
      if (!key) return;

      // ---- 代理回包：转给原始 SDK 客户端 ----
      if (proxies.has(key)) {
        const p = proxies.get(key);
        proxies.delete(key);
        clearTimeout(p.timer);
        replyToClient(p.client, p.origId, msg.ok, msg.data, msg.error);
        return;
      }

      // ---- 本端发起的调用回包 ----
      if (pending.has(key)) {
        const p = pending.get(key);
        pending.delete(key);
        clearTimeout(p.timer);
        p.resolve(msg);
      }
    };
  }

  const s2 = createWsServer({ port, onConnection });
  await s2.listen();

  function call(method, params = {}, timeoutSec = 60) {
    if (!ext) return Promise.reject(new Error('扩展尚未接入'));
    const id = ++seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { pending.delete(String(id)); reject(new Error('调用超时: ' + method)); }, timeoutSec * 1000);
      pending.set(String(id), { resolve: (m) => (m.ok ? resolve(m.data) : reject(new Error((m.error && m.error.message) || '调用失败'))), timer });
      ext.send({ type: 'rpc', id, method, params });
    });
  }

  return { port, call, ready, hello: () => helloInfo, close: () => s2.close(), server: s2 };
}

// 入口判断：必须用 pathToFileURL，Windows 下 'file://' + 路径会少一个斜杠导致永不相等
const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  (async () => {
    const ep = await createAgentEndpoint(PORT);
    console.log(`[agent] 监听 ws://127.0.0.1:${ep.port}  等待扩展接入...`);
    console.log('[agent] 请把扩展传输方式切到 ws，地址填上面这个 URL');
    const hello = await Promise.race([
      ep.ready,
      new Promise((r) => setTimeout(() => r(null), 60000)),
    ]);
    if (!hello) {
      console.log('[agent] 60s 内无扩展接入，退出（检查扩展模式与地址）');
      process.exit(1);
    }
    const st = await ep.call('collector_status', {});
    console.log('[agent] collector_status =', JSON.stringify(st, null, 2));
    const rules = await ep.call('collector_list_rules', {});
    console.log('[agent] 可用规则 ' + rules.total + ' 条，示例：', rules.rules.slice(0, 3).map((r) => r.id).join(', '));
    console.log('[agent] 演示结束，保持监听（Ctrl+C 退出）');
  })().catch((e) => { console.error('[agent] 失败:', e.message); process.exit(1); });
}
