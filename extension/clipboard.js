// 扩展页通用复制：三级兜底，任意一环可用就成功
// 1) 异步 Clipboard API（需 clipboardWrite 权限，且文档有焦点）
// 2) 隐藏 textarea + execCommand('copy')（老接口，扩展页通常仍可用）
// 3) 抛错，由调用方展示"手动复制"提示
(function () {
  'use strict';

  function legacyCopy(text) {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.cssText = 'position:fixed;top:-1000px;left:-1000px;opacity:0;';
      document.body.appendChild(ta);
      ta.select();
      ta.setSelectionRange(0, ta.value.length);
      const ok = document.execCommand('copy');
      document.body.removeChild(ta);
      return ok;
    } catch (e) {
      return false;
    }
  }

  // 返回 Promise<string>，resolve 值为实际生效的方式：clipboard | execCommand
  window.ppCopy = async function (text) {
    const val = String(text == null ? '' : text);
    if (!val) throw new Error('没有可复制的内容');

    // 扩展弹窗/页面可能因焦点在别处导致 clipboard 写入被拒，先尝试聚焦
    try {
      if (document.hasFocus && !document.hasFocus() && window.focus) window.focus();
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(val);
        return 'clipboard';
      }
    } catch (e) {
      // 落到老接口
    }

    if (legacyCopy(val)) return 'execCommand';
    throw new Error('剪贴板不可用');
  };

  // 复制失败时的兜底：弹出可选中的文本框，用户 Ctrl+C 即可
  window.ppCopyManual = function (text) {
    const val = String(text == null ? '' : text);
    const mask = document.createElement('div');
    mask.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.45);z-index:2147483647;display:flex;align-items:center;justify-content:center;';
    const box = document.createElement('div');
    box.style.cssText = 'background:#fff;color:#1d2129;border-radius:10px;padding:16px;width:min(520px,86vw);box-shadow:0 12px 32px rgba(0,0,0,.25);font:13px/1.6 "Microsoft YaHei",system-ui,sans-serif;';
    box.innerHTML =
      '<div style="font-weight:600;margin-bottom:8px;">自动复制被浏览器拒绝，请手动复制</div>' +
      '<div style="font-size:12px;color:#86909c;margin-bottom:8px;">下方内容已全选，按 Ctrl+C（Mac 为 ⌘C）后关闭</div>';
    const ta = document.createElement('textarea');
    ta.value = val;
    ta.style.cssText = 'width:100%;height:120px;box-sizing:border-box;font:12px/1.5 Consolas,monospace;border:1px solid #c9cdd4;border-radius:6px;padding:8px;resize:vertical;';
    const btn = document.createElement('button');
    btn.textContent = '关闭';
    btn.style.cssText = 'margin-top:10px;padding:6px 16px;border:1px solid #c9cdd4;background:#fff;border-radius:6px;cursor:pointer;font:13px "Microsoft YaHei",sans-serif;';
    btn.onclick = () => document.body.removeChild(mask);
    box.appendChild(ta);
    box.appendChild(btn);
    mask.appendChild(box);
    document.body.appendChild(mask);
    ta.focus();
    ta.select();
  };
})();
