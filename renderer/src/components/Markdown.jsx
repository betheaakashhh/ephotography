// Renders parsed release-notes Markdown as React elements (never as raw HTML).
import { Fragment, useMemo } from 'react';
import { invoke } from '../api.js';
import { VscCheck } from '../icons.jsx';
import { parseMarkdown } from '../lib/markdown.js';

export function openExternal(e, href) {
  e.preventDefault();
  invoke('app.openExternal', href).catch(() => {});
}

function Inlines({ nodes }) {
  return nodes.map((n, i) => {
    switch (n.t) {
      case 'text':
        return <Fragment key={i}>{n.v}</Fragment>;
      case 'code':
        return <code key={i}>{n.v}</code>;
      case 'strong':
        return (
          <strong key={i}>
            <Inlines nodes={n.c} />
          </strong>
        );
      case 'em':
        return (
          <em key={i}>
            <Inlines nodes={n.c} />
          </em>
        );
      case 'del':
        return (
          <del key={i}>
            <Inlines nodes={n.c} />
          </del>
        );
      case 'br':
        return <br key={i} />;
      case 'span':
        return (
          <span key={i}>
            <Inlines nodes={n.c} />
          </span>
        );
      case 'link':
        return (
          <a key={i} href={n.href} className={n.mention ? 'md-mention' : undefined} onClick={(e) => openExternal(e, n.href)} title={n.href} rel="noreferrer">
            <Inlines nodes={n.c} />
          </a>
        );
      default:
        return null;
    }
  });
}

function Blocks({ blocks, shift, tight }) {
  return blocks.map((b, i) => {
    switch (b.type) {
      case 'heading': {
        const level = Math.min(6, b.level + shift);
        const H = `h${level}`;
        return (
          <H key={i} className={`md-h md-h${b.level}`}>
            <Inlines nodes={b.inlines} />
          </H>
        );
      }
      case 'paragraph':
        return tight ? (
          <Fragment key={i}>
            <Inlines nodes={b.inlines} />
          </Fragment>
        ) : (
          <p key={i}>
            <Inlines nodes={b.inlines} />
          </p>
        );
      case 'list': {
        const L = b.ordered ? 'ol' : 'ul';
        const isTask = b.items.some((it) => it.checked !== null);
        return (
          <L key={i} start={b.ordered && b.start !== 1 ? b.start : undefined} className={isTask ? 'md-tasks' : undefined}>
            {b.items.map((it, j) => {
              const itemTight = it.blocks.length <= 2 && it.blocks[0]?.type === 'paragraph';
              return (
                <li key={j}>
                  {it.checked !== null && (
                    <span className={`md-check${it.checked ? ' on' : ''}`} role="img" aria-label={it.checked ? 'done' : 'not done'}>
                      {it.checked && <VscCheck />}
                    </span>
                  )}
                  <Blocks blocks={it.blocks} shift={shift} tight={itemTight} />
                </li>
              );
            })}
          </L>
        );
      }
      case 'code':
        return (
          <pre key={i} className="md-pre">
            <code>{b.text}</code>
          </pre>
        );
      case 'quote':
        return (
          <blockquote key={i}>
            <Blocks blocks={b.blocks} shift={shift} />
          </blockquote>
        );
      case 'hr':
        return <hr key={i} />;
      case 'table':
        return (
          <div key={i} className="md-table-wrap">
            <table className="md-table">
              <thead>
                <tr>
                  {b.header.map((c, j) => (
                    <th key={j} style={{ textAlign: b.align[j] || 'left' }}>
                      <Inlines nodes={c} />
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {b.rows.map((r, k) => (
                  <tr key={k}>
                    {r.map((c, j) => (
                      <td key={j} style={{ textAlign: b.align[j] || 'left' }}>
                        <Inlines nodes={c} />
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );
      default:
        return null;
    }
  });
}

/** `shift` demotes headings (a release's "#" becomes h3 under the page's h1/h2). */
export function Markdown({ source, repo, shift = 2, className = '' }) {
  const blocks = useMemo(() => parseMarkdown(source, { repo }), [source, repo]);
  return (
    <div className={`markdown ${className}`}>
      <Blocks blocks={blocks} shift={shift} />
    </div>
  );
}
