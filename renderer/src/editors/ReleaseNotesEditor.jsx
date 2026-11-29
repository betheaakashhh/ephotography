// "What's new" tab - opens by itself on the first start after an update (like VS Code), and from
// Help → Show Release Notes. The text is the GitHub release you wrote for that version.
import { useCallback, useEffect, useState } from 'react';
import * as A from '../actions.js';
import { invoke } from '../api.js';
import { ToggleRow } from '../components/controls.jsx';
import { Markdown, openExternal } from '../components/Markdown.jsx';
import { Logo, VscChevronRight, VscCloudDownload, VscGithub, VscLinkExternal, VscLoading, VscRefresh, VscWarning } from '../icons.jsx';
import { useStore } from '../store.js';

/** tab ref: "2.1.0" or "2.0.0..2.1.0" (updated from 2.0.0) */
export function parseNotesRef(ref, fallback) {
  const [a, b] = String(ref || '').split('..');
  return b ? { from: a, to: b } : { from: null, to: a || fallback };
}

const fmtDate = (iso) => (iso ? new Date(iso).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' }) : null);

export function ReleaseNotesEditor({ refValue }) {
  const current = useStore((s) => s.version);
  const update = useStore((s) => s.update);
  const show = useStore((s) => s.settings['update.showReleaseNotes']);
  const { from, to } = parseNotesRef(refValue, current);
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [open, setOpen] = useState({});

  const load = useCallback(async () => {
    setLoading(true);
    try {
      setData(await invoke('update.releaseNotes', to, from));
    } catch (e) {
      setData({ releases: [], error: e.message });
    } finally {
      setLoading(false);
    }
  }, [to, from]);
  useEffect(() => {
    load();
  }, [load]);

  const releases = data?.releases || [];
  const main = releases.find((r) => r.version === to) || releases[0];
  const earlier = releases.filter((r) => r !== main);
  const repo = update?.repo || null;
  const isCurrent = to === current;
  // an update that is out (or already downloaded) - offer it here too
  const pending = update?.version && ['available', 'downloading', 'ready'].includes(update.status) ? update : null;
  const pendingIsThis = pending?.version === to;

  return (
    <div className="editor-scroll">
      <article className="doc-page narrow release-notes" aria-busy={loading}>
        <header className="rn-head">
          <Logo size={34} />
          <div className="grow">
            <div className="rn-kicker">
              {from ? `Updated from ${from}` : isCurrent ? 'Installed version' : pendingIsThis ? (pending.status === 'ready' ? 'Ready to install' : 'New version available') : 'Release notes'}
            </div>
            <h1>
              What&rsquo;s new in ePhotography Studio <span className="rn-ver">{to}</span>
            </h1>
            {main && (
              <p className="muted">
                {main.name && main.name !== `v${main.version}` ? <b className="rn-name">{main.name}</b> : null}
                {main.name && main.name !== `v${main.version}` && main.publishedAt ? ' · ' : ''}
                {main.publishedAt ? `Released ${fmtDate(main.publishedAt)}` : ''}
                {main.prerelease ? ' · Beta' : ''}
              </p>
            )}
          </div>
          <div className="row" style={{ gap: 6, flex: 'none' }}>
            {(main?.url || data?.page) && (
              <a className="btn sm" href={main?.url || data.page} onClick={(e) => openExternal(e, main?.url || data.page)}>
                <VscGithub /> View on GitHub
              </a>
            )}
          </div>
        </header>

        {pending && (
          <div className="rn-banner" role="status">
            <VscCloudDownload />
            <span className="grow">
              {pendingIsThis ? 'This version' : <>Version <b>{pending.version}</b></>}{' '}
              {pending.status === 'ready'
                ? 'is downloaded. Restart to finish updating - your photos and settings stay as they are.'
                : pending.status === 'downloading'
                  ? `is downloading (${Math.round(pending.percent || 0)}%).`
                  : 'is available.'}
            </span>
            {pending.status === 'ready' && (
              <button type="button" className="btn primary sm" onClick={A.installUpdate}>
                Restart to update
              </button>
            )}
            {pending.status === 'available' && pending.canInstall && (
              <button type="button" className="btn primary sm" onClick={A.downloadUpdate}>
                Download
              </button>
            )}
            {pending.status === 'available' && !pending.canInstall && pending.releaseUrl && (
              <a className="btn sm" href={pending.releaseUrl} onClick={(e) => openExternal(e, pending.releaseUrl)}>
                Download page
              </a>
            )}
            {!pendingIsThis && (
              <button type="button" className="btn sm" onClick={() => A.openReleaseNotes(pending.version)}>
                What&rsquo;s in {pending.version}
              </button>
            )}
          </div>
        )}

        {loading && !data && (
          <div className="rn-skeleton" aria-label="Loading release notes">
            <span style={{ width: '40%' }} />
            <span style={{ width: '92%' }} />
            <span style={{ width: '84%' }} />
            <span style={{ width: '70%' }} />
          </div>
        )}

        {!loading && !main && (
          <div className="rn-empty">
            <VscWarning />
            <div className="grow">
              <b>{data?.error ? 'Release notes could not be loaded' : `No release notes for ${to} yet`}</b>
              <p className="muted">{data?.error ? `${data.error}.` : 'They appear here once the GitHub release for this version is published.'}</p>
              <div className="row" style={{ gap: 8 }}>
                <button type="button" className="btn sm" onClick={load}>
                  <VscRefresh /> Try again
                </button>
                {data?.page && (
                  <a className="btn sm ghost" href={data.page} onClick={(e) => openExternal(e, data.page)}>
                    <VscLinkExternal /> All releases on GitHub
                  </a>
                )}
              </div>
            </div>
          </div>
        )}

        {main && (
          <>
            {data?.offline && (
              <p className="subtle rn-offline">
                <VscWarning /> Offline - showing the notes saved on this PC.{' '}
                <button type="button" className="link-btn" onClick={load}>
                  {loading ? <VscLoading className="spin" /> : 'Refresh'}
                </button>
              </p>
            )}
            {main.body.trim() ? <Markdown source={main.body} repo={repo} /> : <p className="muted">This release has no description.</p>}
          </>
        )}

        {earlier.length > 0 && (
          <section className="rn-earlier" aria-label="Earlier releases in this update">
            <h2>Also in this update</h2>
            {earlier.map((r) => (
              <div key={r.version} className={`rn-fold${open[r.version] ? ' open' : ''}`}>
                <button type="button" className="rn-fold-head" aria-expanded={!!open[r.version]} onClick={() => setOpen((o) => ({ ...o, [r.version]: !o[r.version] }))}>
                  <VscChevronRight className="chev" />
                  <b>{r.version}</b>
                  {r.name && r.name !== `v${r.version}` && <span className="muted">{r.name}</span>}
                  <span className="grow" />
                  <span className="subtle">{fmtDate(r.publishedAt)}</span>
                </button>
                {open[r.version] && (r.body.trim() ? <Markdown source={r.body} repo={repo} shift={3} /> : <p className="muted">No description.</p>)}
              </div>
            ))}
          </section>
        )}

        <footer className="rn-foot">
          <ToggleRow checked={show !== false} onChange={(v) => A.setSetting('update.showReleaseNotes', v)}>
            Show release notes after an update
          </ToggleRow>
          <button type="button" className="link-btn" onClick={() => A.checkForUpdates(true)}>
            Check for updates
          </button>
        </footer>
      </article>
    </div>
  );
}
