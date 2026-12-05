// 导出分页容器结构（页码项 / 下一页按钮），用于编写翻页步骤
// 站点无关：按常见的分页容器类名与结构逐个尝试，命中即返回
(() => {
  const CANDIDATES = [
    '[class*="pagination"]',
    '[class*="pager"]',
    '[aria-label*="分页"]',
    '[role="navigation"]',
    'nav',
  ];
  let el = null;
  for (const s of CANDIDATES) {
    const hit = document.querySelector(s);
    if (hit && /上一页|下一页|next|prev|^\d+$/i.test((hit.innerText || '').trim())) {
      el = hit;
      break;
    }
  }
  if (!el) return { found: false, tried: CANDIDATES };
  const items = Array.from(el.querySelectorAll('button, a, li, span'))
    .filter((e) => e.children.length < 3)
    .map((e) => ({
      tag: e.tagName,
      cls: (e.className || '').toString().slice(0, 90),
      text: (e.innerText || '').trim().slice(0, 24),
      aria: e.getAttribute('aria-label') || '',
      disabled: e.disabled === true || /disabled/i.test((e.className || '').toString()),
    }));
  return { found: true, selector: el.tagName.toLowerCase() + '.' + (el.className || '').toString().split(/\s+/).join('.'), html: el.outerHTML.slice(0, 1600), items: items.slice(0, 40) };
})()
