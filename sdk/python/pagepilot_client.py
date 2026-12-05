#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
PagePilot 调用客户端（Python 3.8+，零依赖）

用途：连接 PagePilot 本地端点（B 通道的宿主 ws://127.0.0.1:47880，
或 A 通道里你自己起的 ws 服务端），以 JSON-RPC 方式调用扩展能力。

依赖：仅标准库（socket / json / base64 / hashlib / struct / os）。
未使用 websockets 库，因为目标环境常常装不上第三方包。

用法：
    from pagepilot_client import PagePilot
    pp = PagePilot()                  # 自动发现端口
    print(pp.call("collector_status"))
    data = pp.call("collector_collect", {"url": "https://example.com", "strategy": "snapshot"}, timeout=90)
    pp.close()

命令行：
    python pagepilot_client.py status
    python pagepilot_client.py rules
    python pagepilot_client.py collect --url https://example.com --strategy snapshot
"""

import base64
import hashlib
import json
import os
import socket
import struct
import sys
import time

WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
PORT_FILE = os.path.join(os.environ.get("LOCALAPPDATA") or os.environ.get("TEMP") or ".", "PagePilot", "host-port.json")


def _candidate_ports():
    out = []
    try:
        with open(PORT_FILE, "r", encoding="utf-8") as f:
            p = json.load(f).get("port")
        if p:
            out.append(int(p))
    except Exception:
        pass
    for p in range(47880, 47900):
        if p not in out:
            out.append(p)
    return out


def _probe(port, timeout=0.4):
    """用最轻的 HTTP 探活判断该端口是不是 PagePilot 宿主"""
    try:
        s = socket.create_connection(("127.0.0.1", port), timeout=timeout)
        s.sendall(
            ("GET /health HTTP/1.1\r\nHost: 127.0.0.1:%d\r\nConnection: close\r\n\r\n" % port).encode()
        )
        buf = b""
        while b"\r\n\r\n" not in buf:
            chunk = s.recv(4096)
            if not chunk:
                break
            buf += chunk
        s.close()
        head, _, body = buf.partition(b"\r\n\r\n")
        if b"200" not in head.split(b"\r\n")[0]:
            return False
        # 读到完整 body（Content-Length 或对端 close）
        try:
            d = json.loads(body.decode("utf-8", "ignore"))
            return d.get("host") == "com.pagepilot.host"
        except Exception:
            return False
    except Exception:
        return False


def discover():
    for p in _candidate_ports():
        if _probe(p):
            return p
    raise RuntimeError(
        "未发现 PagePilot 宿主。请确认：1) 已运行 native-host/install-host.ps1；2) 扩展已切到 native 模式；3) 浏览器已打开"
    )


class PagePilot(object):
    def __init__(self, port=None, timeout=10):
        self.port = port or discover()
        self.sock = socket.create_connection(("127.0.0.1", self.port), timeout=timeout)
        self._handshake()
        self._buf = b""
        self._seq = 0
        self.hello = None

    # ---------- WebSocket 握手 ----------
    def _handshake(self):
        key = base64.b64encode(os.urandom(16)).decode()
        req = (
            "GET / HTTP/1.1\r\n"
            "Host: 127.0.0.1:%d\r\n"
            "Upgrade: websocket\r\n"
            "Connection: Upgrade\r\n"
            "Sec-WebSocket-Key: %s\r\n"
            "Sec-WebSocket-Version: 13\r\n\r\n" % (self.port, key)
        )
        self.sock.sendall(req.encode())
        head = b""
        while b"\r\n\r\n" not in head:
            chunk = self.sock.recv(4096)
            if not chunk:
                raise RuntimeError("WebSocket 握手失败：连接被关闭")
            head += chunk
        if b"101" not in head.split(b"\r\n")[0]:
            raise RuntimeError("WebSocket 握手被拒绝: %s" % head.split(b"\r\n")[0])
        # 服务端可能把首帧和握手响应一起发来，缓存剩余字节
        self._buf = head.split(b"\r\n\r\n", 1)[1] if b"\r\n\r\n" in head else b""

    # ---------- 帧编解码 ----------
    @staticmethod
    def _encode(text):
        data = text.encode("utf-8")
        n = len(data)
        head = bytearray([0x81])
        if n < 126:
            head.append(0x80 | n)
        elif n < 65536:
            head.append(0x80 | 126)
            head += struct.pack(">H", n)
        else:
            head.append(0x80 | 127)
            head += struct.pack(">Q", n)
        mask = os.urandom(4)
        head += mask
        masked = bytearray(n)
        for i in range(n):
            masked[i] = data[i] ^ mask[i & 3]
        return bytes(head + masked)

    def _recv_exact(self, n):
        while len(self._buf) < n:
            chunk = self.sock.recv(65536)
            if not chunk:
                raise RuntimeError("连接已关闭")
            self._buf += chunk
        out, self._buf = self._buf[:n], self._buf[n:]
        return out

    def _recv_frame(self):
        b0, b1 = self._recv_exact(2)
        fin = (b0 & 0x80) != 0
        opcode = b0 & 0x0F
        masked = (b1 & 0x80) != 0
        ln = b1 & 0x7F
        if ln == 126:
            ln = struct.unpack(">H", self._recv_exact(2))[0]
        elif ln == 127:
            ln = struct.unpack(">Q", self._recv_exact(8))[0]
        mask = self._recv_exact(4) if masked else None
        payload = self._recv_exact(ln)
        if mask:
            payload = bytes(payload[i] ^ mask[i & 3] for i in range(len(payload)))
        return fin, opcode, payload

    def _recv_json(self):
        """读一条完整文本消息（处理分片、ping/pong）"""
        frag = b""
        while True:
            fin, opcode, payload = self._recv_frame()
            if opcode == 0x9:  # ping → pong
                self.sock.sendall(bytes([0x8A, 0x80]) + os.urandom(4))
                continue
            if opcode == 0xA:
                continue
            if opcode == 0x8:
                raise RuntimeError("对端关闭连接")
            frag += payload
            if fin:
                try:
                    return json.loads(frag.decode("utf-8"))
                except Exception:
                    frag = b""
                    continue

    # ---------- 业务接口 ----------
    def call(self, method, params=None, timeout=60):
        self._seq += 1
        rid = self._seq
        self.sock.sendall(self._encode(json.dumps({"type": "rpc", "id": rid, "method": method, "params": params or {}}, ensure_ascii=False)))
        deadline = time.time() + max(1, timeout)
        old = self.sock.gettimeout()
        self.sock.settimeout(max(0.5, deadline - time.time()))
        try:
            while True:
                msg = self._recv_json()
                if msg.get("type") == "hello":
                    self.hello = msg
                    continue
                if msg.get("type") == "ping":
                    self.sock.sendall(self._encode(json.dumps({"type": "pong", "t": msg.get("t")})))
                    continue
                if str(msg.get("id")) == str(rid):
                    if msg.get("ok"):
                        return msg.get("data")
                    err = msg.get("error") or {}
                    raise RuntimeError(err.get("message") or "调用失败")
        finally:
            self.sock.settimeout(old)

    def close(self):
        try:
            self.sock.sendall(bytes([0x88, 0x80]) + os.urandom(4))
        except Exception:
            pass
        try:
            self.sock.close()
        except Exception:
            pass


def main(argv):
    cmd = argv[1] if len(argv) > 1 else "status"
    args = {}
    i = 2
    while i < len(argv):
        k = argv[i].lstrip("-")
        args[k] = argv[i + 1] if i + 1 < len(argv) else ""
        i += 2
    pp = PagePilot()
    try:
        if cmd == "status":
            out = pp.call("collector_status")
        elif cmd == "rules":
            out = pp.call("collector_list_rules")
        elif cmd == "scripts":
            out = pp.call("collector_scripts_list")
        elif cmd == "collect":
            p = {"timeout_sec": int(args.get("timeout", 60))}
            if args.get("rule"):
                p["rule_id"] = args["rule"]
            if args.get("url"):
                p["url"] = args["url"]
            if args.get("strategy"):
                p["strategy"] = args["strategy"]
            if args.get("params"):
                p["params"] = json.loads(args["params"])
            out = pp.call("collector_collect", p, timeout=int(args.get("timeout", 90)))
        elif cmd == "cookies":
            out = pp.call("collector_get_cookies", {"domain": args.get("domain", "")})
        else:
            print("未知命令: %s" % cmd)
            return 2
        print(json.dumps(out, ensure_ascii=False, indent=2))
        return 0
    finally:
        pp.close()


if __name__ == "__main__":
    sys.exit(main(sys.argv))
