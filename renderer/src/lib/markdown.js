// Small, safe Markdown parser for GitHub release notes -> plain data (rendered by Markdown.jsx).
// No HTML is ever injected: tags are dropped (their text kept), links are limited to http(s)/mailto.
// Covers what GitHub's release editor and "Generate release notes" produce: headings, lists
// (nested, ordered, task lists), bold/italic/strike, code, fences, quotes, tables, links,
// bare URLs, @mentions, PR/issue/compare links shortened like GitHub shows them.

const BLOCK_START = /^\s{0,3}(#{1,6}\s|>|`{3,}|~{3,}|([-*_])(\s*\2){2,}\s*$)/;
const LIST_ITEM = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/;
// GFM delimiter row: one or more '-' per cell (":--", "--:", ":-:"), and at least one pipe
const TABLE_SEP = /^(?=.*\|)\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;

const leading = (l) => l.match(/^\s*/)[0].replace(/\t/g, '    ').length;

export function parseMarkdown(src, opts = {}) {
  const text = String(src || '')
    .replace(/\r\n?/g, '\n')
    .replace(/<!--[\s\S]*?-->/g, '');
  return parseBlocks(text.split('\n'), opts);
}

function parseBlocks(lines, opts) {
  const blocks = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i++;
      continue;
    }
    let m;
    // fenced code
    if ((m = /^\s{0,3}(`{3,}|~{3,})\s*([\w+#.-]*)/.exec(line))) {
      const fence = m[1];
      const body = [];
      i++;
      while (i < lines.length && !new RegExp(`^\\s{0,3}${fence[0] === '`' ? '`' : '~'}{${fence.length},}\\s*$`).test(lines[i])) body.push(lines[i++]);
      i++;
      blocks.push({ type: 'code', lang: m[2] || '', text: body.join('\n') });
      continue;
    }
    // ATX heading
    if ((m = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line))) {
      blocks.push({ type: 'heading', level: m[1].length, inlines: parseInline(m[2], opts) });
      i++;
      continue;
    }
    // horizontal rule
    if (/^\s{0,3}([-*_])(\s*\1){2,}\s*$/.test(line)) {
      blocks.push({ type: 'hr' });
      i++;
      continue;
    }
    // blockquote
    if (/^\s{0,3}>/.test(line)) {
      const body = [];
      while (i < lines.length && lines[i].trim() && (/^\s{0,3}>/.test(lines[i]) || !BLOCK_START.test(lines[i]))) {
        body.push(lines[i].replace(/^\s{0,3}>\s?/, ''));
        i++;
      }
      blocks.push({ type: 'quote', blocks: parseBlocks(body, opts) });
      continue;
    }
    // list
    if (LIST_ITEM.test(line)) {
      const r = parseList(lines, i, opts);
      blocks.push(r.block);
      i = r.next;
      continue;
    }
    // table
    if (line.includes('|') && i + 1 < lines.length && TABLE_SEP.test(lines[i + 1])) {
      const cells = (l) =>
        l
          .trim()
          .replace(/^\|/, '')
          .replace(/\|$/, '')
          .split(/(?<!\\)\|/)
          .map((c) => parseInline(c.trim().replace(/\\\|/g, '|'), opts));
      const header = cells(line);
      const align = lines[i + 1]
        .trim()
        .replace(/^\|/, '')
        .replace(/\|$/, '')
        .split('|')
        .map((c) => (/^\s*:-+:\s*$/.test(c) ? 'center' : /^\s*-+:\s*$/.test(c) ? 'right' : null));
      const rows = [];
      i += 2;
      while (i < lines.length && lines[i].trim() && lines[i].includes('|')) rows.push(cells(lines[i++]));
      blocks.push({ type: 'table', header, align, rows });
      continue;
    }
    // paragraph (+ setext heading)
    const para = [];
    while (i < lines.length && lines[i].trim() && !(para.length && (BLOCK_START.test(lines[i]) || LIST_ITEM.test(lines[i])))) {
      if (para.length && /^\s{0,3}(=+|-+)\s*$/.test(lines[i])) {
        blocks.push({ type: 'heading', level: lines[i].trim()[0] === '=' ? 1 : 2, inlines: parseInline(para.join(' '), opts) });
        para.length = 0;
        i++;
        break;
      }
      para.push(lines[i]);
      i++;
    }
    if (para.length) blocks.push({ type: 'paragraph', inlines: parseInline(joinParagraph(para), opts) });
  }
  return blocks;
}

// soft line breaks become spaces; two trailing spaces or a backslash = hard break
function joinParagraph(lines) {
  return lines
    .map((l, idx) => {
      const t = l.trim();
      if (idx === lines.length - 1) return t;
      return / {2,}$/.test(l) || /\\$/.test(t) ? t.replace(/\\$/, '') + '<br>' : t + ' ';
    })
    .join('');
}

function parseList(lines, start, opts) {
  const first = LIST_ITEM.exec(lines[start]);
  const indent = leading(first[1]);
  const ordered = /\d/.test(first[2]);
  const startNum = ordered ? parseInt(first[2], 10) : null;
  const items = [];
  let i = start;
  while (i < lines.length) {
    const m = LIST_ITEM.exec(lines[i]);
    if (!m || leading(m[1]) !== indent || /\d/.test(m[2]) !== ordered) break;
    const item = [m[3]];
    i++;
    while (i < lines.length) {
      const l = lines[i];
      if (!l.trim()) {
        const next = lines.slice(i + 1).find((x) => x.trim());
        if (next !== undefined && leading(next) > indent) {
          item.push('');
          i++;
          continue;
        }
        break;
      }
      if (leading(l) > indent) {
        item.push(l);
        i++;
        continue;
      }
      if (LIST_ITEM.test(l) || BLOCK_START.test(l)) break;
      item.push(l); // lazy continuation
      i++;
    }
    items.push(item);
  }
  const parsed = items.map((it) => {
    const rest = it.slice(1);
    const ind = Math.min(...rest.filter((l) => l.trim()).map(leading), Infinity);
    const body = [it[0], ...rest.map((l) => (Number.isFinite(ind) ? l.replace(new RegExp(`^\\s{0,${ind}}`), '') : l))];
    let checked = null;
    const t = /^\[( |x|X)\]\s+/.exec(body[0]);
    if (t) {
      checked = t[1] !== ' ';
      body[0] = body[0].slice(t[0].length);
    }
    return { checked, blocks: parseBlocks(body, opts) };
  });
  return { block: { type: 'list', ordered, start: startNum, items: parsed }, next: i };
}

// --------------------------------------------------------------------- inline
export function safeHref(href) {
  const h = String(href || '').trim();
  if (/^https?:\/\//i.test(h) || /^mailto:/i.test(h)) return h;
  return null; // relative / javascript: / data: -> rendered as plain text
}

/** GitHub-style short labels for bare GitHub URLs. */
export function linkLabel(url, opts = {}) {
  let m;
  if ((m = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/(?:pull|issues)\/(\d+)\/?(?:#.*)?$/.exec(url))) {
    const same = opts.repo && `${m[1]}/${m[2]}`.toLowerCase() === opts.repo.toLowerCase();
    return same ? `#${m[3]}` : `${m[1]}/${m[2]}#${m[3]}`;
  }
  if ((m = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/compare\/([^\s?#]+)$/.exec(url))) return m[1];
  if ((m = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/commit\/([0-9a-f]{7})[0-9a-f]*$/.exec(url))) return m[1];
  return url;
}

export function parseInline(src, opts = {}) {
  const out = [];
  let buf = '';
  const flush = () => {
    if (buf) out.push({ t: 'text', v: buf });
    buf = '';
  };
  const link = (href, children) => {
    const safe = safeHref(href);
    if (!safe) return children.length ? { t: 'span', c: children } : { t: 'text', v: href };
    return { t: 'link', href: safe, c: children.length ? children : [{ t: 'text', v: linkLabel(safe, opts) }] };
  };
  const s = String(src || '');
  let i = 0;
  while (i < s.length) {
    const rest = s.slice(i);
    const prev = i > 0 ? s[i - 1] : '';
    const ch = s[i];
    let m;
    if (ch === '\\' && /[\\`*_{}[\]()#+\-.!~>|<]/.test(s[i + 1] || '')) {
      buf += s[i + 1];
      i += 2;
      continue;
    }
    if (ch === '`' && (m = /^(`+)([^`]|[^`][\s\S]*?[^`])\1(?!`)/.exec(rest))) {
      flush();
      out.push({ t: 'code', v: m[2].length > 2 && m[2][0] === ' ' && m[2].at(-1) === ' ' ? m[2].slice(1, -1) : m[2] });
      i += m[0].length;
      continue;
    }
    if (ch === '<') {
      if ((m = /^<br\s*\/?>/i.exec(rest))) {
        flush();
        out.push({ t: 'br' });
        i += m[0].length;
        continue;
      }
      if ((m = /^<((?:https?:\/\/|mailto:)[^>\s]+)>/i.exec(rest))) {
        flush();
        out.push(link(m[1], []));
        i += m[0].length;
        continue;
      }
      if ((m = /^<\/?[A-Za-z][\w-]*(\s[^>]*)?\/?>/.exec(rest))) {
        i += m[0].length; // drop raw HTML tags, keep their text
        continue;
      }
    }
    if (ch === '!' && (m = /^!\[([^\]]*)\]\(((?:[^()\s]|\([^()\s]*\))+)(?:\s+"[^"]*")?\)/.exec(rest))) {
      flush();
      out.push(link(m[2], [{ t: 'text', v: m[1] ? `Image: ${m[1]}` : 'Image' }]));
      i += m[0].length;
      continue;
    }
    if (ch === '[' && (m = /^\[((?:[^[\]]|\[[^\]]*\])+)\]\(((?:[^()\s]|\([^()\s]*\))+)(?:\s+"[^"]*")?\)/.exec(rest))) {
      flush();
      out.push(link(m[2], parseInline(m[1], opts)));
      i += m[0].length;
      continue;
    }
    if ((ch === '*' || ch === '_') && rest[1] === ch && (m = /^(\*\*|__)(?=\S)([\s\S]*?\S)\1(?!\1)/.exec(rest)) && !(ch === '_' && /\w/.test(prev)) && !(ch === '_' && /\w/.test(s[i + m[0].length] || ''))) {
      flush();
      out.push({ t: 'strong', c: parseInline(m[2], opts) });
      i += m[0].length;
      continue;
    }
    if (ch === '~' && (m = /^~~(?=\S)([\s\S]*?\S)~~/.exec(rest))) {
      flush();
      out.push({ t: 'del', c: parseInline(m[1], opts) });
      i += m[0].length;
      continue;
    }
    if ((ch === '*' || ch === '_') && (m = /^([*_])(?=\S)((?:[^*_]|\*\*[^*]+\*\*|__[^_]+__)*?\S)\1(?![*_])/.exec(rest)) && !(ch === '_' && (/\w/.test(prev) || /\w/.test(s[i + m[0].length] || '')))) {
      flush();
      out.push({ t: 'em', c: parseInline(m[2], opts) });
      i += m[0].length;
      continue;
    }
    if ((ch === 'h' || ch === 'H') && !/[\w/]/.test(prev) && (m = /^https?:\/\/[^\s<>]*[^\s<>.,;:!?'")\]*_]/i.exec(rest))) {
      flush();
      out.push(link(m[0], []));
      i += m[0].length;
      continue;
    }
    if (ch === '@' && !/[\w`]/.test(prev) && (m = /^@([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))(?![\w-])/.exec(rest))) {
      flush();
      out.push({ t: 'link', href: `https://github.com/${m[1]}`, c: [{ t: 'text', v: m[0] }], mention: true });
      i += m[0].length;
      continue;
    }
    buf += ch;
    i++;
  }
  flush();
  return out;
}

/** Plain text of parsed inlines (for titles / aria labels). */
export function inlineText(nodes) {
  return (nodes || []).map((n) => (n.t === 'text' || n.t === 'code' ? n.v : n.t === 'br' ? ' ' : inlineText(n.c))).join('');
}
