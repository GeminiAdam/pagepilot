// PagePilot popup：版本自适应（Core 轻量 / Full 完整）+ 桥信息 + 内联配置
(function () {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const m = chrome.runtime.getManifest();
  const IS_FULL = Array.isArray(m.permissions) && m.permissions.indexOf('debugger') >= 0;

  // 版本徽标
  const badge = $('verBadge');
  badge.textContent = IS_FULL ? '完整版' : '轻量版';
  badge.className = 'badge ' + (IS_FULL ? 'full' : 'core');
  document.title = 'PagePilot ' + (IS_FULL ? '完整版' : '轻量版');
  if (!IS_FULL) {
    $('fullOnly').style.display = 'none';
  } else {
    $('fullOnly').style.display = 'block';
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

  // 桥信息
  const st = $('status');
  function render(r) {
    if (r && r.url) {
      $('bridgeUrl').textContent = r.url;
      // 自动探测拿到的 token 属桥自生成，显示为「自动」；手动配置才展示明文便于复制
      $('bridgeTok').textContent = r.manual ? (r.token || '(未设置)') : '(自动)';
      st.textContent = '桥已连接' + (r.manual ? '（手动）' : '（自动）');
      st.className = 'st ok';
      $('offlineHint').style.display = 'none';
      // 「关闭桥」仅完整版可见：会杀共享桥进程且扩展无法自动拉起，普通版(同事用)不提供
      $('shutBridge').style.display = IS_FULL ? 'block' : 'none';
    } else {
      $('bridgeUrl').textContent = '-';
      $('bridgeTok').textContent = '-';
      st.textContent = '未检测到本地桥。请先启动桥服务。';
      st.className = 'st err';
      $('offlineHint').style.display = 'block';
      $('shutBridge').style.display = 'none';
    }
  }
  send({ type: 'pagepilot-bridge-get' }).then(render);

  // 暂停/恢复领取任务（多浏览器切换：本浏览器暂停后，任务由另一实例如 Edge 接管）
  const pauseBtn = $('pauseToggle');
  const pauseTip = $('pauseTip');
  function renderPause(paused) {
    pauseBtn.textContent = paused ? '恢复领取任务' : '暂停领取任务';
    // 已暂停 = 需要用户注意的状态（琥珀色），未暂停 = 普通次要操作
    pauseBtn.className = paused ? 'btn-warn' : 'btn-ghost';
    pauseTip.style.display = paused ? 'block' : 'none';
  }
  send({ type: 'pagepilot-pause-get' }).then((r) => {
    if (r && typeof r.paused === 'boolean') renderPause(r.paused);
    else renderPause(false);
  });
  // 防抖：按钮文案既是显示也是状态来源，连点两次会各发一个相反请求，
  // 最终状态取决于响应顺序，可能与用户看到的按钮文案相反。
  let pauseBusy = false;
  pauseBtn.addEventListener('click', async () => {
    if (pauseBusy) return;
    pauseBusy = true;
    pauseBtn.disabled = true;
    const next = pauseBtn.textContent !== '恢复领取任务'; // 当前未暂停 → 点按后暂停
    renderPause(next);
    try {
      const r = await send({ type: 'pagepilot-pause-set', paused: next });
      if (!r || !r.ok) {
        renderPause(!next);
        st.textContent = '切换失败: ' + ((r && r.err) || '未知');
        st.className = 'st err';
        return;
      }
      st.textContent = next ? '已暂停：本浏览器不再执行任务，交由其他浏览器接管' : '已恢复：本浏览器继续领取任务';
      st.className = 'st ok';
    } finally {
      pauseBusy = false;
      pauseBtn.disabled = false;
    }
  });

  // 复制 Token
  $('copyTok').addEventListener('click', () => {
    const tok = $('bridgeTok').textContent;
    if (!tok || tok === '-' || tok === '(自动)') { st.textContent = '当前为自动模式，无固定 Token'; return; }
    // ppCopy 可能因脚本加载顺序或浏览器差异而不存在：直接调用会抛同步 TypeError，
    // 这种异常不会被 .catch 捕获，表现为点了"复制"毫无反应。
    if (typeof window.ppCopy !== 'function') {
      ppCopyManual(tok);
      return;
    }
    try {
      Promise.resolve(window.ppCopy(tok)).then(
        () => { st.textContent = 'Token 已复制 ✓'; st.className = 'st ok'; },
        () => { ppCopyManual(tok); }
      );
    } catch (e) {
      ppCopyManual(tok);
    }
  });

  // 关闭桥（仅完整版；受 token 保护，只对本地桥生效）
  $('shutBridge').addEventListener('click', async () => {
    if (!IS_FULL) { st.textContent = '普通版不提供关闭桥'; return; }
    const r = await send({ type: 'pagepilot-bridge-get' });
    if (!r || !r.url) { st.textContent = '未连接桥，无需关闭'; return; }
    const url = r.url.replace(/\/+$/, '');
    const token = r.token || '';
    if (!token) { st.textContent = '桥未提供 token，无法关闭（请先确认桥版本）'; st.className = 'st err'; return; }
    st.textContent = '正在关闭桥…';
    st.className = 'st ok';
    try {
      const resp = await fetch(url + '/api/shutdown?token=' + encodeURIComponent(token), { method: 'POST' });
      const j = await resp.json().catch(() => ({}));
      if (resp.ok && j.ok) {
        st.textContent = '桥已关闭 ✓';
        st.className = 'st ok';
        $('bridgeUrl').textContent = '-';
        $('bridgeTok').textContent = '-';
        $('shutBridge').style.display = 'none';
        $('offlineHint').style.display = 'block';
        st.textContent = '桥已关闭。如需再次使用，请运行 start-bridge.bat（Windows）或 start-bridge.sh（macOS/Linux）。';
      } else {
        st.textContent = '关闭失败: ' + ((j && j.error) || resp.status);
        st.className = 'st err';
      }
    } catch (e) {
      st.textContent = '关闭请求失败: ' + String(e && e.message || e);
      st.className = 'st err';
    }
  });

  // 内联配置展开/收起
  $('toggleCfg').addEventListener('click', () => {
    const wrap = $('cfgWrap');
    const show = wrap.style.display !== 'block';
    wrap.style.display = show ? 'block' : 'none';
    $('toggleCfg').textContent = show ? '收起' : '配置桥';
    if (show) {
      send({ type: 'pagepilot-bridge-get' }).then((r) => {
        if (r && r.url) { $('cfgUrl').value = r.url; $('cfgTok').value = r.manual ? (r.token || '') : ''; }
      });
    }
  });

  // 保存 / 自动
  $('cfgSave').addEventListener('click', async () => {
    const url = $('cfgUrl').value.trim();
    const token = $('cfgTok').value.trim();
    if (!url || !/^https?:\/\/127\.0\.0\.1:\d+$/.test(url)) { st.textContent = '地址格式：http://127.0.0.1:端口'; st.className = 'st err'; return; }
    const r = await send({ type: 'pagepilot-bridge-set', url, token });
    st.textContent = r.ok ? '已保存：' + url : '保存失败: ' + (r.err || '');
    st.className = r.ok ? 'st ok' : 'st err';
    if (r.ok) send({ type: 'pagepilot-bridge-get' }).then(render);
  });
  $('cfgAuto').addEventListener('click', async () => {
    const r = await send({ type: 'pagepilot-bridge-clear' });
    if (r.ok) { st.textContent = '已恢复自动探测'; st.className = 'st ok'; send({ type: 'pagepilot-bridge-get' }).then(render); }
  });

  // 设置页入口（两版都有：传输方式与本桥配置都在这页）
  $('openOptions').addEventListener('click', () => {
    chrome.runtime.openOptionsPage();
    window.close();
  });

  // 打开本地文件阅读器（新标签页，两版可用）
  $('openReader').addEventListener('click', () => {
    chrome.tabs.create({ url: chrome.runtime.getURL('reader.html') });
    window.close();
  });

  // Full 版入口
  if (IS_FULL) {
    $('openReverse').addEventListener('click', () => {
      (async () => {
        try {
          let win = await chrome.windows.getLastFocused();
          if (!win || win.type !== 'normal') {
            const all = await chrome.windows.getAll({ windowTypes: ['normal'] });
            win = (all && all[0]) || win;
          }
          if (!win || win.type !== 'normal') throw new Error('no normal window');
          await chrome.sidePanel.open({ windowId: win.id });
          window.close();
        } catch (e) {
          chrome.tabs.create({ url: chrome.runtime.getURL('reverse.html') });
          window.close();
        }
      })();
    });
    $('openReverseTab').addEventListener('click', () => {
      chrome.tabs.create({ url: chrome.runtime.getURL('reverse.html') });
      window.close();
    });
  }
})();

// ---------- AI 模型设置 ----------
(function () {
  const $ = (id) => document.getElementById(id);
  if (!$("aiToggle") || !window.PPLLMConfig) return;

  function setMsg(t, bad) {
    const n = $("aiMsg");
    if (!n) return;
    n.textContent = t || "";
    n.style.color = bad ? "var(--danger)" : "var(--text-3)";
  }

  async function refresh() {
    const c = await PPLLMConfig.getConfig();
    const st = $("aiState");
    if (st) st.textContent = c.hasKey ? ("已配置 " + c.model + (c.keyTail || "")) : "未配置";
    if ($("aiEndpoint")) $("aiEndpoint").value = c.endpoint;
    if ($("aiModel")) $("aiModel").value = c.model;
    if ($("aiKeyMode")) $("aiKeyMode").value = c.keyMode;
  }

  $("aiToggle").addEventListener("click", () => {
    const w = $("aiCfgWrap");
    w.style.display = w.style.display === "none" ? "block" : "none";
    if (w.style.display === "block") refresh();
  });

  $("aiSave").addEventListener("click", async () => {
    try {
      await PPLLMConfig.setConfig({
        endpoint: $("aiEndpoint").value.trim() || PPLLMConfig.DEFAULTS.endpoint,
        model: $("aiModel").value.trim() || PPLLMConfig.DEFAULTS.model,
        keyMode: $("aiKeyMode").value,
      });
      const k = ($("aiKey").value || "").trim();
      if (k) await PPLLMConfig.setKey(k, $("aiKeyMode").value);
      $("aiKey").value = "";
      await refresh();
      setMsg("已保存。", false);
    } catch (e) {
      setMsg("保存失败：" + ((e && e.message) || e), true);
    }
  });

  $("aiClearKey").addEventListener("click", async () => {
    await PPLLMConfig.clearKey();
    await refresh();
    setMsg("已清除本机保存的 Key。", false);
  });

  $("aiTest").addEventListener("click", async () => {
    setMsg("测试中…", false);
    const r = await PPLLMConfig.test();
    setMsg(r.ok ? ("连通正常，" + r.ms + "ms · " + r.model) : ("失败：" + r.error), !r.ok);
  });

  refresh();
})();
