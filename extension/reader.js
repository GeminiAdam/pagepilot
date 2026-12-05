// PagePilot 文件阅读器：多标签 + 每标签预览/导出 + 批量打包 ZIP（开源库本地打包）
(function () {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const MAX_FILE = 20 * 1024 * 1024;

  // 编码探测：拖入文件默认按 UTF-8 解码会把 GBK/UTF-16 显示成乱码，
  // 这里按 BOM → NUL 占比 → 严格 UTF-8 → GB18030 顺序判定。
  function decodeBytes(u8) {
    if (u8.length >= 3 && u8[0] === 0xef && u8[1] === 0xbb && u8[2] === 0xbf) {
      return { text: new TextDecoder('utf-8').decode(u8.subarray(3)), encoding: 'utf-8-bom', binary: false };
    }
    if (u8.length >= 2 && u8[0] === 0xff && u8[1] === 0xfe) {
      return { text: new TextDecoder('utf-16le').decode(u8.subarray(2)), encoding: 'utf-16le', binary: false };
    }
    if (u8.length >= 2 && u8[0] === 0xfe && u8[1] === 0xff) {
      return { text: new TextDecoder('utf-16be').decode(u8.subarray(2)), encoding: 'utf-16be', binary: false };
    }
    const probe = Math.min(u8.length, 8192);
    let nul = 0;
    for (let i = 0; i < probe; i++) if (u8[i] === 0) nul++;
    if (probe > 0 && nul / probe > 0.05) return { text: '', encoding: 'binary', binary: true };
    try {
      return { text: new TextDecoder('utf-8', { fatal: true }).decode(u8), encoding: 'utf-8', binary: false };
    } catch (e) {}
    try {
      return { text: new TextDecoder('gb18030').decode(u8), encoding: 'gb18030', binary: false };
    } catch (e) {}
    return { text: new TextDecoder('utf-8').decode(u8), encoding: 'utf-8-lossy', binary: false };
  }
  const SET_KEY = 'reader_tabsEnabled'; // 多标签开关（localStorage）

  // ---------- 基础 ----------
  const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  function fmtSize(n) {
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
    return (n / 1024 / 1024).toFixed(2) + ' MB';
  }
  function bridgeConf() {
    return new Promise((resolve) => {
      try { chrome.runtime.sendMessage({ type: 'pagepilot-bridge-get' }, (r) => resolve(r || {})); }
      catch (e) { resolve({}); }
    });
  }

  // ---------- 语言判定 ----------
  const LANG_MAP = {
    js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'javascript',
    ts: 'typescript', tsx: 'typescript',
    py: 'python', pyw: 'python', java: 'java', go: 'go', rs: 'rust',
    c: 'c', h: 'c', cpp: 'cpp', hpp: 'cpp', cc: 'cpp', cs: 'csharp',
    rb: 'ruby', php: 'php', swift: 'swift', kt: 'kotlin', scala: 'scala',
    sh: 'bash', bash: 'bash', bat: 'batch', ps1: 'powershell', cmd: 'batch',
    sql: 'sql', yml: 'yaml', yaml: 'yaml', xml: 'xml', html: 'html', htm: 'html', css: 'css',
    json: 'json', md: 'markdown', markdown: 'markdown', txt: 'text', log: 'text', ini: 'ini', toml: 'toml', conf: 'text',
  };
  const LANGS = {
    javascript: { kws: 'const|let|var|function|return|if|else|for|while|do|switch|case|break|continue|new|class|extends|import|from|export|default|async|await|try|catch|finally|throw|typeof|instanceof|in|of|this|null|undefined|true|false|void|delete|yield|static|get|set|super|interface|type|enum|readonly|public|private|protected' },
    typescript: { kws: 'const|let|var|function|return|if|else|for|while|do|switch|case|break|continue|new|class|extends|implements|import|from|export|default|async|await|try|catch|finally|throw|typeof|instanceof|in|of|this|null|undefined|true|false|void|delete|yield|static|get|set|super|interface|type|enum|readonly|public|private|protected|namespace|declare|as|satisfies|keyof|infer|never|unknown|any' },
    python: { kws: 'def|return|if|elif|else|for|while|import|from|as|class|try|except|finally|raise|with|lambda|pass|break|continue|global|nonlocal|yield|assert|del|and|or|not|in|is|None|True|False|async|await|self|print|len|range|dict|list|set|tuple|str|int|float|bool' },
    java: { kws: 'public|private|protected|static|final|class|interface|extends|implements|new|return|if|else|for|while|do|switch|case|break|continue|void|int|long|double|float|boolean|char|byte|short|String|try|catch|finally|throw|throws|import|package|this|super|null|true|false|enum|abstract|synchronized|instanceof|default|record|var' },
    go: { kws: 'package|import|func|var|const|type|struct|interface|map|chan|go|defer|return|if|else|for|range|switch|case|break|continue|default|select|fallthrough|goto|new|make|len|cap|append|nil|true|false|error|string|int|bool|byte|rune|float|uint|panic|recover' },
    c: { kws: 'int|char|float|double|void|long|short|unsigned|signed|struct|union|enum|typedef|const|static|extern|register|volatile|return|if|else|for|while|do|switch|case|break|continue|default|sizeof|NULL|true|false|include|define|malloc|free|printf' },
    cpp: { kws: 'int|char|float|double|void|long|short|unsigned|signed|struct|union|enum|typedef|const|static|extern|virtual|override|template|typename|namespace|using|class|public|private|protected|new|delete|this|nullptr|true|false|return|if|else|for|while|do|switch|case|break|continue|default|include|define|std|string|vector|auto|inline|friend|operator|try|catch|throw' },
    csharp: { kws: 'public|private|protected|internal|static|class|interface|struct|enum|namespace|using|new|return|if|else|for|foreach|while|do|switch|case|break|continue|void|int|long|double|float|bool|string|var|try|catch|finally|throw|this|base|null|true|false|async|await|task|override|virtual|readonly|const|get|set|partial|record' },
    rust: { kws: 'fn|let|mut|const|static|struct|enum|impl|trait|use|mod|pub|crate|self|Self|return|if|else|match|for|while|loop|break|continue|move|ref|type|where|async|await|dyn|unsafe|true|false|None|Some|Ok|Err|vec|String|Option|Result|Box' },
    ruby: { kws: 'def|end|if|elsif|else|unless|while|until|for|in|do|case|when|then|return|class|module|require|include|extend|attr_reader|attr_writer|attr_accessor|new|self|nil|true|false|begin|rescue|ensure|raise|yield|lambda|proc|puts|print|each|map|select|reduce' },
    php: { kws: 'function|return|if|else|elseif|for|foreach|while|do|switch|case|break|continue|class|interface|extends|implements|public|private|protected|static|const|new|echo|print|isset|empty|array|use|namespace|require|include|try|catch|finally|throw|true|false|null|this|parent' },
    bash: { kws: 'if|then|else|elif|fi|for|while|until|do|done|case|esac|function|return|local|export|echo|exit|break|continue|read|cd|source|set|shift|declare|trap|true|false|select|in' },
    batch: { kws: 'echo|set|if|else|for|goto|call|exit|pause|rem|cd|mkdir|del|copy|move|start|shift|errorlevel|defined|not|do|in|endlocal|setlocal|title|color|chcp|findstr' },
    powershell: { kws: 'function|param|if|else|elseif|foreach|for|while|do|until|switch|break|continue|return|try|catch|finally|throw|new|class|enum|static|public|private|export|import|module|write|read|get|set|start|stop|true|false|null|this|where|select|sort|group|measure|out|foreach|in' },
    sql: { kws: 'select|from|where|insert|into|values|update|set|delete|create|table|drop|alter|index|view|join|left|right|inner|outer|on|group|by|order|having|limit|offset|distinct|union|all|and|or|not|null|as|exists|between|like|in|case|when|then|else|end|primary|key|foreign|references|default|unique|check|constraint|database|show|use|begin|commit|rollback|transaction|count|sum|avg|min|max|int|varchar|text|date|datetime|boolean|numeric' },
    yaml: { kws: 'true|false|null|yes|no|on|off|include|import|extends|anchor|alias' },
    json: {},
  };
  function langOf(ext) {
    if (ext === 'json') return 'json';
    const l = LANG_MAP[ext];
    return LANGS[l] ? l : (ext === 'md' || ext === 'markdown' ? 'markdown' : null);
  }
  function extOf(name) {
    const i = String(name).lastIndexOf('.');
    return i >= 0 ? String(name).slice(i + 1).toLowerCase() : '';
  }

  // ---------- 高亮 ----------
  function colorize(code, lang) {
    const html = [];
    const lines = String(code).replace(/\r\n/g, '\n').split('\n');
    let lm = '//';
    if (lang === 'python' || lang === 'bash' || lang === 'yaml' || lang === 'ruby' || lang === 'sh' || lang === 'ini' || lang === 'toml') lm = '#';
    else if (lang === 'sql') lm = '--';
    else if (lang === 'batch') lm = '::';
    else if (lang === 'powershell') lm = '#';
    const blockC = (lang === 'c' || lang === 'cpp' || lang === 'java' || lang === 'javascript' || lang === 'typescript' || lang === 'csharp' || lang === 'go' || lang === 'rust' || lang === 'css');
    const kwsRe = (LANGS[lang] && LANGS[lang].kws) ? new RegExp('\\b(' + LANGS[lang].kws + ')\\b') : null;
    const inBlock = { v: false };
    for (const line of lines) html.push(renderLine(line, lm, blockC, kwsRe, inBlock));
    return html.join('\n');
  }
  function renderLine(line, lm, blockC, kwsRe, inBlock) {
    let i = 0; const n = line.length; const out = [];
    const pushSpan = (cls, t) => out.push(t === '' ? '' : '<span class="' + cls + '">' + esc(t) + '</span>');
    while (i < n) {
      const ch = line[i]; const rest = line.slice(i);
      if (inBlock.v) {
        const end = line.indexOf('*/', i);
        if (end >= 0) { pushSpan('c', line.slice(i, end + 2)); i = end + 2; inBlock.v = false; }
        else { pushSpan('c', rest); i = n; }
        continue;
      }
      if (blockC && rest.startsWith('/*')) {
        const end = line.indexOf('*/', i + 2);
        if (end >= 0) { pushSpan('c', line.slice(i, end + 2)); i = end + 2; }
        else { pushSpan('c', rest); i = n; inBlock.v = true; }
        continue;
      }
      if (rest.startsWith(lm)) { pushSpan('c', rest); i = n; continue; }
      if (ch === '"' || ch === "'" || ch === '`') {
        const q = ch; let j = i + 1; let str = q;
        while (j < n) {
          const c2 = line[j];
          if (c2 === '\\' && j + 1 < n) { str += c2 + line[j + 1]; j += 2; continue; }
          str += c2; j++;
          if (c2 === q) break;
        }
        pushSpan('s', str); i = j; continue;
      }
      const m = /^[A-Za-z_$][A-Za-z0-9_$]*/.exec(rest);
      if (m) {
        const w = m[0];
        if (kwsRe && kwsRe.test(w)) pushSpan('k', w);
        else {
          const after = line[i + w.length];
          out.push((after === '(') ? '<span class="fn">' + esc(w) + '</span>' : esc(w));
        }
        i += w.length; continue;
      }
      const dm = /^[0-9]+(\.[0-9]+)?/.exec(rest);
      if (dm) { pushSpan('n', dm[0]); i += dm[0].length; continue; }
      out.push(esc(ch)); i++;
    }
    return out.join('');
  }

  // ---------- JSON ----------
  function jsonHtml(text) {
    try {
      const v = JSON.parse(text);
      const pretty = JSON.stringify(v, null, 2);
      // 单次扫描着色。旧实现用 4 个连续 replace，数字/true/null 的正则会再次命中
      // 已被包成字符串 span 的内容（如 "value 123" 里的 123），导致颜色错乱。
      const escJson = (x) => String(x).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
      const src = pretty.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
      let out = '<pre class="json">';
      let i = 0;
      const n = src.length;
      while (i < n) {
        const ch = src[i];
        // 字符串：从引号扫到匹配的结束引号（跳过 \\ 转义）
        if (ch === '"') {
          let j = i + 1;
          while (j < n) {
            if (src[j] === '\\') { j += 2; continue; }
            if (src[j] === '"') { j++; break; }
            j++;
          }
          const str = src.slice(i, j);
          let k = j;
          while (k < n && src[k] === ' ') k++;
          const isKey = src[k] === ':';
          out += '<span class="' + (isKey ? 'jk' : 'js') + '">' + str + '</span>';
          i = j;
          continue;
        }
        // 数字（含负号/小数/科学计数）
        if (ch === '-' || (ch >= '0' && ch <= '9')) {
          const m = /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(src.slice(i));
          if (m) { out += '<span class="jn">' + m[0] + '</span>'; i += m[0].length; continue; }
        }
        // true / false / null（只在非字符串位置出现时才可能是值）
        const kw = ['true', 'false', 'null'].find((w) => src.startsWith(w, i));
        if (kw) { out += '<span class="jb">' + kw + '</span>'; i += kw.length; continue; }
        out += escJson(ch);
        i++;
      }
      return out + '</pre>';
    } catch (e) { return null; }
  }

  // ---------- Markdown（手写，作 marked 兜底） ----------
  function inlineMd(t) {
    let s = esc(t);
    s = s.replace(/`([^`]+)`/g, (m, c) => '<code>' + esc(c) + '</code>');
    s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    s = s.replace(/(^|[^*])\*([^*\s][^*]*)\*/g, '$1<em>$2</em>');
    s = s.replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>');
    s = s.replace(/(^|[^>"'])(https?:\/\/[^\s<]+)/g, '$1<a href="$2" target="_blank" rel="noopener">$2</a>');
    return s;
  }
  function splitRow(line) { return line.trim().replace(/^\||\|$/g, '').split('|').map((s) => s.trim()); }
  function mdHtml(text) {
    const lines = String(text).replace(/\r\n/g, '\n').split('\n');
    const blocks = []; let i = 0; const n = lines.length;
    while (i < n) {
      const line = lines[i];
      const fence = /^\s*(```|~~~)\s*([\w+-]*)\s*$/.exec(line);
      if (fence) {
        const lang = fence[2].toLowerCase(); const buf = [];
        i++;
        while (i < n && !/^\s*(```|~~~)\s*$/.test(lines[i])) { buf.push(lines[i]); i++; }
        i++;
        blocks.push({ t: 'code', lang, code: buf.join('\n') });
        continue;
      }
      if (/^\s*$/.test(line)) { i++; continue; }
      const h = /^(#{1,6})\s+(.*)$/.exec(line);
      if (h) { blocks.push({ t: 'h', lv: h[1].length, txt: inlineMd(h[2]) }); i++; continue; }
      if (/^\s*([-*_])\s*(\1\s*){2,}$/.test(line)) { blocks.push({ t: 'hr' }); i++; continue; }
      if (/^\s*>\s?/.test(line)) {
        const q = [];
        while (i < n && /^\s*>\s?/.test(lines[i])) { q.push(lines[i].replace(/^\s*>\s?/, '')); i++; }
        blocks.push({ t: 'quote', txt: inlineMd(q.join('\n')) }); continue;
      }
      if (/^\s*[-*+]\s+/.test(line)) {
        const items = [];
        while (i < n && /^\s*[-*+]\s+/.test(lines[i])) { items.push(inlineMd(lines[i].replace(/^\s*[-*+]\s+/, ''))); i++; }
        blocks.push({ t: 'ul', items }); continue;
      }
      if (/^\s*\d+\.\s+/.test(line)) {
        const items = [];
        while (i < n && /^\s*\d+\.\s+/.test(lines[i])) { items.push(inlineMd(lines[i].replace(/^\s*\d+\.\s+/, ''))); i++; }
        blocks.push({ t: 'ol', items }); continue;
      }
      if (line.indexOf('|') >= 0 && i + 1 < n && /^\s*\|?[\s:|-]+\|[\s:|-]*$/.test(lines[i + 1])) {
        const header = splitRow(line); i += 2; const rows = [];
        while (i < n && lines[i].indexOf('|') >= 0 && !/^\s*\|?[\s:|-]+\|[\s:|-]*$/.test(lines[i])) { rows.push(splitRow(lines[i])); i++; }
        blocks.push({ t: 'table', header, rows }); continue;
      }
      const para = [line]; i++;
      while (i < n) {
        const nx = lines[i];
        if (/^\s*$/.test(nx) || /^(#{1,6})\s+/.test(nx) || /^\s*(```|~~~)/.test(nx) || /^\s*>\s?/.test(nx) || /^\s*[-*+]\s+/.test(nx) || /^\s*\d+\.\s+/.test(nx) || /^\s*([-*_])\s*(\1\s*){2,}$/.test(nx)) break;
        if (nx.indexOf('|') >= 0 && i + 1 < n && /^\s*\|?[\s:|-]+\|[\s:|-]*$/.test(lines[i + 1])) break;
        para.push(nx); i++;
      }
      blocks.push({ t: 'p', txt: inlineMd(para.join('\n')) });
    }
    let html = '';
    for (const b of blocks) {
      if (b.t === 'h') html += '<h' + b.lv + '>' + b.txt + '</h' + b.lv + '>';
      else if (b.t === 'p') html += '<p>' + b.txt + '</p>';
      else if (b.t === 'hr') html += '<hr>';
      else if (b.t === 'quote') html += '<blockquote>' + b.txt.replace(/\n/g, '<br>') + '</blockquote>';
      else if (b.t === 'ul') html += '<ul>' + b.items.map((x) => '<li>' + x + '</li>').join('') + '</ul>';
      else if (b.t === 'ol') html += '<ol>' + b.items.map((x) => '<li>' + x + '</li>').join('') + '</ol>';
      else if (b.t === 'code') html += '<pre><code>' + colorize(b.code, b.lang && LANGS[b.lang] ? b.lang : '') + '</code></pre>';
      else if (b.t === 'table') {
        html += '<table><thead><tr>' + b.header.map((c) => '<th>' + inlineMd(c) + '</th>').join('') + '</tr></thead><tbody>'
          + b.rows.map((r) => '<tr>' + r.map((c) => '<td>' + inlineMd(c) + '</td>').join('') + '</tr>').join('') + '</tbody></table>';
      }
    }
    return '<div class="md">' + html + '</div>';
  }

  // ---------- 渲染内核 ----------
  const HAS_MARKED = typeof window.marked === 'function' || (typeof window.marked === 'object' && window.marked && typeof window.marked.parse === 'function');
  const HAS_HLJS = typeof window.hljs === 'object' && window.hljs && typeof window.hljs.highlightElement === 'function';
  const HAS_H2C = typeof window.html2canvas === 'function';
  const HAS_ZIP = typeof window.JSZip === 'function';

  function hljsLang(lang) {
    if (!HAS_HLJS) return null;
    try { return window.hljs.getLanguage(lang) ? lang : null; } catch (e) { return null; }
  }
  function highlightCodeBlocks(root) {
    if (!HAS_HLJS || !root) return;
    try { root.querySelectorAll('pre code').forEach((el) => { window.hljs.highlightElement(el); }); } catch (e) {}
  }
  // marked 会把 Markdown 中的原始 HTML 直接输出，且结果通过 innerHTML 注入扩展页。
  // MV3 CSP 挡住了内联脚本，但挡不住 <img src="https://remote/?x=秘密"> 这类外泄与 iframe 遮挡，
  // 所以这里做一次标签/属性级净化（不引入 DOMPurify 依赖）。
  const BAD_TAGS = 'script,style,iframe,object,embed,form,base,meta,link';
  function sanitizeHtml(html) {
    const tpl = document.createElement('template');
    tpl.innerHTML = String(html == null ? '' : html);
    tpl.content.querySelectorAll(BAD_TAGS).forEach((n) => n.remove());
    tpl.content.querySelectorAll('*').forEach((el) => {
      for (const attr of Array.from(el.attributes)) {
        const name = attr.name.toLowerCase();
        const val = String(attr.value || '').trim();
        if (name.indexOf('on') === 0) {
          el.removeAttribute(attr.name); // onerror/onload 等事件属性
        } else if (
          (name === 'href' || name === 'src' || name === 'xlink:href' || name === 'action') &&
          /^(javascript|vbscript|data:text\/html)/i.test(val)
        ) {
          el.removeAttribute(attr.name);
        } else if (name === 'style' && /expression\s*\(|javascript:/i.test(val)) {
          el.removeAttribute(attr.name);
        }
      }
      // 远程资源拦截：恶意 md 可用 <img src="https://evil/?x=内容"> 外泄信息。
      // 本地文件阅读场景下远程图片本就少见，data: 内联图片保留。
      const REMOTE = /^\s*(https?:)?\/\//i;
      if (['IMG', 'SOURCE', 'VIDEO', 'AUDIO', 'TRACK'].indexOf(el.tagName) >= 0) {
        const src = el.getAttribute('src');
        if (src && REMOTE.test(src) && !/^\s*data:/i.test(src)) {
          el.setAttribute('alt', (el.getAttribute('alt') || '') + '[远程资源已阻止]');
          el.removeAttribute('src');
        }
      }
      if (el.tagName === 'A' && el.getAttribute('target') === '_blank') {
        el.setAttribute('rel', 'noopener noreferrer');
      }
    });
    return tpl.innerHTML;
  }

  function mdRender(text) {
    if (HAS_MARKED) {
      try {
        // 剔除垂直制表符：marked 18.0.0-18.0.1 存在「制表符+垂直制表符+换行」触发无限递归的 DoS（CVE-2026-41680）。
        // 本项目用 12.0.2，未见该问题；垂直制表符在 Markdown 中无意义，提前剔除成本为零。
        const safe = String(text).replace(new RegExp(String.fromCharCode(11), 'g'), '');
        return '<div class="md">' + sanitizeHtml(window.marked.parse(safe, { gfm: true, breaks: false })) + '</div>';
      } catch (e) {}
    }
    return mdHtml(text);
  }
  function codeRender(code, lang) {
    if (HAS_HLJS) {
      const hl = hljsLang(lang);
      try {
        if (hl) return window.hljs.highlight(code, { language: hl }).value;
        const auto = window.hljs.highlightAuto(code);
        if (auto && auto.value) return auto.value;
      } catch (e) {}
    }
    return colorize(code, lang);
  }

  // 渲染某份内容 → 返回 { html, lang }
  // 渲染上限：20MB 上限是"能读进来"，但整文件丢进高亮/正则会把页面卡死。
  // 超过阈值只渲染头部，并明确提示（完整内容仍在内存里，导出/复制不受影响）。
  const RENDER_MAX_CHARS = 1200000;
  // ZIP 导出是"逐张累积在内存里"的：每张海报的 base64 都留在 JSZip 中，
  // 最后 generateAsync 还要再复制一份。标签多时内存会翻倍增长，因此设总量上限。
  const ZIP_TOTAL_MAX = 80 * 1024 * 1024;
  const RENDER_MAX_LINES = 30000;

  function renderToHtml(name, text) {
    const ext = extOf(name); const lang = langOf(ext);
    const src = String(text == null ? '' : text);
    let body = src;
    let clipped = '';
    if (src.length > RENDER_MAX_CHARS) {
      body = src.slice(0, RENDER_MAX_CHARS);
      clipped = '字符';
    }
    const lines = body.split('\n');
    if (lines.length > RENDER_MAX_LINES) {
      body = lines.slice(0, RENDER_MAX_LINES).join('\n');
      clipped = '行';
    }
    const banner = clipped
      ? '<div style="background:#fff7e6;color:#8a5a00;border:1px solid #f0c98a;border-radius:6px;padding:8px 10px;margin-bottom:10px;font-size:12px;">' +
        '文件较大，仅渲染前 ' + (clipped === '行' ? RENDER_MAX_LINES + ' 行' : RENDER_MAX_CHARS + ' 字符') +
        '（共 ' + src.length + ' 字符 / ' + src.split('\n').length + ' 行）。完整内容仍可导出或复制。</div>'
      : '';
    if (lang === 'markdown') { return { html: banner + mdRender(body), lang }; }
    if (lang === 'json') {
      const j = jsonHtml(body);
      if (j) return { html: banner + j, lang };
    }
    if (lang) return { html: banner + '<pre style="margin:0;"><code>' + codeRender(body, lang) + '</code></pre>', lang };
    return { html: banner + '<pre style="margin:0;white-space:pre-wrap;word-break:break-all;">' + esc(body) + '</pre>', lang: null };
  }

  // ---------- 多标签管理 ----------
  const tabs = []; // { id, name, text, ext, lang, html }
  let activeId = null;
  let tabsEnabled = true;
  try { const v = localStorage.getItem(SET_KEY); if (v !== null) tabsEnabled = v !== '0'; } catch (e) {}

  function applySwitchUI() {
    const sw = $('swTabs');
    sw.className = 'switch' + (tabsEnabled ? ' on' : '');
  }
  function saveSwitch() { try { localStorage.setItem(SET_KEY, tabsEnabled ? '1' : '0'); } catch (e) {} }

  function baseName(name) { const i = String(name).lastIndexOf('.'); return i > 0 ? String(name).slice(0, i) : String(name); }

  function newId() { return 't' + Date.now() + '_' + Math.random().toString(36).slice(2, 7); }

  function renderTabbar() {
    const bar = $('tabbar');
    if (tabsEnabled && tabs.length > 0) {
      bar.style.display = 'flex';
      bar.innerHTML = tabs.map((t) =>
        '<div class="ftab' + (t.id === activeId ? ' on' : '') + '" data-id="' + t.id + '" draggable="true">'
        + '<span class="nm" title="' + esc(t.name) + '">' + esc(t.name) + '</span>'
        + '<span class="x" data-x="' + t.id + '" title="关闭">✕</span></div>'
      ).join('') + '<span class="hint">' + tabs.length + ' 个文件（可拖拽排序）</span>';
    } else {
      bar.style.display = 'none';
      bar.innerHTML = '';
    }
  }
  function renderPanes() {
    const panes = $('panes');
    if (tabs.length === 0) {
      panes.innerHTML = '';
      $('drop').style.display = 'block';
      $('btnZip').style.display = 'none';
      return;
    }
    $('drop').style.display = 'none';
    $('btnZip').style.display = 'inline-block';
    // 确保每个 tab 有 pane
    for (const t of tabs) {
      if (!document.querySelector('.pane[data-id="' + t.id + '"]')) {
        const d = document.createElement('div');
        d.className = 'pane' + (t.id === activeId ? ' on' : '');
        d.dataset.id = t.id;
        const engine = HAS_MARKED ? 'marked ✓' : 'marked ✗(降级)';
        d.innerHTML = '<div class="pmeta"><span>文件：<b>' + esc(t.name) + '</b></span>'
          + (t.lang ? '<span>语言：<b>' + esc(t.lang) + '</b> · 扩展名：.' + esc(t.ext) + '</span>' : '<span>扩展名：' + (esc(t.ext) || '(无)') + '</span>')
          + '<span>引擎：' + engine + '</span></div>'
          + '<div class="pbar">'
          + '<button class="btn sec" data-a="preview">预览</button>'
          + '<button class="btn sec" data-a="html">导出 HTML</button>'
          + '<button class="btn sec" data-a="poster">导出海报图</button>'
          + '<button class="btn g" data-a="copy">复制全文</button>'
          + '</div>'
          + '<div class="pout' + (t.lang === 'json' || t.lang === 'markdown' ? '' : ' plain') + '"></div>';
        panes.appendChild(d);
      }
      const p = document.querySelector('.pane[data-id="' + t.id + '"]');
      p.className = 'pane' + (t.id === activeId ? ' on' : '');
      const out = p.querySelector('.pout');
      if (!out.dataset.rendered || out.dataset.rendered !== t.id) {
        out.innerHTML = t.html;
        highlightCodeBlocks(out);
        out.dataset.rendered = t.id;
      }
    }
    // 删除已关闭 tab 的 pane
    const alive = new Set(tabs.map((t) => t.id));
    document.querySelectorAll('.pane').forEach((p) => { if (!alive.has(p.dataset.id)) p.remove(); });
    renderToc();
  }
  // 左侧目录导航：从当前活动 md 文档提取 h1-h6 标题
  function renderToc() {
    const toc = $('toc');
    const t = activeTab();
    const p = document.querySelector('.pane[data-id="' + activeId + '"]');
    if (!t || !p || t.lang !== 'markdown') { toc.style.display = 'none'; toc.innerHTML = ''; return; }
    const out = p.querySelector('.pout');
    if (!out) { toc.style.display = 'none'; toc.innerHTML = ''; return; }
    const heads = out.querySelectorAll('h1, h2, h3, h4, h5, h6');
    if (!heads.length) { toc.style.display = 'none'; toc.innerHTML = ''; return; }
    // 给标题补 id（用于锚点跳转）
    const items = [];
    let seq = 0;
    heads.forEach((h) => {
      if (!h.id) h.id = 'toc-' + (++seq) + '-' + (h.textContent || '').slice(0, 8).replace(/\s/g, '');
      const lv = parseInt(h.tagName.slice(1), 10);
      items.push({ id: h.id, lv, txt: (h.textContent || '').trim() });
    });
    toc.innerHTML = '<div class="toc-t">目录</div>'
      + items.map((it) => '<div class="toc-it lv' + it.lv + '" data-t="' + esc(it.id) + '" style="padding-left:' + (it.lv * 10) + 'px;">' + esc(it.txt) + '</div>').join('');
    toc.style.display = 'block';
  }
  function activate(id) {
    activeId = id;
    renderTabbar();
    renderPanes();
  }
  function openFile(name, text, size, sourceNote) {
    const ext = extOf(name); const lang = langOf(ext);
    const { html } = renderToHtml(name, text);
    if (!tabsEnabled && tabs.length > 0) {
      // 单标签模式：覆盖现有内容
      const t = tabs[0];
      t.name = name; t.text = text; t.ext = ext; t.lang = lang; t.html = html;
      const out = document.querySelector('.pane[data-id="' + t.id + '"] .pout');
      if (out) { out.dataset.rendered = ''; }
      activate(t.id);
    } else {
      const t = { id: newId(), name, text, ext, lang, html };
      tabs.push(t);
      activate(t.id);
    }
    if (size) {
      // 更新 meta 来源提示（附加到当前 pane）
      const p = document.querySelector('.pane[data-id="' + activeId + '"] .pmeta');
      if (p && sourceNote) p.innerHTML += '<span style="color:#2e7d32;">' + esc(sourceNote) + '</span>';
    }
  }

  // ---------- 导出 / 预览 ----------
  function activeTab() { return tabs.find((t) => t.id === activeId); }
  function activeOut() {
    const p = document.querySelector('.pane[data-id="' + activeId + '"]');
    return p ? p.querySelector('.pout') : null;
  }
  function buildHtmlDoc(name, innerHtml) {
    const css = [
      'body{font-family:"Microsoft YaHei",Consolas,sans-serif;color:#333;font-size:14px;line-height:1.7;margin:20px;word-break:break-word;}',
      'h1{font-size:1.5em;border-bottom:1px solid #e3e7f0;padding-bottom:6px;margin:18px 0 10px;}',
      'h2{font-size:1.3em;border-bottom:1px solid #eef1f7;padding-bottom:4px;margin:16px 0 8px;}',
      'h3{font-size:1.15em;margin:14px 0 6px;}h4{font-size:1.05em;margin:12px 0 4px;}',
      'p{margin:8px 0;}ul,ol{margin:6px 0 6px 24px;}li{margin:3px 0;}',
      'blockquote{border-left:4px solid #4a7dff;background:#f2f5fd;padding:6px 12px;margin:10px 0;color:#445;}',
      'code{background:#eef1f6;border-radius:3px;padding:1px 5px;font-family:Consolas,monospace;font-size:90%;color:#c7254e;}',
      'pre{background:#1f2d3d;color:#d6e2f0;border-radius:6px;padding:12px 14px;overflow:auto;margin:10px 0;line-height:1.55;}',
      'pre code{background:none;color:inherit;padding:0;font-size:13px;}',
      'table{border-collapse:collapse;margin:10px 0;width:100%;display:table;}',
      'th,td{border:1px solid #dde3ee;padding:5px 10px;text-align:left;}',
      'th{background:#f0f3fa;}tr:nth-child(even){background:#fafbfe;}',
      'hr{border:none;border-top:1px solid #dfe3ee;margin:14px 0;}a{color:#4a7dff;}',
      'pre code.hljs{display:block;overflow-x:auto;padding:1em;}code.hljs{padding:3px 5px;}',
      '.hljs-comment,.hljs-quote{color:#6a737d;font-style:italic}.hljs-keyword,.hljs-selector-tag,.hljs-subst{color:#d73a49;font-weight:600}',
      '.hljs-string,.hljs-doctag,.hljs-regexp{color:#188038}.hljs-number,.hljs-literal,.hljs-variable,.hljs-template-variable,.hljs-tag .hljs-attr{color:#b06000}',
      '.hljs-title,.hljs-section,.hljs-selector-id{color:#0b5394}.hljs-type,.hljs-class .hljs-title{color:#7c3aed}.hljs-attr,.hljs-attribute,.hljs-symbol,.hljs-bullet{color:#0b5394}',
      '.hljs-built_in,.hljs-builtin-name{color:#0b5394}.hljs-meta{color:#b06000}.hljs-addition{color:#188038}.hljs-deletion{color:#c62828}',
      'pre.json{background:#fafbfe;border:1px solid #e3e7f0;border-radius:6px;padding:12px;overflow:auto;}',
      '.jk{color:#0b5394}.js{color:#188038}.jn{color:#b06000}.jb{color:#a71d5d;font-weight:600}.jp{color:#999}',
    ].join('\n');
    const title = baseName(name);
    return '<!DOCTYPE html>\n<html lang="zh-CN">\n<head>\n<meta charset="UTF-8">\n<title>'
      + esc(title) + '</title>\n<style>' + css + '</style>\n</head>\n<body>\n' + innerHtml + '\n</body>\n</html>';
  }
  function dlBlob(filename, content, mime) {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = filename;
    document.body.appendChild(a); a.click();
    setTimeout(() => { URL.revokeObjectURL(url); a.remove(); }, 500);
  }
  function flashBtn(b, txt) {
    const old = b.textContent; b.textContent = txt || '已导出 ✓';
    setTimeout(() => { b.textContent = old; }, 1200);
  }
  function downloadHtml(tab) { dlBlob(baseName(tab.name) + '.html', buildHtmlDoc(tab.name, tab.html), 'text/html;charset=utf-8'); }
  // 海报导出：Chrome 的 canvas 单边上限约 16000px，超了会得到空白图或直接失败。
  // 这里按内容高度自动降倍率；降到 0.5 仍超限就明确拒绝，而不是"点了没反应"。
  const CANVAS_MAX_PX = 16000;
  function pickPosterScale(node) {
    const w = Math.max(1, node.offsetWidth || 900);
    const h = Math.max(1, node.scrollHeight || 2000);
    let scale = 2;
    while (scale > 0.5 && (w * scale > CANVAS_MAX_PX || h * scale > CANVAS_MAX_PX)) scale -= 0.25;
    if (w * scale > CANVAS_MAX_PX || h * scale > CANVAS_MAX_PX) return 0;
    return Math.round(scale * 100) / 100;
  }

  function posterTooLarge() {
    alert('内容过长，无法生成海报（超出画布上限）。建议改用「导出 HTML」或分段阅读。');
    return null;
  }

  async function genPoster(tab, exportIt) {
    const out = activeOut();
    if (!out || !out.innerHTML) { return null; }
    if (!HAS_H2C) { return null; }
    try {
      const node = out.cloneNode(true);
      node.style.cssText = 'position:absolute;left:-9999px;top:0;width:' + Math.max(700, Math.min(1200, window.innerWidth - 60)) + 'px;background:#fff;padding:20px;margin:0;';
      document.body.appendChild(node);
      const scale1 = pickPosterScale(node);
      if (!scale1) { node.remove(); return posterTooLarge(); }
      const canvas = await window.html2canvas(node, { backgroundColor: '#ffffff', scale: scale1, logging: false });
      node.remove();
      if (exportIt) {
        const a = document.createElement('a');
        a.href = canvas.toDataURL('image/png');
        a.download = baseName(tab.name) + '.png';
        document.body.appendChild(a); a.click();
        setTimeout(() => a.remove(), 500);
        return null;
      }
      return canvas.toDataURL('image/png');
    } catch (e) {
      alert('海报生成失败：' + String((e && e.message) || e));
      return null;
    }
  }

  // 批量导出 ZIP：mode = 'html' | 'poster'
  async function exportZip(mode) {
    if (!HAS_ZIP) { alert('ZIP 组件未加载'); return; }
    if (tabs.length === 0) return;
    const btn = $('btnZip');
    const oldText = btn.textContent; btn.textContent = '打包中…';
    try {
      let zip = new window.JSZip();
      const used = new Set();
      let accumulated = 0; // 当前这一卷已写入的原始字节数（近似）
      let part = 1;        // 卷号；超过预算自动开新卷，由插件自己下载，不需要用户分包
      const parts = [];
      // isFinal=true 表示收尾调用：此时若此前从未分卷，就用不带序号的原始文件名
      const flushPart = async (isFinal) => {
        if (accumulated === 0) return; // 没有内容可发（例如刚好在上一卷结束时用完）
        const blob = await zip.generateAsync({ type: 'blob' });
        const suffix = 'pagepilot-' + (mode === 'poster' ? 'poster' : 'html') + '-' + tabs.length + 'files';
        const name = parts.length === 0 && isFinal ? suffix + '.zip' : suffix + '-part' + part + '.zip';
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = name;
        document.body.appendChild(a);
        a.click();
        setTimeout(() => { URL.revokeObjectURL(url); a.remove(); }, 800);
        parts.push(name);
        zip = new window.JSZip();
        accumulated = 0;
        part++;
      };
      for (const t of tabs) {
        let fn = baseName(t.name);
        let k = 1;
        while (used.has(fn)) { fn = baseName(t.name) + '_' + (k++); }
        used.add(fn);
        if (mode === 'poster') {
          // 每标签独立生成海报：克隆其渲染内容为离屏节点
          if (!HAS_H2C) throw new Error('海报组件未加载');
          const tmp = document.createElement('div');
          tmp.style.cssText = 'position:absolute;left:-9999px;top:0;width:' + Math.max(700, Math.min(1200, window.innerWidth - 60)) + 'px;background:#fff;padding:20px;margin:0;';
          tmp.innerHTML = t.html;
          document.body.appendChild(tmp);
          highlightCodeBlocks(tmp);
          const scale2 = pickPosterScale(tmp);
          if (!scale2) { tmp.remove(); throw new Error('「' + t.name + '」内容过长，无法生成海报（建议改用 HTML 导出）'); }
          const canvas = await window.html2canvas(tmp, { backgroundColor: '#ffffff', scale: scale2, logging: false });
          tmp.remove();
          const b64 = canvas.toDataURL('image/png').split(',')[1];
          if (b64.length > 12 * 1024 * 1024) {
            throw new Error('「' + t.name + '」海报超过 12MB，已中止（建议单张导出或减少内容）');
          }
          if (accumulated > 0 && accumulated + b64.length > ZIP_TOTAL_MAX) {
            await flushPart(false); // 当前卷已满：先发出去，再开新卷
          }
          accumulated += b64.length;
          zip.file(fn + '.png', b64, { base64: true });
        } else {
          const doc = buildHtmlDoc(t.name, t.html);
          if (accumulated > 0 && accumulated + doc.length > ZIP_TOTAL_MAX) {
            await flushPart(false);
          }
          accumulated += doc.length;
          zip.file(fn + '.html', doc);
        }
      }
      await flushPart(true);
      btn.textContent = oldText;
      flashBtn(btn, parts.length > 1 ? '已分 ' + parts.length + ' 卷导出 ✓' : '已导出 ZIP ✓');
    } catch (e) {
      btn.textContent = oldText;
      alert('打包失败: ' + String((e && e.message) || e));
    }
  }

  // ---------- 预览弹层 ----------
  let pvMode = 'html';
  function setPvTab(mode) {
    pvMode = mode;
    $('tabHtml').className = 'tab' + (mode === 'html' ? ' on' : '');
    $('tabPoster').className = 'tab' + (mode === 'poster' ? ' on' : '');
  }
  function renderHtmlPreview() {
    $('pvDownload').style.display = 'inline-block';
    const body = $('pvBody'); body.innerHTML = '';
    const ifr = document.createElement('iframe');
    const t = activeTab();
    ifr.srcdoc = t ? buildHtmlDoc(t.name, t.html) : '';
    body.appendChild(ifr);
  }
  async function renderPosterPreview() {
    $('pvDownload').style.display = 'inline-block';
    const body = $('pvBody');
    body.innerHTML = '<div style="text-align:center;color:#888;padding:30px;">海报生成中…</div>';
    const t = activeTab();
    const dataUrl = await genPoster(t, false);
    if (!dataUrl) { body.innerHTML = '<div style="color:#c62828;padding:20px;">海报生成失败（当前内容可能不支持）</div>'; return; }
    body.innerHTML = '<div class="pv-img"><img src="' + dataUrl + '"></div>';
  }
  function showPreview() { $('mask').classList.add('on'); if (pvMode === 'html') renderHtmlPreview(); else renderPosterPreview(); }

  // ---------- 事件绑定 ----------
  $('btnFile').addEventListener('click', () => $('file').click());
  $('file').addEventListener('change', (e) => {
    const fs = e.target.files;
    if (!fs || !fs.length) return;
    Array.from(fs).forEach((f) => handleFile(f));
    e.target.value = '';
  });
  $('drop').addEventListener('click', () => $('file').click());
  const dropEl = $('drop');
  document.addEventListener('dragover', (e) => { e.preventDefault(); dropEl.classList.add('on'); });
  document.addEventListener('dragleave', (e) => { if (e.target === document.documentElement || e.relatedTarget === null) dropEl.classList.remove('on'); });
  document.addEventListener('drop', (e) => {
    e.preventDefault(); dropEl.classList.remove('on');
    const fs = e.dataTransfer && e.dataTransfer.files;
    if (fs && fs.length) Array.from(fs).forEach((f) => handleFile(f));
  });

  function handleFile(file) {
    if (!file) return;
    if (file.size > MAX_FILE) { outErr(file.name + ' 过大（' + fmtSize(file.size) + '），上限 ' + fmtSize(MAX_FILE)); return; }
    const reader = new FileReader();
    reader.onload = () => {
      const dec = decodeBytes(new Uint8Array(reader.result || new ArrayBuffer(0)));
      if (dec.binary) { outErr(file.name + ' 看起来是二进制文件（判定: ' + dec.encoding + '），不支持预览'); return; }
      openFile(file.name, dec.text, file.size, '已通过文件选择读取（' + dec.encoding + '，内容未上传）');
    };
    reader.onerror = () => outErr(file.name + ' 读取失败');
    reader.readAsArrayBuffer(file);
  }
  function outErr(msg) {
    const d = $('drop');
    d.style.display = 'block';
    d.innerHTML = '<div style="color:#c62828;">⚠ ' + esc(msg) + '</div>';
  }

  // 标签栏点击（切换 / 关闭）
  $('tabbar').addEventListener('click', (e) => {
    const x = e.target.closest('[data-x]');
    if (x) {
      e.stopPropagation();
      const id = x.getAttribute('data-x');
      const idx = tabs.findIndex((t) => t.id === id);
      if (idx >= 0) {
        tabs.splice(idx, 1);
        if (tabs.length === 0) { activeId = null; renderTabbar(); renderPanes(); return; }
        if (activeId === id) activeId = tabs[Math.max(0, idx - 1)].id;
        renderTabbar(); renderPanes();
      }
      return;
    }
    const ft = e.target.closest('.ftab');
    if (ft) activate(ft.getAttribute('data-id'));
  });

  // 标签拖拽排序
  (function () {
    const bar = $('tabbar');
    let dragId = null;
    bar.addEventListener('dragstart', (e) => {
      const ft = e.target.closest('.ftab');
      if (!ft) return;
      dragId = ft.getAttribute('data-id');
      e.dataTransfer.effectAllowed = 'move';
      try { e.dataTransfer.setData('text/plain', dragId); } catch (err) {}
      ft.style.opacity = '.5';
    });
    bar.addEventListener('dragend', () => {
      dragId = null;
      bar.querySelectorAll('.ftab').forEach((f) => { f.style.opacity = ''; f.classList.remove('drag-over'); });
    });
    bar.addEventListener('dragover', (e) => {
      if (!dragId) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      const ft = e.target.closest('.ftab');
      bar.querySelectorAll('.ftab').forEach((f) => f.classList.remove('drag-over'));
      if (ft && ft.getAttribute('data-id') !== dragId) ft.classList.add('drag-over');
    });
    bar.addEventListener('drop', (e) => {
      if (!dragId) return;
      e.preventDefault();
      const target = e.target.closest('.ftab');
      const fromIdx = tabs.findIndex((t) => t.id === dragId);
      if (fromIdx < 0) { dragId = null; return; }
      let toIdx = tabs.length - 1;
      if (target && target.getAttribute('data-id') !== dragId) {
        toIdx = tabs.findIndex((t) => t.id === target.getAttribute('data-id'));
        if (toIdx < 0) toIdx = tabs.length - 1;
      }
      const [moved] = tabs.splice(fromIdx, 1);
      tabs.splice(toIdx, 0, moved);
      dragId = null;
      renderTabbar();
      renderPanes();
    });
  })();

  // 目录点击跳转
  $('toc').addEventListener('click', (e) => {
    const it = e.target.closest('.toc-it');
    if (!it) return;
    const id = it.getAttribute('data-t');
    const h = document.getElementById(id);
    if (h) h.scrollIntoView({ behavior: 'smooth', block: 'start' });
  });

  // 每标签操作（事件委托）
  $('panes').addEventListener('click', (e) => {
    const b = e.target.closest('[data-a]');
    if (!b) return;
    const pane = e.target.closest('.pane');
    if (!pane) return;
    const id = pane.dataset.id;
    const tab = tabs.find((t) => t.id === id);
    if (!tab) return;
    const act = b.getAttribute('data-a');
    if (act === 'html') { downloadHtml(tab); flashBtn(b); }
    else if (act === 'copy') {
      window.ppCopy(tab.text).then(() => flashBtn(b, '已复制 ✓')).catch(() => ppCopyManual(tab.text));
    }
    else if (act === 'poster') { genPoster(tab, true).then(() => flashBtn(b)); }
    else if (act === 'preview') { activate(id); setPvTab('html'); showPreview(); }
  });

  // 多标签开关
  $('swTabs').addEventListener('click', () => {
    tabsEnabled = !tabsEnabled;
    applySwitchUI();
    saveSwitch();
    // 关闭多标签时：只保留当前活动标签
    if (!tabsEnabled && tabs.length > 1) {
      const keep = activeTab();
      tabs.length = 0;
      if (keep) tabs.push(keep);
      activeId = keep ? keep.id : null;
      renderTabbar(); renderPanes();
    } else { renderTabbar(); }
  });

  // 批量导出：点按钮弹窗选择类型
  $('btnZip').addEventListener('click', () => { if (tabs.length) $('zipMask').classList.add('on'); });
  $('zipOptHtml').addEventListener('click', () => { $('zipMask').classList.remove('on'); exportZip('html'); });
  $('zipOptPoster').addEventListener('click', () => { $('zipMask').classList.remove('on'); exportZip('poster'); });
  $('zipOptCancel').addEventListener('click', () => $('zipMask').classList.remove('on'));
  $('zipMask').addEventListener('click', (e) => { if (e.target === $('zipMask')) $('zipMask').classList.remove('on'); });

  // 预览弹层按钮
  $('tabHtml').addEventListener('click', () => { setPvTab('html'); renderHtmlPreview(); });
  $('tabPoster').addEventListener('click', () => { setPvTab('poster'); renderPosterPreview(); });
  $('pvClose').addEventListener('click', () => $('mask').classList.remove('on'));
  $('mask').addEventListener('click', (e) => { if (e.target === $('mask')) $('mask').classList.remove('on'); });
  $('pvDownload').addEventListener('click', () => {
    const t = activeTab(); if (!t) return;
    if (pvMode === 'html') downloadHtml(t);
    else genPoster(t, true);
  });

  // 按路径读取
  async function readByPath() {
    let p = $('path').value.trim();
    if (!p) { outErr('请先输入本地文件路径'); return; }
    const conf = await bridgeConf();
    const url = conf.url;
    if (!url) { outErr('未检测到本地桥。请先运行 start-bridge.bat（Windows）或 start-bridge.sh（macOS/Linux）启动桥服务。'); return; }
    try {
      const resp = await fetch(url + '/api/readfile?token=' + encodeURIComponent(conf.token || ''), {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: p, maxBytes: MAX_FILE }),
      });
      const d = await resp.json().catch(() => ({}));
      if (!resp.ok || !d.ok) { outErr('读取失败: ' + ((d && d.error) || resp.status)); return; }
      openFile(d.name, d.content, d.size, '已通过本地桥读取（仅本机回环，' + (d.encoding || 'utf-8') + '）');
      $('path').value = p;
    } catch (e) { outErr('桥请求失败: ' + String((e && e.message) || e)); }
  }
  $('btnPath').addEventListener('click', readByPath);
  $('path').addEventListener('keydown', (e) => { if (e.key === 'Enter') readByPath(); });

  $('btnClose').addEventListener('click', () => window.close());

  // 初始化
  applySwitchUI();
  // 标签栏贴紧顶栏下方（顶栏高度随换行变化，动态计算）
  function stickTabbar() {
    const top = $('topbar'); const bar = $('tabbar');
    if (top && bar) { bar.style.top = top.offsetHeight + 'px'; }
  }
  window.addEventListener('resize', stickTabbar);
  setTimeout(stickTabbar, 0);
  try {
    const q = new URLSearchParams(location.search);
    const pre = q.get('path');
    if (pre) { $('path').value = pre; readByPath(); }
  } catch (e) {}
  console.log('[reader] PagePilot reader.js build 20260905-tabs1 就绪 · tabsEnabled=' + tabsEnabled);
})();
