// PagePilot options 页：桥连接设置（手动配置 / 自动探测 / 状态查看）
(function () {
  'use strict';
  const $ = (id) => document.getElementById(id);
  // ---------- 导航：切换设置分区（记忆上次位置 + 支持 #hash 深链） ----------
  const PANE_KEY = 'ppOptionsPane';
  const navItems = Array.from(document.querySelectorAll('.nav-item'));
  const panes = Array.from(document.querySelectorAll('.pane'));

  function showPane(name, persist) {
    if (!name || !panes.some((p) => p.id === 'pane-' + name)) name = 'bridge';
    navItems.forEach((b) => {
      const on = b.getAttribute('data-pane') === name;
      b.classList.toggle('active', on);
      b.setAttribute('aria-current', on ? 'page' : 'false');
    });
    panes.forEach((p) => p.classList.toggle('active', p.id === 'pane-' + name));
    if (persist !== false) {
      try { localStorage.setItem(PANE_KEY, name); } catch (e) {}
      try { history.replaceState(null, '', '#' + name); } catch (e) {}
    }
  }

  navItems.forEach((b) => {
    b.addEventListener('click', () => showPane(b.getAttribute('data-pane')));
  });

  // 初始分区：hash 优先，其次上次停留
  (function initPane() {
    const fromHash = (location.hash || '').replace(/^#/, '');
    let saved = '';
    try { saved = localStorage.getItem(PANE_KEY) || ''; } catch (e) {}
    showPane(fromHash || saved || 'bridge', false);
  })();

  window.addEventListener('hashchange', () => {
    showPane((location.hash || '').replace(/^#/, ''), false);
  });



  const st = $('status');

  function setPill(text, cls) {
    const p = $('connPill');
    if (!p) return;
    p.textContent = text;
    p.className = 'pill' + (cls ? ' ' + cls : '');
    // 左侧导航圆点：只在"异常"时着色（红/黄），正常时保持中性灰。
    // 原因：同时出现"状态色 + 当前分区高亮"两套色彩语义，会让人误以为未选中的项也有问题。
    // 连接正常这件事由顶部 pill 表达，列表里只保留一种高亮语言。
    const dot = $('dotBridge');
    if (dot) {
      dot.className = 'dot' + (cls === 'err' ? ' err' : cls === 'warn' ? ' warn' : '');
    }
  }

  function setStatus(text, cls) {
    st.textContent = text;
    st.className = 'alert show' + (cls ? ' ' + cls : '');
  }

  function send(msg) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(msg, (resp) => {
          if (chrome.runtime.lastError) resolve({ ok: false, err: chrome.runtime.lastError.message });
          else resolve(resp || {});
        });
      } catch (e) { resolve({ ok: false, err: String(e) }); }
    });
  }

  // 提交期间禁用按钮，避免重复点击造成的重复写入
  function withBusy(btn, fn) {
    return async () => {
      if (btn.disabled) return;
      const label = btn.textContent;
      btn.disabled = true;
      btn.textContent = '处理中…';
      try {
        await fn();
      } finally {
        btn.disabled = false;
        btn.textContent = label;
      }
    };
  }

  async function refresh() {
    const r = await send({ type: 'pagepilot-bridge-get' });
    if (r && r.url) {
      $('bridgeUrl').value = r.url;
      // 只在「手动配置」时回填 token：自动探测拿到的 token 是桥自己生成的，回填会让人误以为是用户配置
      $('bridgeToken').value = r.manual ? (r.token || '') : '';
      setPill(r.manual ? '手动配置' : '桥已连接', 'ok');
      setStatus(r.manual
        ? '当前为手动配置（不自动切换）'
        : '当前为自动探测：' + r.url, 'ok');
    } else {
      setPill('桥未连接', 'err');
      setStatus('未检测到可用桥。请先启动本地桥服务，或手动填写地址。', 'err');
    }
  }

  $('save').addEventListener('click', withBusy($('save'), async () => {
    const url = $('bridgeUrl').value.trim();
    const token = $('bridgeToken').value.trim();
    if (!url) { setStatus('请填写桥地址', 'err'); return; }
    if (!/^https?:\/\/127\.0\.0\.1:\d+$/.test(url)) {
      setStatus('桥地址格式：http://127.0.0.1:端口（仅限本机回环地址）', 'err');
      return;
    }
    const r = await send({ type: 'pagepilot-bridge-set', url, token });
    setStatus(r.ok ? '已保存手动配置：' + url : '保存失败：' + (r.err || ''), r.ok ? 'ok' : 'err');
  }));

  $('auto').addEventListener('click', async () => {
    const r = await send({ type: 'pagepilot-bridge-clear' });
    await refresh();
    setStatus(r.ok ? '已恢复自动探测模式' : '操作失败：' + (r.err || ''), r.ok ? 'ok' : 'err');
  });

  $('rescan').addEventListener('click', async () => {
    setStatus('探测中…');
    // 清缓存后由 SW 重新探测；直接调 get 触发 discover
    const r = await send({ type: 'pagepilot-bridge-get' });
    setStatus(r.url ? '探测成功：' + r.url : '未发现可用桥（47890-47899）', r.url ? 'ok' : 'err');
  });

  refresh();

  // ============ 传输方式（bridge / ws / native / auto / off） ============
  const tp = $('tpStatus');
  function tpText(s) {
    if (!s) return '（无状态）';
    const w = s.ws || {};
    const n = s.native || {};
    return [
      '模式：' + s.mode + '　桥轮询：' + (s.bridgeEnabled ? '开' : '关'),
      'ws：' + (w.enabled ? w.status : '未启用') + (w.url ? '　' + w.url : '') + (w.lastError ? '　错误：' + w.lastError : ''),
      'native：' + (n.enabled ? n.status : '未启用') + (n.hostPort ? '　ws://127.0.0.1:' + n.hostPort : '') + (n.lastError ? '　错误：' + n.lastError : ''),
    ].join('\n');
  }

  function tpShow(text) {
    tp.className = 'readout show';
    tp.textContent = text;
  }

  async function tpLoad() {
    const r = await send({ type: 'pagepilot-transport-get' });
    if (!r.ok) { tpShow('读取失败：' + (r.err || '')); return; }
    const s = r.status;
    $('tpMode').value = s.mode || 'bridge';
    if (s.ws && s.ws.url) $('tpWsUrl').value = s.ws.url;
    tpShow(tpText(s));
  }

  $('tpSave').addEventListener('click', withBusy($('tpSave'), async () => {
    const mode = $('tpMode').value;
    const wsUrl = $('tpWsUrl').value.trim();
    const token = $('tpWsToken').value.trim();
    if (mode === 'ws' && !/^wss?:\/\//i.test(wsUrl)) {
      tpShow('ws 模式需要填写 ws:// 地址');
      return;
    }
    const patch = { mode };
    if (wsUrl) patch.wsUrl = wsUrl;
    if (token) patch.token = token;
    // native 开关：选 native/auto 时启用，其余关闭（避免无谓拉起宿主）
    patch.nativeEnabled = mode === 'native' || mode === 'auto';
    const r = await send({ type: 'pagepilot-transport-set', patch });
    tpShow(r.ok ? tpText(r.status) : '应用失败：' + (r.err || ''));
  }));

  $('tpRefresh').addEventListener('click', tpLoad);

  // ---------------- 调度与节奏 ----------------
  const scs = $('scStatus');
  const SCHED_DEFAULT = { maxPerKey: 16, maxTotal: 48, defaultDelaySec: 3, allowReadParallel: true, tabCreateMax: 4 };

  function scShow(text) {
    scs.className = 'readout show';
    scs.textContent = text;
  }

  function scFill(v) {
    const o = Object.assign({}, SCHED_DEFAULT, v || {});
    $('scMaxPerKey').value = o.maxPerKey;
    $('scMaxTotal').value = o.maxTotal;
    $('scDelay').value = o.defaultDelaySec;
    $('scParallel').checked = o.allowReadParallel !== false;
    $('scTabCreate').value = o.tabCreateMax;
  }

  // 注意：不能用 `Number(v) || 默认值`——用户填 0 会被静默替换成默认值，
  // 看起来"保存成功"实际改了别的数。空值/非法值统一由 scValidate 报错。
  function scRead() {
    const num = (id) => {
      const raw = String($(id).value).trim();
      return raw === '' ? NaN : Number(raw);
    };
    return {
      maxPerKey: num('scMaxPerKey'),
      maxTotal: num('scMaxTotal'),
      defaultDelaySec: num('scDelay'),
      allowReadParallel: $('scParallel').checked,
      tabCreateMax: num('scTabCreate'),
    };
  }

  // 返回错误文案；通过则返回空串
  function scValidate(v) {
    if (!isFinite(v.maxPerKey) || !isFinite(v.maxTotal) || !isFinite(v.defaultDelaySec)) {
      return '三项数值都必须填写';
    }
    if (v.maxPerKey < 1 || v.maxPerKey > 200) return '同站排队需在 1~200 之间';
    if (v.maxTotal < 1 || v.maxTotal > 500) return '全局排队需在 1~500 之间';
    if (v.defaultDelaySec < 0.5 || v.defaultDelaySec > 60) return '翻页间隔需在 0.5~60 秒之间';
    if (!isFinite(v.tabCreateMax) || v.tabCreateMax < 1 || v.tabCreateMax > 8) return '建页并发需在 1~8 之间';
    if (v.maxPerKey > v.maxTotal) return '同站排队上限不能大于全局上限';
    return '';
  }

  function scLoad() {
    try {
      chrome.storage.local.get('ppSched', (r) => {
        if (chrome.runtime.lastError) { scShow('读取失败：' + chrome.runtime.lastError.message); return; }
        scFill(r && r.ppSched);
      });
    } catch (e) { scShow('读取失败：' + e.message); }
  }

  $('scSave').addEventListener('click', withBusy($('scSave'), () => {
    const v = scRead();
    const bad = scValidate(v);
    if (bad) { scShow(bad); return; }
    if (v.maxPerKey < 1 || v.maxTotal < 1 || v.defaultDelaySec < 0.5) { scShow('参数超范围：排队 ≥1，间隔 ≥0.5 秒'); return; }
    if (v.maxPerKey > v.maxTotal) { scShow('同站排队上限不能大于全局上限'); return; }
    try {
      chrome.storage.local.set({ ppSched: v }, () => {
        if (chrome.runtime.lastError) { scShow('保存失败：' + chrome.runtime.lastError.message); return; }
        scShow('已保存并立即生效：同站排队 ' + v.maxPerKey + '｜全局 ' + v.maxTotal + '｜翻页间隔 ' + v.defaultDelaySec + 's｜只读并行 ' + (v.allowReadParallel ? '开' : '关'));
      });
    } catch (e) { scShow('保存失败：' + e.message); }
  }));

  $('scReset').addEventListener('click', () => {
    scFill(SCHED_DEFAULT);
    chrome.storage.local.set({ ppSched: SCHED_DEFAULT }, () => {
      if (chrome.runtime.lastError) { scShow('恢复失败：' + chrome.runtime.lastError.message); return; }
      scShow('已恢复默认：同站 16｜全局 48｜间隔 3s｜只读并行开');
    });
  });

  $('scRefresh').addEventListener('click', async () => {
    const st = await send({ type: 'pagepilot-status' });
    if (!st || !st.ok) { scShow('运行状态不可用：' + ((st && st.err) || '扩展未就绪')); return; }
    const q = st.status && st.status.queue;
    if (!q) { scShow('运行状态：' + JSON.stringify(st.status || {}).slice(0, 200)); return; }
    const keys = Object.keys(q.byKey || {});
    scShow('当前生效：同站上限 ' + q.maxPerKey + '｜全局上限 ' + q.maxTotal + '｜默认间隔 ' + q.defaultDelaySec + 's｜只读并行 ' + (q.allowReadParallel ? '开' : '关') +
      ' ｜ 排队中：' + q.total + (keys.length ? '（' + keys.map((k) => k + ':' + q.byKey[k]).join(', ') + '）' : ''));
  });

  scLoad();

  tpLoad();
  setInterval(tpLoad, 3000);
})();
