// 侧边栏 AI 面板：对话 + 工具步骤展示 + 副作用确认
// 依赖：llm-config.js、llm-client.js、ai-agent.js（顺序加载）
(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  let busy = false;

  function el(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text; // 一律 textContent，避免模型输出注入
    return n;
  }

  function logNode() {
    return $('ai-log');
  }

  function addMsg(role, text) {
    const wrap = logNode();
    if (!wrap) return null;
    const box = el('div', 'ai-msg ai-' + role);
    box.appendChild(el('div', 'ai-role', role === 'user' ? '我' : 'AI'));
    const body = el('div', 'ai-text', text);
    box.appendChild(body);
    wrap.appendChild(box);
    wrap.scrollTop = wrap.scrollHeight;
    return body;
  }

  function addStep(name, args) {
    const wrap = logNode();
    if (!wrap) return null;
    const box = el('div', 'ai-step');
    box.appendChild(el('span', 'ai-tool', name));
    const detail = el('span', 'ai-args', summarize(args));
    box.appendChild(detail);
    wrap.appendChild(box);
    wrap.scrollTop = wrap.scrollHeight;
    return box;
  }

  function summarize(args) {
    try {
      const s = JSON.stringify(args || {});
      return s.length > 120 ? s.slice(0, 120) + '…' : s;
    } catch (e) {
      return '';
    }
  }

  async function ensureConfig() {
    const cfg = await PPLLMConfig.getConfig();
    if (!cfg.hasKey) {
      addMsg('ai', '尚未配置模型。请到扩展弹窗 →「AI 模型」填入端点与 API Key（只存在本机）。');
      return null;
    }
    return cfg;
  }

  async function send() {
    if (busy) return;
    const input = $('ai-input');
    const text = (input.value || '').trim();
    if (!text) return;

    const cfg = await ensureConfig();
    if (!cfg) return;

    input.value = '';
    addMsg('user', text);
    busy = true;
    const btn = $('ai-send');
    if (btn) { btn.disabled = true; btn.textContent = '思考中…'; }

    try {
      const out = await PPAI.run(text, {
        // 副作用操作：弹确认，展示工具名与参数
        approve: (name, args) => Promise.resolve(window.confirm(
          'AI 请求执行：' + name + '\n参数：' + summarize(args) + '\n\n是否允许？'
        )),
        onStep: (step) => {
          if (step.type === 'tool') {
            const box = addStep(step.name, step.args);
            if (box && step.result) {
              const ok = step.result && step.result.ok !== false;
              box.classList.add(ok ? 'ok' : 'bad');
            }
          }
        },
      });
      if (out.ok) {
        addMsg('ai', out.answer || '（无文本回复）');
      } else {
        addMsg('ai', '未完成：' + (out.error || '未知原因'));
      }
    } catch (e) {
      addMsg('ai', '出错：' + ((e && e.message) || e));
    } finally {
      busy = false;
      if (btn) { btn.disabled = false; btn.textContent = '发送'; }
    }
  }

  function bind() {
    const btn = $('ai-send');
    const input = $('ai-input');
    if (btn) btn.addEventListener('click', send);
    if (input) {
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
          e.preventDefault();
          send();
        }
      });
    }
    const openCfg = $('ai-open-cfg');
    if (openCfg) {
      openCfg.addEventListener('click', () => {
        try { chrome.runtime.openOptionsPage(); } catch (e) {}
      });
    }
    const clear = $('ai-clear');
    if (clear) {
      clear.addEventListener('click', () => {
        const wrap = logNode();
        if (wrap) wrap.innerHTML = '';
      });
    }
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bind);
  else bind();
})();
