async (p) => {
  const sels = Array.isArray(p.rowSelector) ? p.rowSelector : [p.rowSelector || 'tr'];
  for (const s of sels) {
    const els = document.querySelectorAll(s);
    if (els.length) {
      return {
        selector: s,
        count: els.length,
        rows: Array.from(els).slice(0, p.max || 50).map((el) => (el.innerText || '').replace(/\s+/g, ' ').trim()),
      };
    }
  }
  return { rows: [] };
}
