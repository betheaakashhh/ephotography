// Release-notes Markdown parser (what GitHub's release editor / "Generate release notes" produce).
import test from 'node:test';
import assert from 'node:assert/strict';
import { inlineText, linkLabel, parseInline, parseMarkdown, safeHref } from '../src/lib/markdown.js';

const GENERATED = `<!-- Release notes generated using configuration in .github/release.yml -->
## What's Changed
### Fixes 🐛
* GPU out-of-memory now falls back to CPU by @betheaakashhh in https://github.com/betheaakashhh/ephotography-studio/pull/12
* Fix 2×2 in visa size (50.8 mm) by @betheaakashhh in https://github.com/betheaakashhh/ephotography-studio/pull/14

## New Contributors
* @someone made their first contribution in https://github.com/betheaakashhh/ephotography-studio/pull/13

**Full Changelog**: https://github.com/betheaakashhh/ephotography-studio/compare/v2.0.0...v2.1.0`;

test('GitHub generated notes: headings, list items, mentions, short PR and compare links', () => {
  const b = parseMarkdown(GENERATED, { repo: 'betheaakashhh/ephotography-studio' });
  assert.deepEqual(b.map((x) => x.type), ['heading', 'heading', 'list', 'heading', 'list', 'paragraph']);
  assert.equal(inlineText(b[1].inlines), 'Fixes 🐛');
  const item = b[2].items[0].blocks[0].inlines;
  const links = item.filter((n) => n.t === 'link');
  assert.equal(links[0].href, 'https://github.com/betheaakashhh');
  assert.equal(links[0].mention, true);
  assert.equal(inlineText(links[1].c), '#12');
  const last = b[5].inlines;
  assert.equal(last[0].t, 'strong');
  assert.equal(inlineText(last.at(-1).c), 'v2.0.0...v2.1.0');
  assert.ok(!JSON.stringify(b).includes('generated using'), 'HTML comments removed');
});

test('hand-written notes: nested + ordered + task lists, code, quotes, rules, tables', () => {
  const md = [
    '# ePhotography Studio 2.1',
    'Big update for **busy** studios.  ',
    'Second line after a hard break.',
    '',
    '- Cloud setup guide',
    '  - Google Drive',
    '  - OneDrive',
    '- [x] Updater',
    '- [ ] Dark mode tweaks',
    '',
    '3. third',
    '4. fourth',
    '',
    '> **Note** restart once after installing',
    '',
    '---',
    '',
    '```js',
    'const a = 1 < 2;',
    '```',
    '',
    '| Size | Per 4×6 |',
    '|:-----|-------:|',
    '| Passport | 8 |',
    '| Visa | 6 |',
  ].join('\n');
  const b = parseMarkdown(md);
  assert.deepEqual(b.map((x) => x.type), ['heading', 'paragraph', 'list', 'list', 'quote', 'hr', 'code', 'table']);
  assert.ok(b[1].inlines.some((n) => n.t === 'br'));
  const list = b[2];
  assert.equal(list.items.length, 3);
  assert.equal(list.items[0].blocks[1].type, 'list', 'nested list');
  assert.equal(list.items[0].blocks[1].items.length, 2);
  assert.equal(list.items[1].checked, true);
  assert.equal(list.items[2].checked, false);
  assert.equal(b[3].ordered, true);
  assert.equal(b[3].start, 3);
  assert.equal(b[6].lang, 'js');
  assert.equal(b[6].text, 'const a = 1 < 2;');
  assert.deepEqual(b[7].align, [null, 'right']);
  assert.equal(b[7].rows.length, 2);
});

test('inline: emphasis rules, code, escapes, snake_case untouched', () => {
  const n = parseInline('*it* _em_ **b** ~~old~~ `x*y` \\*lit\\* file_name_here');
  assert.deepEqual(n.map((x) => x.t), ['em', 'text', 'em', 'text', 'strong', 'text', 'del', 'text', 'code', 'text']);
  assert.equal(n.at(-1).v, ' *lit* file_name_here');
});

test('safety: no raw HTML, no javascript:/data: links', () => {
  const n = parseInline('<img src=x onerror=alert(1)>hi <script>bad()</script> [x](javascript:alert(1)) [y](data:text/html,1) <b>bold</b>');
  const json = JSON.stringify(n);
  assert.ok(!/onerror|<script|javascript:|data:text/.test(json), json);
  assert.ok(!n.some((x) => x.t === 'link'));
  assert.equal(inlineText(n).replace(/\s+/g, ' ').trim(), 'hi bad() x y bold');
  assert.equal(safeHref('https://a.b'), 'https://a.b');
  assert.equal(safeHref('/relative'), null);
});

test('bare URLs stop before punctuation; GitHub labels', () => {
  const n = parseInline('See https://example.com/a?b=1. Done');
  assert.equal(n[1].href, 'https://example.com/a?b=1');
  assert.equal(linkLabel('https://github.com/o/r/pull/5', { repo: 'o/r' }), '#5');
  assert.equal(linkLabel('https://github.com/o/r/issues/7'), 'o/r#7');
  assert.equal(linkLabel('https://github.com/o/r/commit/abcdef1234567'), 'abcdef1');
});

test('tables with short delimiter cells (:-- / --:) like GitHub', () => {
  const b = parseMarkdown('| Paper | Per sheet |\n|:--|--:|\n| 4×6 in | 8 |');
  assert.equal(b[0].type, 'table');
  assert.deepEqual(b[0].align, [null, 'right']);
  assert.equal(parseMarkdown('Title\n---')[0].type !== 'table', true, 'setext/rule is not a table');
});

test('empty / missing body', () => {
  assert.deepEqual(parseMarkdown(''), []);
  assert.deepEqual(parseMarkdown(null), []);
});
