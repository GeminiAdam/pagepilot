// PagePilot 手动逆向工作台逻辑
// 通信模型：所有能力经本地桥 /api/rpc（与外部语言调用同一条路），
// 由后台扩展把任务投给页面执行；本页仅做 UI 编排。
(function () {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const outEls = {};

  // ---------- 浮窗模式：把本工作台独立成小窗，目标页并排可见 ----------
  // 仅标签页模式需要；若本页运行在浏览器侧边栏(sidePanel)则无需/无法浮窗。
  async function floatThisTab() {
    try {
      // sidePanel 环境：本页不在标签列表中（tabs 不含本页），尝试查找本页 tab 失败即跳过
      const tabs = await chrome.tabs.query({});
      const me = tabs.find((t) => t.url === location.href) || tabs.find((t) => t.url && t.url.indexOf('reverse.html') >= 0);
      if (!me) return false; // sidePanel 或未知：不浮窗
      const win = await chrome.windows.get(me.windowId);
      if (win.type === 'popup') return true; // 已是小窗
      const scr = await chrome.windows.getLastFocused();
      const left = scr.left + Math.max(20, Math.round(scr.width * 0.55));
      const top = scr.top + 40;
      await chrome.windows.create({ tabId: me.id, type: 'popup', width: 520, height: Math.min(820, scr.height - 120), left, top });
      return true;
    } catch (e) { return false; }
  }

  // ---------- 导航 ----------
  // [key, label, 图标]
  const PANELS = [
    ['elem', '元素拾取', '🎯'],
    ['sniff', '请求抓包', '📡'],
    ['replay', '请求重放', '🔁'],
    ['sign', '签名调用', '🖊️'],
    ['store', '存储查看', '📂'],
    ['probe', 'DOM/JS探针', '🔍'],
    ['gen', '代码生成', '💻'],
    ['scan', '敏感扫描', '🕵️'],
    ['ai', 'AI 助手', '🤖'],
  ];
  const side = $('side');
  console.log('[reverse] PagePilot reverse.js build 20260905-fix1 加载于 ' + location.href);
  PANELS.forEach(([key, label, icon]) => {
    const d = document.createElement('div');
    d.className = 'item' + (key === 'elem' ? ' act' : '');
    d.title = label; // hover 显示全名
    d.innerHTML = '<span class="icon">' + esc(icon) + '</span><span class="txt">' + esc(label) + '</span>';
    d.dataset.key = key;
    d.addEventListener('click', () => {
      document.querySelectorAll('.side .item').forEach((x) => x.classList.remove('act'));
      d.classList.add('act');
      document.querySelectorAll('.panel').forEach((p) => p.classList.remove('act'));
      const target = $('panel-' + key);
      if (target) target.classList.add('act');
    });
    if (side) side.appendChild(d);
  });

  // ---------- 桥连接 ----------
  let BRIDGE = null;
  async function bridgeInfo() {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage({ type: 'pagepilot-bridge-get' }, (r) => resolve(r || {}));
      } catch (e) { resolve({}); }
    });
  }
  async function refreshConn() {
    const r = await bridgeInfo();
    BRIDGE = (r && r.url) ? r.url : null;
    const el = $('conn');
    if (BRIDGE) { el.textContent = '桥: ' + BRIDGE; el.className = 'conn on'; }
    else { el.textContent = '桥未连接'; el.className = 'conn off'; }
    return BRIDGE;
  }

  // ---------- 桥 /rpc 调用 ----------
  async function rpc(method, params, timeoutMs) {
    if (!BRIDGE) throw new Error('桥未连接');
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), timeoutMs || 60000);
    try {
      const resp = await fetch(BRIDGE + '/api/rpc?token=' + encodeURIComponent((await bridgeInfo()).token || ''),
        { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: Date.now(), method, params }), signal: ctrl.signal });
      const d = await resp.json();
      if (d.error) throw new Error(typeof d.error === 'string' ? d.error : JSON.stringify(d.error));
      return d.result;
    } finally { clearTimeout(t); }
  }

  // ---------- background 直连执行（collect 类策略） ----------
  // 策略：先试 background 直连（快）；失败/超时则走桥 /rpc（collector_collect 同步等待扩展执行）
  function execInPage(strategy, params, url) {
    return new Promise((resolve) => {
      const rule = { strategy, params: params || {}, ...(url ? { url_prefix: url } : {}) };
      let settled = false;
      const done = (r) => { if (!settled) { settled = true; resolve(r); } };
      const direct = (attempt) => {
        try {
          chrome.runtime.sendMessage({ type: 'pagepilot-exec', rule }, (r) => {
            if (chrome.runtime.lastError) {
              if (attempt < 1) setTimeout(() => direct(attempt + 1), 300);
              else fallbackToBridge();
            } else done(r || { ok: false, error: 'no response' });
          });
        } catch (e) {
          if (attempt < 1) setTimeout(() => direct(attempt + 1), 300);
          else fallbackToBridge();
        }
      };
      const fallbackToBridge = () => {
        if (!BRIDGE) { done({ ok: false, error: 'bg 未响应且桥未连接' }); return; }
        rpc('collector_collect', {
          ...(url ? { url } : {}),
          strategy, params: params || {}, timeout_sec: 45,
        }, 60000).then((r) => {
          const d = (r && r.data) || {};
          if (r && r.ok !== false && (d.ok !== false)) done({ ok: true, data: (d.ok ? d.data : undefined) });
          else done({ ok: false, error: (d && d.error) || (r && r.error) || '桥执行失败' });
        }).catch((e) => done({ ok: false, error: String((e && e.message) || e) }));
      };
      // 兜底超时（10s 直连无响应 → 桥）
      setTimeout(() => { if (!settled) fallbackToBridge(); }, 10000);
      direct(0);
    });
  }

  // 通用输出（注：新版实现见下方「通用输出（JSON 转可折叠树 / 选择器着色）」，
  // 旧版已删除，避免同名覆盖与无判空 appendChild 崩溃）

  // 解析 run_script 结果：data 可能是 {result:"<json字符串>"} 或 {url,result}，统一返回 JS 值
  function unwrapRunScript(r) {
    if (!r) return null;
    if (!r.ok) return r;
    let val = r.data;
    // 页面脚本 eval 后 JSON 序列化 → 字符串，需要二次解析
    if (val && typeof val === 'object' && 'result' in val) val = val.result;
    if (typeof val === 'string' && /^[\[{]/.test(val.trim())) { try { val = JSON.parse(val); } catch (e) {} }
    return val;
  }

  // 统一美化输出：字符串尝试 JSON 解析，对象直接格式化
  function pretty(val) {
    if (val && typeof val === 'object' && val.body && typeof val.body === 'string') {
      // api_call 响应 {status, body, error}
      try { const b = JSON.parse(val.body); val = { status: val.status, body: b, error: val.error }; }
      catch (e) {}
    }
    if (typeof val === 'string') { try { return JSON.stringify(JSON.parse(val), null, 2); } catch (e) { return val; } }
    return JSON.stringify(val, null, 2);
  }

  // ---------- HTML 转义 ----------
  function esc(s) {
    // 必须同时转义引号：esc() 的结果会用于 title="…" 这类属性值，
    // URL / 请求头里出现 " 时否则可直接闭合属性注入事件。
    return String(s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, "&quot;")
      .replace(/'/g, '&#39;');
  }

  // ---------- JSON 树：可折叠/展开的交互式渲染 ----------
  // 叶子值着色（复用旧 jsonHighlight 的标色逻辑）
  function leafHtml(v) {
    if (v === null) return '<span class="jb">null</span>';
    if (v === undefined) return '<span class="jb">undefined</span>';
    const t = typeof v;
    if (t === 'boolean') return '<span class="jb">' + v + '</span>';
    if (t === 'number') return '<span class="jn">' + v + '</span>';
    if (t === 'string') {
      const s = esc(v);
      return s.length > 600 ? '<span class="js">"' + s.slice(0, 600) + '…"</span>' : '<span class="js">"' + s + '"</span>';
    }
    return esc(String(v));
  }
  // 折叠摘要：容器类型 + 成员数
  function previewOf(v) {
    if (Array.isArray(v)) return '[' + v.length + ']';
    return '{' + Object.keys(v).length + '}';
  }
  // 生成一个节点（key + 值）的 HTML；rootKey 为空表示数组元素
  // JSON 树是递归全量渲染：深层嵌套会爆栈、超大数组会生成上万 DOM 节点。
  // 抓包得到的响应体动辄几 MB，必须设上限，否则工作台直接无响应。
  const TREE_MAX_DEPTH = 100;
  const TREE_MAX_NODES = 3000;

  function treeNode(key, v, depth, budget) {
    const isColl = (v !== null && typeof v === 'object');
    const emptyColl = isColl && Object.keys(v).length === 0;
    const keyHtml = key === null
      ? ''
      : '<span class="jk">' + esc(/^[A-Za-z_$][\w$]*$/.test(key) ? key : JSON.stringify(key)) + '</span><span class="jp">: </span>';
    if (!isColl || emptyColl) {
      if (budget) budget.left--;
      // 叶子（或空容器）
      const inner = !isColl ? leafHtml(v) : (Array.isArray(v) ? '<span class="jp">[]</span>' : '<span class="jp">{}</span>');
      return '<div class="jnode jleaf"><div class="jnode-hd">' + keyHtml + inner + '</div></div>';
    }
    // 超深或超预算：给占位提示，不再继续展开
    if ((budget && budget.left <= 0) || depth >= TREE_MAX_DEPTH) {
      const reason = depth >= TREE_MAX_DEPTH ? '层级过深' : '节点过多';
      const mark = Array.isArray(v) ? 'Array(' + v.length + ')' : 'Object(' + Object.keys(v).length + ')';
      return '<div class="jnode jleaf"><div class="jnode-hd">' + keyHtml +
        '<span class="jp">' + mark + ' …（' + reason + '，已省略）</span></div></div>';
    }
    if (budget) budget.left--;
    const open = Array.isArray(v) ? '<span class="jp">[</span>' : '<span class="jp">{</span>';
    const close = Array.isArray(v) ? '<span class="jp">]</span>' : '<span class="jp">}</span>';
    const keys = Array.isArray(v) ? v.map((_, i) => i) : Object.keys(v);
    let children = '';
    let used = 0;
    for (; used < keys.length; used++) {
      // 预算耗尽就停：否则每个剩余元素仍会生成占位节点，大数组照样产出几 MB HTML
      if (budget && budget.left <= 0) break;
      const k = keys[used];
      const ck = Array.isArray(v) ? null : k;
      children += treeNode(ck, v[k], depth + 1, budget);
    }
    if (used < keys.length) {
      children += '<div class="jnode jleaf"><div class="jnode-hd"><span class="jp">… 还有 ' +
        (keys.length - used) + ' 项（节点过多，已省略）</span></div></div>';
    }
    return '<div class="jnode"><div class="jnode-hd">'
      + '<span class="jtoggle"></span>'
      + keyHtml
      + open
      + '<span class="jpreview">' + previewOf(v) + '</span>'
      + '</div><div class="jbody">' + children + close + '</div></div>';
  }
  function jsonTree(obj) {
    return '<div class="jtree">' + treeNode(null, obj, 0, { left: TREE_MAX_NODES }) + '</div>';
  }
  // 尝试把文本当 JSON 渲染（对象 → 可折叠树）
  function renderAsJson(text) {
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === 'object') return jsonTree(parsed);
    } catch (e) {}
    return null;
  }
  // JSON 树交互：节点折叠/展开；控制条全部展开/折叠/复制；行内复制按钮
  function bindTree(container) {
    container.addEventListener('click', (ev) => {
      const t = ev.target;
      if (!t || !t.closest) return;
      // 行内一键复制（css/xpath/text 等）
      const pk = t.closest('.pk-copy');
      if (pk) {
        ev.preventDefault();
        const val = pk.dataset.copy ? decodeURIComponent(pk.dataset.copy) : '';
        if (val) {
          try {
            window.ppCopy(val).then(() => {
              const old = pk.textContent;
              pk.textContent = '已复制 ✓';
              pk.classList.add('done');
              setTimeout(() => { pk.textContent = old; pk.classList.remove('done'); }, 1200);
            }).catch(() => ppCopyManual(val));
          } catch (e) {}
        }
        return;
      }
      // 控制条
      const act = t.closest('[data-act]');
      if (act) {
        ev.preventDefault();
        const action = act.dataset.act;
        const nodes = container.querySelectorAll('.jnode');
        if (action === 'expand') nodes.forEach((n) => n.classList.remove('collapsed'));
        else if (action === 'collapse') nodes.forEach((n) => { if (n.querySelector('.jbody')) n.classList.add('collapsed'); });
        else if (action === 'copy' && lastJsonText) {
          try { navigator.clipboard.writeText(lastJsonText).then(() => { act.textContent = '已复制 ✓'; setTimeout(() => { act.textContent = '复制 JSON'; }, 1200); }); } catch (e) {}
        }
        return;
      }
      // 表单值点击复制（解析后的字段值）
      const fv = t.closest('.form-v');
      if (fv) {
        ev.preventDefault();
        try {
          window.ppCopy(fv.dataset.raw || fv.textContent).then(() => {
            const old = fv.textContent;
            fv.textContent = '已复制 ✓';
            setTimeout(() => { fv.textContent = old; }, 1000);
          }).catch(() => ppCopyManual(fv.dataset.raw || fv.textContent));
        } catch (e) {}
        return;
      }
      // 节点折叠
      const node = t.closest('.jnode');
      if (node && (t.classList.contains('jtoggle') || t.closest('.jtoggle'))) {
        node.classList.toggle('collapsed');
      }
    });
  }
  // 全部展开/折叠控制条
  function treeBar() {
    return '<div class="jbar"><a data-act="expand">全部展开</a><a data-act="collapse">全部折叠</a><a data-act="copy">复制 JSON</a></div>';
  }
  let lastJsonText = null; // 供"复制 JSON"使用

  // ---------- CSS 选择器着色：tag / #id / .class / :pseudo / > 分隔 ----------
  function highlightSelector(sel) {
    if (!sel) return '';
    return String(sel).replace(/(#[A-Za-z0-9_-]+)|(\.[A-Za-z0-9_-]+)|(::?[A-Za-z-]+(?:\([^)]*\))?)|([A-Za-z][A-Za-z0-9]*)|(\s*>\s*|\s+)/g, (m, id, cls, pseudo, tag, sep) => {
      if (id) return '<span class="si">' + esc(id) + '</span>';
      if (cls) return '<span class="sc">' + esc(cls) + '</span>';
      if (pseudo) return '<span class="sp">' + esc(pseudo) + '</span>';
      if (tag) return '<span class="st">' + esc(tag) + '</span>';
      return '<span class="so">' + esc(m) + '</span>';
    });
  }

  // ---------- 通用输出（JSON 转可折叠树 / 选择器着色） ----------
  function show(key, text, isErr) {
    // sniff 状态行：写紧凑状态条，不进大输出框
    if (key === 'sniff') {
      const st = document.getElementById('sniff-status');
      if (st) { st.textContent = String(text); st.style.color = isErr ? '#c62828' : '#888'; }
      return;
    }
    let el = outEls[key];
    if (!el) {
      // 优先复用 HTML 预置输出框：可能 id 为 key、key-out 或 panel-key 下第一个 .out
      el = document.getElementById(key)
        || document.getElementById(key + '-out')
        || (function () { const p = document.getElementById('panel-' + key); return p ? p.querySelector('.out') : null; })();
      if (!el) {
        el = document.createElement('div');
        el.className = 'out';
        const p = document.getElementById('panel-' + key);
        // 兜底：容器不存在时挂到 .main，绝不裸 appendChild 崩溃
        const host = p || document.querySelector('.main') || document.body || document.documentElement;
        if (host) host.appendChild(el);
      }
      if (el) { bindTree(el); outEls[key] = el; }
    }
    if (!el) { console.error('[reverse] show(): 无可用的输出容器, key=' + key); return; }
    el.className = 'out' + (isErr ? ' err' : '');
    lastJsonText = null;
    let html;
    if (isErr) {
      html = esc(text);
    } else if (text && typeof text === 'object' && !Array.isArray(text) && (text.css || text.selector || text.xpath)) {
      // 拾取结果专用：css(选择器) 与 xpath 各占一行、不同颜色、带一键复制
      const order = ['css', 'xpath', 'text', 'tag', 'url'];
      const cssVal = text.css !== undefined ? text.css : text.selector; // 兼容旧字段名
      const out = [];
      for (const k of Object.keys(text)) {
        if (k === '提示' || k === 'msg' || k === 'hint') out.push('<span style="color:#b08040">' + esc(text[k]) + '</span>');
      }
      const rowWithVal = (label, valHtml, copyVal) => {
        if (copyVal === undefined || copyVal === null || copyVal === '') return '';
        const enc = encodeURIComponent(copyVal);
        return '<div class="pk-row"><span class="pk-lbl">' + label + '</span><span class="pk-val">' + valHtml + '</span>'
          + '<button class="pk-copy" data-copy="' + enc + '">复制</button></div>';
      };
      if (cssVal) out.push(rowWithVal('css', highlightSelector(cssVal), cssVal));
      if (text.xpath) out.push(rowWithVal('xpath', '<span class="jx">' + esc(text.xpath) + '</span>', text.xpath));
      if (text.text) out.push(rowWithVal('text', '<span class="js">"' + esc(text.text) + '"</span>', text.text));
      if (text.tag) out.push(rowWithVal('tag', leafHtml(text.tag), text.tag));
      if (text.url) out.push(rowWithVal('url', leafHtml(text.url), text.url));
      // 其余未知字段
      for (const k of Object.keys(text)) {
        if (order.indexOf(k) >= 0 || k === '提示' || k === 'msg' || k === 'hint') continue;
        out.push(rowWithVal(k, leafHtml(text[k]), String(text[k])));
      }
      html = '<div class="jtree">' + out.join('\n') + '</div>';
    } else if (typeof text === 'string') {
      const jh = renderAsJson(text);
      if (jh) {
        // JSON 字符串 → 解析后走树渲染（含控制条）
        try {
          const parsed = JSON.parse(text);
          html = treeBar() + jsonTree(parsed);
          lastJsonText = JSON.stringify(parsed, null, 2);
        } catch (e) {
          html = esc(text);
        }
      } else {
        html = esc(text);
      }
    } else if (text && typeof text === 'object') {
      html = treeBar() + jsonTree(text);
      lastJsonText = JSON.stringify(text, null, 2);
    } else {
      html = esc(String(text));
    }
    el.innerHTML = html;
  }

  // ========= ① 元素拾取（hover 实时预览 + 点击拾取 + 自动复制） =========
  // 注入页面：进入拾取模式后，鼠标悬停元素会实时显示该元素的 selector 气泡（无需点击即可看到），
  // 点击元素则记录 selector/XPath 并存入 window.__ppPick（供工作台轮询读取），同时自动复制。
  const PICK_CODE = `(() => {
    if (window.__ppPickMode) return { already: true, hint: '已在拾取模式' };
    window.__ppPickMode = true;
    window.__ppPick = null;
    // 生成选择器：必须保证「全页唯一」，否则采集时会命中别的元素。
    // 旧实现截断到 8 层且不带根锚点，"div > div > span" 这类相对路径在整页可能匹配多处。
    const cssEsc = (v) => {
      const str = String(v);
      if (window.CSS && typeof window.CSS.escape === 'function') return window.CSS.escape(str);
      return str.replace(/[^\w-]/g, (c) => '\\' + c);
    };
    const cssPath = (el) => {
      if (!el || el.nodeType !== 1) return '';
      const uniq = (sel) => {
        try { return document.querySelectorAll(sel).length === 1; } catch (e) { return false; }
      };
      // 1) 唯一 id 可直接用（id 可能含空格等字符，必须转义）
      if (el.id) {
        const byId = '#' + cssEsc(el.id);
        if (uniq(byId)) return byId;
      }
      // 2) 逐层向上拼到 body；同类兄弟多于一个必须加 :nth-child，保证绝对定位
      const parts = [];
      let node = el;
      let guard = 0;
      while (node && node.nodeType === 1 && guard++ < 40) {
        if (node === document.body) { parts.unshift('body'); break; }
        let sel = node.tagName.toLowerCase();
        if (node.id) {
          sel = '#' + cssEsc(node.id);
          parts.unshift(sel);
          // id 不唯一时不能当锚点，继续向上补上下文
          if (uniq(parts.join(' > '))) return parts.join(' > ');
          node = node.parentElement;
          continue;
        }
        if (node.classList && node.classList.length) {
          sel += '.' + Array.from(node.classList).slice(0, 2).map(cssEsc).join('.');
        }
        const parent = node.parentElement;
        if (parent) {
          const kids = Array.from(parent.children);
          const sameTag = kids.filter((c) => c.tagName === node.tagName);
          if (sameTag.length > 1) sel += ':nth-child(' + (kids.indexOf(node) + 1) + ')';
        }
        parts.unshift(sel);
        node = parent;
      }
      return parts.join(' > ');
    };
    const makeTip = () => {
      const d = document.createElement('div');
      d.id = 'pp-pick-tip';
      d.style.cssText = 'position:fixed;z-index:2147483647;background:#1f2d3d;color:#fff;font:11px/1.5 Consolas,monospace;padding:3px 7px;border-radius:4px;pointer-events:none;max-width:70vw;word-break:break-all;box-shadow:0 2px 8px rgba(0,0,0,.3);display:none;';
      document.documentElement.appendChild(d);
      return d;
    };
    const tip = makeTip();
    // 选择器着色（注入页内独立实现，颜色与工作台一致）
    const hl = (s) => String(s).replace(/(#[A-Za-z0-9_-]+)|(\\.[A-Za-z0-9_-]+)|(::?[A-Za-z-]+(?:\\([^)]*\\))?)|([A-Za-z][A-Za-z0-9]*)|(\\s*>\\s*|\\s+)/g,
      (m, id, cls, pseudo, tag, sep) => {
        const c = id ? '#d93025' : cls ? '#6db3ff' : pseudo ? '#ffb74d' : tag ? '#c5a3ff' : '#999';
        return '<span style="color:' + c + '">' + m.replace(/&/g, '&amp;').replace(/</g, '&lt;') + '</span>';
      });
    const showTip = (el, x, y) => {
      let sel = '';
      try { sel = cssPath(el); } catch (e) {}
      const raw = (el.textContent || '').trim().replace(/\\s+/g, ' ').slice(0, 40);
      const txt = raw.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
      tip.innerHTML = hl(sel) + (raw ? '  <span style="color:#bbb">「' + txt + '」</span>' : '');
      tip.style.display = 'block';
      tip.style.left = Math.min(x + 12, window.innerWidth - tip.offsetWidth - 6) + 'px';
      tip.style.top = (y + 16 > window.innerHeight - 40 ? y - 30 : y + 16) + 'px';
    };
    const kill = (e) => { e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation(); };
    const over = (e) => {
      kill(e);
      const el = e.target;
      if (el && el.nodeType === 1) {
        if (el.style) el.style.outline = '2px dashed #ff5722';
        showTip(el, e.clientX, e.clientY);
      }
    };
    const move = (e) => { kill(e); const el = e.target; if (el && el.nodeType === 1) showTip(el, e.clientX, e.clientY); };
    const out = (e) => { kill(e); const el = e.target; if (el && el.style) { el.style.outline = ''; tip.style.display = 'none'; } };
    const click = (e) => {
      kill(e);
      const el = e.target;
      if (el && el.style) el.style.outline = '';
      tip.style.display = 'none';
      let sel = '', xpath = '';
      try { sel = cssPath(el); } catch (e2) {}
      try {
        // 正确 XPath：从根(html)到目标按文档顺序；去掉 html/body 头，/ 逐级拼接
        const x = document.evaluate('ancestor-or-self::*', el, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null);
        const steps = [];
        for (let i = 0; i < x.snapshotLength; i++) {
          const n = x.snapshotItem(i);
          const tag = n.tagName.toLowerCase();
          if (tag === 'html' || tag === 'body') continue;
          let p = tag;
          if (n.id) p += '[@id="' + n.id + '"]';
          else {
            // 同级同标签时补下标，避免歧义
            const parent = n.parentElement;
            if (parent) {
              const same = Array.from(parent.children).filter((c) => c.tagName === n.tagName);
              if (same.length > 1) p += '[' + (Array.from(parent.children).indexOf(n) + 1) + ']';
            }
          }
          steps.push(p);
        }
        xpath = '//' + steps.join('/');
      } catch (e3) { xpath = ''; }
      const pick = { css: sel, xpath, tag: el.tagName, text: (el.textContent || '').trim().replace(/\\s+/g, ' ').slice(0, 80), url: location.href };
      window.__ppPick = pick;
      // 自动复制 CSS 选择器到剪贴板（点击手势内，多数 https 页面允许）
      try {
        const copyText = sel || xpath;
        if (navigator.clipboard && navigator.clipboard.writeText) { navigator.clipboard.writeText(copyText).catch(() => {}); }
        else {
          const ta = document.createElement('textarea');
          ta.value = copyText; document.body.appendChild(ta); ta.select();
          try { document.execCommand('copy'); } catch (e4) {}
          document.body.removeChild(ta);
        }
      } catch (e5) {}
      // 拾取一次后自动退出模式（工作台轮询读到即完成）
      window.__ppPickMode = false;
      document.removeEventListener('click', click, true);
      document.removeEventListener('mouseover', over, true);
      document.removeEventListener('mousemove', move, true);
      document.removeEventListener('mouseout', out, true);
      document.body.style.cursor = '';
      const done = document.createElement('div');
      done.id = 'pp-pick-done';
      document.documentElement.appendChild(done);
    };
    const keydown = (e) => {
      if (e.key === 'Escape') {
        window.__ppPickMode = false;
        document.removeEventListener('click', click, true);
        document.removeEventListener('mouseover', over, true);
        document.removeEventListener('mousemove', move, true);
        document.removeEventListener('mouseout', out, true);
        document.body.style.cursor = '';
        if (tip && tip.parentNode) tip.parentNode.removeChild(tip);
      }
    };
    document.addEventListener('click', click, true);
    document.addEventListener('mouseover', over, true);
    document.addEventListener('mousemove', move, true);
    document.addEventListener('mouseout', out, true);
    document.addEventListener('keydown', keydown, true);
    document.body.style.cursor = 'crosshair';
    return { started: true, hint: '悬停即显示选择器，点击元素完成拾取并复制，Esc 退出' };
  })()`;
  const READ_PICK_CODE = `(() => { const p = window.__ppPick || null; window.__ppPick = null; return p; })()`;
  const EXIT_PICK_CODE = `(() => {
    window.__ppPickMode = false;
    const tip = document.getElementById('pp-pick-tip');
    if (tip) tip.remove();
    return { exited: true };
  })()`;

  $('elem-pick').addEventListener('click', async () => {
    // 先尝试分屏：把工作台变成小浮窗，目标页保持在前方可见
    const floated = await floatThisTab();
    show('elem', '拾取模式已启动：' + (floated ? '本工作台已缩小为浮窗，' : '') + '切到目标页面，鼠标悬停元素即显示其选择器（无需点击），点击元素完成拾取并自动复制，Esc 退出。');
    const r = await execInPage('run_script', { code: PICK_CODE });
    if (!r.ok) { show('elem', '启动失败: ' + r.error, true); return; }
    // 轮询读取结果（用户点击后）——reverse 页在后台也会继续轮询
    const t0 = Date.now();
    const timer = setInterval(async () => {
      const rd = await execInPage('run_script', { code: READ_PICK_CODE });
      const pick = unwrapRunScript(rd);
      if (pick && typeof pick === 'object') {
        clearInterval(timer);
        show('elem', Object.assign({ 提示: '已拾取（CSS 选择器已自动复制）' }, pick));
      } else if (Date.now() - t0 > 120000) {
        clearInterval(timer);
        show('elem', '拾取超时（120s）。可重新点「进入拾取模式」，或按 Esc 已退出的请再试。', true);
      }
    }, 800);
  });
  $('elem-cancel').addEventListener('click', async () => {
    await execInPage('run_script', { code: EXIT_PICK_CODE });
    show('elem', '已退出拾取模式');
  });

  // ========= ② 抓包 =========
  let sniffing = false; // 手动抓包进行中

  // 模式切换：手动 vs 定时
  $('sniff-mode').addEventListener('change', () => {
    const manual = $('sniff-mode').value === 'manual';
    $('sniff-dur').style.display = manual ? 'none' : 'inline-block';
    $('sniff-reload-lbl').style.display = manual ? 'none' : 'inline';
    $('sniff-reload').style.display = manual ? 'none' : 'inline-block';
  });

  function sendBg(msg) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(msg, (r) => {
          if (chrome.runtime.lastError) resolve({ ok: false, error: chrome.runtime.lastError.message });
          else resolve(r || {});
        });
      } catch (e) { resolve({ ok: false, error: String(e) }); }
    });
  }

  function showSniffResult(r) {
    const data = (r && r.data) || r || {};
    const entries = data.entries || [];
    const diag = data.diag || null;
    renderSniffList(entries);
    const diagTxt = diag ? '（诊断: 总请求 ' + diag.allRequests + '，页面文档 ' + diag.docRequests + '）' : '';
    show('sniff', '抓包完成：' + entries.length + ' 条请求' + diagTxt);
  }

  // 手动抓包实时刷新
  let sniffPeekTimer = null;
  let lastShownCount = -1;
  function startSniffPeek() {
    if (sniffPeekTimer) return;
    lastShownCount = -1;
    sniffPeekTimer = setInterval(async () => {
      if (!sniffing) { stopSniffPeek(); return; }
      const r = await sendBg({ type: 'pagepilot-sniff-peek' });
      if (r && r.ok && r.data) {
        const n = (r.data.entries || []).length;
        if (n !== lastShownCount) {
          lastShownCount = n;
          renderSniffList(r.data.entries || []);
          show('sniff', '抓包进行中…已捕获 ' + n + ' 条请求（在目标网页操作，完成后点「停止抓包」）');
        }
      }
    }, 1000);
  }
  function stopSniffPeek() {
    if (sniffPeekTimer) { clearInterval(sniffPeekTimer); sniffPeekTimer = null; }
  }

  $('sniff-start').addEventListener('click', async () => {
    const manual = $('sniff-mode').value === 'manual';
    const filter = $('sniff-filter').value.trim();
    const reload = $('sniff-reload').value === 'true';
    if (manual) {
      if (sniffing) return;
      show('sniff', '开始抓包（手动模式）…请到目标网页操作，产生请求后点「停止抓包」');
      const r = await sendBg({ type: 'pagepilot-sniff-start', url_prefix: '', url_filter: filter, reload });
      if (!r.ok) { show('sniff', '启动失败: ' + (r.error || ''), true); return; }
      sniffing = true;
      $('sniff-start').style.display = 'none';
      $('sniff-stop').style.display = 'inline-block';
      startSniffPeek();
    } else {
      const dur = parseInt($('sniff-dur').value, 10);
      show('sniff', '抓包中…（' + dur + 's' + (reload ? '，将刷新页面' : '') + '，期间请在最近访问的网页上操作产生请求）');
      try {
        const r = await rpc('collector_sniff', { duration_sec: dur, reload, url_prefix: '', url_filter: filter }, (dur + 20) * 1000);
        showSniffResult((r && r.data) || r || {});
      } catch (e) { show('sniff', String((e && e.message) || e), true); }
    }
  });

  // 停止手动抓包
  $('sniff-stop').addEventListener('click', async () => {
    if (!sniffing) return;
    stopSniffPeek();
    show('sniff', '正在停止并汇总…');
    const r = await sendBg({ type: 'pagepilot-sniff-stop' });
    sniffing = false;
    $('sniff-start').style.display = 'inline-block';
    $('sniff-stop').style.display = 'none';
    if (!r.ok) { show('sniff', '停止失败: ' + (r.error || ''), true); return; }
    showSniffResult(r);
  });

  let sniffEntries = [];
  let sniffListBound = false;
  function renderSniffList(entries) {
    sniffEntries = entries;
    const wrap = $('sniff-list-wrap');
    if (!entries.length) { wrap.innerHTML = '<div class="out">无请求（请确认勾选刷新或在目标页操作产生 XHR/Fetch）</div>'; return; }
    let h = '<table class="req"><tr><th>#</th><th>方法</th><th>URL</th><th>状态</th></tr>';
    entries.forEach((e, i) => {
      // method / url / status 全部来自网络事件（页面可控），必须转义后再拼接
      h += '<tr data-i="' + i + '" class="sniff-row"><td>' + (i + 1) + '</td><td>' + esc(e.method || '') + '</td><td>' + esc((e.url || '').slice(0, 90)) + '</td><td>' + esc(e.status || '-') + '</td></tr>';
    });
    h += '</table>';
    wrap.innerHTML = h;
    // 事件委托：绑定一次，表格内容替换后依然有效
    if (!sniffListBound) {
      sniffListBound = true;
      wrap.addEventListener('click', (ev) => {
        const tr = ev.target.closest ? ev.target.closest('.sniff-row') : null;
        if (!tr) return;
        wrap.querySelectorAll('.sniff-row').forEach((x) => x.classList.remove('sel'));
        tr.classList.add('sel');
        const e = sniffEntries[parseInt(tr.dataset.i, 10)];
        if (e) {
          // 直接渲染 HTML 详情（不能走 show()，否则被转义）
          let el = outEls['sniff-detail'];
          if (!el) { el = document.getElementById('sniff-detail'); if (el) { bindTree(el); bindDetailTabs(el); outEls['sniff-detail'] = el; } }
          if (el) { lastJsonText = null; el.classList.add('dt-wrap'); el.innerHTML = renderDetailHtml(e); el.scrollTop = 0; }
        }
      });
    }
  }
  // 详情 Tab 切换（事件委托，渲染后无需重绑）
  let detailTabsBound = false;
  function bindDetailTabs(container) {
    if (detailTabsBound || !container) return;
    detailTabsBound = true;
    container.addEventListener('click', (ev) => {
      const tab = ev.target.closest ? ev.target.closest('.dt-tab') : null;
      if (!tab || !container.contains(tab)) return;
      const pane = tab.dataset.pane;
      container.querySelectorAll('.dt-tab').forEach((x) => x.classList.toggle('on', x === tab));
      container.querySelectorAll('.dt-pane').forEach((x) => x.classList.toggle('on', x.dataset.pane === pane));
    });
  }
  // DevTools 风格请求详情（Tab 布局）
  function renderDetailHtml(e) {
    if (!e) return '';
    const method = e.method || '';
    const mCls = /^(GET|POST|PUT|DELETE)$/.test(method) ? method : 'other';
    const status = e.status || '-';
    const url = e.url || '';
    const type = e.type || '';
    const headers = e.headers || {};
    const postData = e.postData || '';
    const body = (e.response && e.response.body !== undefined) ? e.response.body
      : (e.respBody !== undefined ? e.respBody : e.responseBody || '');
    const mime = e.mimeType || (e.response && e.response.mimeType) || '-';

    const headerPane = Object.keys(headers).length
      ? '<div class="dt-kv">' + Object.keys(headers).map((k) => '<div class="k">' + esc(k) + '</div><div class="v">' + esc(headers[k]) + '</div>').join('') + '</div>'
      : '<div class="dt-empty">（未记录请求头）</div>';
    const bodyPane = postData ? bodyHtml(postData, postData.length) : '<div class="dt-empty">无请求体</div>';
    const respPane = (body !== undefined && body !== '')
      ? bodyHtml(String(body), String(body).length)
      : '<div class="dt-empty">无响应体</div>';

    const h = [];
    // 顶栏
    h.push('<div class="dt-reqbar"><span class="dt-method ' + mCls + '">' + esc(method) + '</span>'
      + '<span class="dt-status ' + (status >= 200 && status < 400 ? 'ok' : 'bad') + '">' + esc(status) + '</span>'
      + '<span class="dt-url" title="' + esc(url) + '">' + esc(url) + '</span></div>');
    // Tab 标签（默认激活响应体 p3）
    h.push('<div class="dt-tabs">'
      + '<span class="dt-tab" data-pane="p0">概览</span>'
      + '<span class="dt-tab" data-pane="p1">请求头</span>'
      + '<span class="dt-tab" data-pane="p2">请求体</span>'
      + '<span class="dt-tab on" data-pane="p3">响应体</span></div>');
    // dt-body 包裹全部 pane
    h.push('<div class="dt-body">');
    // Pane 0：概览（General + Query String Parameters 分组，DevTools 风格）
    const qIdx = url.indexOf('?');
    let queryHtml = '';
    if (qIdx >= 0) {
      const qs = url.slice(qIdx + 1);
      try {
        const qobj = parseUrlEncoded(qs);
        const keys = Object.keys(qobj);
        if (keys.length) {
          queryHtml = '<div class="dt-sec-title">Query String Parameters</div><div class="dt-kv">'
            + keys.map((k) => '<div class="k">' + esc(k) + '</div><div class="v">' + (Array.isArray(qobj[k]) ? esc(qobj[k].join(', ')) : esc(String(qobj[k]))) + '</div>').join('')
            + '</div>';
        }
      } catch (e) {}
    }
    h.push('<div class="dt-pane" data-pane="p0">'
      + '<div class="dt-sec-title">General</div><div class="dt-kv">'
      + '<div class="k">Request URL</div><div class="v">' + esc(url) + '</div>'
      + '<div class="k">Method</div><div class="v">' + esc(method) + '</div>'
      + '<div class="k">Status</div><div class="v">' + esc(status) + '</div>'
      + '<div class="k">Type</div><div class="v">' + esc(type) + '</div>'
      + '<div class="k">MIME</div><div class="v">' + esc(mime) + '</div>'
      + '</div>'
      + queryHtml
      + '</div>');
    // Pane 1-3：请求头/请求体/响应体
    h.push('<div class="dt-pane" data-pane="p1">' + headerPane + '</div>');
    h.push('<div class="dt-pane" data-pane="p2">' + bodyPane + '</div>');
    h.push('<div class="dt-pane on" data-pane="p3">' + respPane + '</div>');
    h.push('</div>'); // /dt-body
    return h.join('\n');
  }
  // URL 编码表单解析 → 键值对象（支持单字段、+ 空格、数组 []、值含 & % 等）
  function parseUrlEncoded(t) {
    const obj = {};
    // 逐对拆分（值内若有 %26 已被编码，不会误切；裸 & 作分隔）
    const pairs = t.split('&');
    for (const p of pairs) {
      if (!p) continue;
      const eq = p.indexOf('=');
      let k, v;
      if (eq < 0) { k = p; v = ''; }
      else { k = p.slice(0, eq); v = p.slice(eq + 1); }
      try { k = decodeURIComponent(k.replace(/\+/g, ' ')); } catch (e) { /* 保留原样 */ }
      try { v = decodeURIComponent(v.replace(/\+/g, ' ')); } catch (e) { /* 保留原样 */ }
      if (k.endsWith('[]')) { k = k.slice(0, -2); (obj[k] = obj[k] || []).push(v); }
      else if (k in obj) { (obj[k] = [].concat(obj[k])).push(v); }
      else obj[k] = v;
    }
    return obj;
  }
  // 值渲染：JSON 字符串 → 摘要+可点开；长值截断+title 全文
  function formValueHtml(v) {
    const s = String(v);
    const isJson = /^[\[{]/.test(s.trim());
    let label = s;
    if (isJson) { try { JSON.parse(s); label = '<span style="color:#0b5394">JSON ▸</span> ' + s.slice(0, 200); } catch (e) { isJson && 0; } }
    else if (s.length > 300) label = s.slice(0, 300) + ' …';
    const title = s.replace(/"/g, '&quot;').slice(0, 5000);
    return '<span class="form-v" data-raw="' + title + '" title="' + title + '">' + esc(label) + '</span>';
  }
  // 响应体/请求体智能展示（DevTools 风格）：JSON → 树；表单 → 键值表+可看源码；长文本截断
  function bodyHtml(text, len) {
    const MAX = 200000;
    const show = text.length > MAX ? text.slice(0, MAX) : text;
    const trimmed = text.length > show.length;
    const t = show.trim();
    const rawBlock = '<details class="dt-sec" style="margin-top:6px;"><summary style="font-size:11px;color:#0b5394;cursor:pointer;">查看原始格式（' + text.length + ' 字符）</summary><pre style="margin:4px 0 0;font-size:11px;white-space:pre-wrap;word-break:break-all;color:#666;">' + esc(show) + (trimmed ? '\n…已截断' : '') + '</pre></details>';
    // JSON
    if (/^[\[{]/.test(t)) {
      try {
        const parsed = JSON.parse(t);
        lastJsonText = JSON.stringify(parsed, null, 2);
        return treeBar() + jsonTree(parsed) + rawBlock;
      } catch (e) { /* 非 JSON */ }
    }
    // URL 编码表单：形如 a=1&b=2 或 k=%7B...（含 = 且无明显空格且(有 & 或 有 % 编码或仅一个字段)）
    const looksForm = /^[^=\s]+=[^=\s]/.test(t) && !/\s{2,}/.test(t) && (/&/.test(t) || /%/.test(t) || t.split('&').length === 1);
    if (looksForm) {
      try {
        const obj = parseUrlEncoded(t);
        if (obj && Object.keys(obj).length) {
          lastJsonText = t;
          const rows = Object.keys(obj).map((k) => '<div class="dt-kv"><div class="k">' + esc(k) + '</div><div class="v">' + (Array.isArray(obj[k]) ? obj[k].map(formValueHtml).join('<br>') : formValueHtml(obj[k])) + '</div></div>').join('');
          return '<div style="color:#888;margin-bottom:4px;">表单参数（已解析，点击值可复制）</div>' + rows + rawBlock;
        }
      } catch (e) { /* 解析失败走原文 */ }
    }
    // 纯文本/HTML
    let safe = esc(show);
    if (trimmed) safe += '\n…（已截断，共 ' + text.length + ' 字符）';
    return '<pre style="margin:0;font-size:11px;white-space:pre-wrap;word-break:break-all;">' + safe + '</pre>';
  }
  function dumpEntry(e) { return renderDetailHtml(e); }
  $('sniff-clear').addEventListener('click', () => { $('sniff-list-wrap').innerHTML = ''; show('sniff', ''); show('sniff-detail', ''); });

  // ========= ③ 重放 =========
  $('replay-send').addEventListener('click', async () => {
    const apiUrl = $('replay-url').value.trim();
    const body = $('replay-body').value;
    show('replay', '发送中…（页面现场签名）');
    try {
      // 从 URL 提取 api / appId
      let api = '', appId = 'COCX0HBWR4BA7RDVDBIQ';
      try {
        const u = new URL(apiUrl);
        api = u.searchParams.get('api') || '';
        if (u.searchParams.get('appId')) appId = u.searchParams.get('appId');
      } catch (e) {}
      const r = await execInPage('api_call', { api, appId, v: '1.0', body: String(body || '{}'), maxText: 30000, signOverride: '' }, apiUrl);
      if (!r.ok) { show('replay', '发送失败: ' + r.error, true); return; }
      show('replay', pretty(r.data !== undefined ? r.data : r));
    } catch (e) { show('replay', String((e && e.message) || e), true); }
  });

  // ========= ④ 签名 =========
  $('sign-go').addEventListener('click', async () => {
    const api = $('sign-api').value.trim();
    const appId = $('sign-appid').value.trim();
    const body = $('sign-body').value.trim();
    show('sign', '签名中…（调用页面签名器）');
    try {
      const r = await execInPage('call_signer', { api, appId, v: '1.0', body: String(body || '{}'), url: '' });
      if (!r.ok) { show('sign', '签名失败: ' + r.error, true); return; }
      show('sign', pretty(r.data !== undefined ? r.data : r));
    } catch (e) { show('sign', String((e && e.message) || e), true); }
  });

  // ========= ⑤ 存储查看 =========
  async function listTabs() {
    return new Promise((res) => chrome.tabs.query({}, (t) => res(t || [])));
  }
  // 填充标签列表（仅在打开/点刷新时重建，避免重置用户选择）
  async function fillTabList() {
    const tabs = await listTabs();
    const sel = $('store-tab');
    const prev = sel.value;
    sel.innerHTML = tabs.filter((t) => /^https?:/.test(t.url || '')).map((t) =>
      '<option value="' + t.id + '" data-url="' + encodeURIComponent(t.url || '') + '">' +
      esc((t.title || '').slice(0, 24)) + ' — ' + esc((t.url || '').slice(0, 55)) + '</option>').join('');
    // 尽量保留上次选择
    if (prev && Array.from(sel.options).some((o) => o.value === prev)) sel.value = prev;
    return sel;
  }

  $('store-refresh').addEventListener('click', () => fillTabList());

  $('store-load').addEventListener('click', async () => {
    const sel = $('store-tab');
    // 选项为空或已过期则先刷新
    if (!sel.options.length) await fillTabList();
    const opt = sel.options[sel.selectedIndex];
    const tabId = opt ? parseInt(opt.value, 10) : NaN;
    const tabUrl = opt ? decodeURIComponent(opt.dataset.url || '') : '';
    if (!tabId || !tabUrl) { show('store', '请先选择标签页', true); return; }
    show('store', '读取中：' + tabUrl + ' …');
    try {
      const cookies = await new Promise((res) => chrome.cookies.getAll({ url: tabUrl }, (c) => res(c || [])));
      const r = await execInPage('run_script', {
        code: '(() => { const o = { localStorage: {}, sessionStorage: {}, indexedDB: [] }; for (const [k, v] of Object.entries(localStorage)) o.localStorage[k] = String(v).slice(0, 500); for (const [k, v] of Object.entries(sessionStorage)) o.sessionStorage[k] = String(v).slice(0, 500); return o; })()',
      }, tabUrl);
      let parsed = { localStorage: {}, sessionStorage: {} };
      if (r.ok) {
        const v = unwrapRunScript(r);
        parsed = (v && typeof v === 'object') ? v : parsed;
      }
      const out = {
        tab: tabUrl,
        cookieCount: cookies.length,
        cookies: cookies.map((c) => ({ name: c.name, domain: c.domain, value: String(c.value).slice(0, 80) })).slice(0, 60),
        pageStorage: parsed,
      };
      show('store', JSON.stringify(out, null, 2));
    } catch (e) { show('store', String((e && e.message) || e), true); }
  });

  fillTabList(); // 打开时预填充

  // ========= ⑥ DOM/JS 探针 =========
  $('probe-run').addEventListener('click', async () => {
    const expr = $('probe-expr').value.trim();
    if (!expr) return;
    show('probe', '执行中…');
    try {
      const r = await execInPage('run_script', { code: '(() => { const __r = (' + expr + '); return typeof __r === "function" ? __r() : __r; })()' });
      if (!r.ok) { show('probe', '执行失败: ' + r.error, true); return; }
      const val = unwrapRunScript(r);
      show('probe', typeof val === 'string' ? val : JSON.stringify(val, null, 2));
    } catch (e) { show('probe', String((e && e.message) || e), true); }
  });

  // ========= ⑦ 代码生成 =========
  const TEMPLATES = {
    collect: {
      py: `import requests, json
BRIDGE = "http://127.0.0.1:47890"   # 你的桥地址
TOKEN = "你的token"
r = requests.post(f"{BRIDGE}/api/rpc?token={TOKEN}", json={
  "id": 1, "method": "collector_collect",
  "params": {"url": "https://example.com", "strategy": "snapshot", "params": {}}} , timeout=60)
print(json.dumps(r.json(), ensure_ascii=False, indent=2))`,
      node: `const BRIDGE = "http://127.0.0.1:47890";
const TOKEN = "你的token";
const r = await fetch(BRIDGE + "/api/rpc?token=" + TOKEN, { method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ id: 1, method: "collector_collect", params: { url: "https://example.com", strategy: "snapshot", params: {} } })});
console.log(JSON.stringify(await r.json(), null, 2));`,
      curl: `BRIDGE=http://127.0.0.1:47890
TOKEN=你的token
curl -s -X POST "$BRIDGE/api/rpc?token=$TOKEN" -H "Content-Type: application/json" \\
  -d '{"id":1,"method":"collector_collect","params":{"url":"https://example.com","strategy":"snapshot","params":{}}}'`,
      go: `package main
import ("bytes"; "encoding/json"; "fmt"; "net/http"; "io")
func main() {
  body, _ := json.Marshal(map[string]any{"id":1,"method":"collector_collect",
    "params":map[string]any{"url":"https://example.com","strategy":"snapshot","params":map[string]any{}}})
  resp, _ := http.Post("http://127.0.0.1:47890/api/rpc?token=你的token", "application/json", bytes.NewReader(body))
  b, _ := io.ReadAll(resp.Body); fmt.Println(string(b))
}`,
      java: `import java.net.*; import java.net.http.*; import java.net.http.HttpResponse.*;
var body = "{\\"id\\":1,\\"method\\":\\"collector_collect\\",\\"params\\":{\\"url\\":\\"https://example.com\\",\\"strategy\\":\\"snapshot\\"}}";
var req = HttpRequest.newBuilder(URI.create("http://127.0.0.1:47890/api/rpc?token=你的token"))
  .header("Content-Type","application/json").POST(BodyPublishers.ofString(body)).build();
var resp = HttpClient.newHttpClient().send(req, BodyHandlers.ofString());
System.out.println(resp.body());`,
    },
    api_call: {
      py: `import requests, json
r = requests.post("http://127.0.0.1:47890/api/rpc?token=你的token", json={
  "id": 1, "method": "collector_api_call",
  "params": {"api": "dsm.order.bff.OrderSplitService.commitOrderSplit",
             "appId": "COCX0HBWR4BA7RDVDBIQ", "v": "1.0",
             "body": "{\\"request\\":{}}"}} , timeout=60)
print(json.dumps(r.json(), ensure_ascii=False, indent=2))`,
      curl: `curl -s -X POST "http://127.0.0.1:47890/api/rpc?token=你的token" -H "Content-Type: application/json" \\
  -d '{"id":1,"method":"collector_api_call","params":{"api":"dsm.order.bff.OrderSplitService.commitOrderSplit","appId":"COCX0HBWR4BA7RDVDBIQ","body":"{\\"request\\":{}}"}}'`,
    },
    sniff: {
      py: `import requests, json
r = requests.post("http://127.0.0.1:47890/api/rpc?token=你的token", json={
  "id": 1, "method": "collector_sniff",
  "params": {"duration_sec": 15, "reload": False, "url_prefix": ""}}, timeout=60)
print(json.dumps(r.json(), ensure_ascii=False, indent=2)[:3000])`,
    },
    sign: {
      py: `import requests, json
r = requests.post("http://127.0.0.1:47890/api/rpc?token=你的token", json={
  "id": 1, "method": "collector_sign",
  "params": {"api": "dsm.order.bff.OrderSplitService.commitOrderSplit",
             "appId": "COCX0HBWR4BA7RDVDBIQ", "v": "1.0",
             "body": "{\\"request\\":{}}"}} , timeout=60)
d = r.json(); print("sign:", d.get("result", {}).get("sign", "?"))`,
    },
  };
  $('gen-go').addEventListener('click', async () => {
    const lang = $('gen-lang').value;
    const act = $('gen-act').value;
    const t = (TEMPLATES[act] || {})[lang];
    if (!t) { show('gen', '该语言/动作组合暂未提供模板', true); return; }
    // 用页面检测到的真实桥地址与 Token 替换模板占位，避免示例里的端口写死后对不上
    const info = await bridgeInfo();
    const filled = String(t)
      .replace(/http:\/\/127\.0\.0\.1:4789\d/g, BRIDGE || info.url || 'http://127.0.0.1:47891')
      .replace(/你的token/g, (info && info.token) || '你的token');
    show('gen', filled);
  });

  // ========= ⑧ 敏感扫描 =========
  $('scan-page').addEventListener('click', async () => {
    show('scan', '扫描中…');
    try {
      const code = `(() => {
        const pats = {
          token: /(token|access_?token|api_?key|secret|password|passwd|auth|bearer|app_?key|appsecret)[\\s"'=:]+([A-Za-z0-9_\\-.]{12,})/gi,
          privateKey: /-----BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY-----/,
          urlWithKey: /https?:\\/\\/[^\\s"']+[?&](token|key|secret|sign)=[^\\s"']+/gi,
        };
        const html = document.documentElement.innerHTML;
        const found = [];
        for (const [kind, re] of Object.entries(pats)) {
          let m; let n = 0;
          while ((m = re.exec(html)) && n < 30) { found.push({ kind, match: String(m[0]).slice(0, 160) }); n++; }
        }
        const scripts = Array.from(document.scripts).map(s => s.src).filter(Boolean);
        return { found, scripts: scripts.slice(0, 20), url: location.href };
      })()`;
      const r = await execInPage('run_script', { code });
      if (!r.ok) { show('scan', '扫描失败: ' + r.error, true); return; }
      const parsed = unwrapRunScript(r) || {};
      const out = { findings: (parsed.found || []).length, detail: parsed };
      show('scan', JSON.stringify(out, null, 2));
    } catch (e) { show('scan', String((e && e.message) || e), true); }
  });

  // init
  refreshConn().then(() => {
    // 面板内容占位已由 HTML 给出
  });
  setInterval(refreshConn, 15000);
})();
