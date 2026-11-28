import * as A from '../actions.js';
import { invoke } from '../api.js';
import { runCommand } from '../commands.js';
import { Kbd, Progress } from '../components/controls.jsx';
import { IcGrid, IcPassport, IcPrint, IcSheet, Logo, VscAdd, VscCheck, VscCloud, VscDesktopDownload, VscFolderOpened, VscSparkle, VscSymbolRuler } from '../icons.jsx';
import { ago, rupees, stripExt } from '../lib/format.js';
import { useStore } from '../store.js';

export function WelcomeEditor() {
  const stats = useStore((s) => s.stats);
  const photos = useStore((s) => s.photos);
  const photoIds = useStore((s) => s.photoIds);
  const sheets = useStore((s) => s.sheets);
  const specs = useStore((s) => s.specs);
  const models = useStore((s) => s.models);
  const settings = useStore((s) => s.settings);
  const sync = useStore((s) => s.sync);
  const version = useStore((s) => s.version);
  const installed = models.filter((m) => m.installed);
  const active = models.find((m) => m.id === settings['ai.model'] && m.installed) || installed[0];
  const recommended = models.find((m) => m.id === 'birefnet-portrait') || models[0];
  const downloading = models.find((m) => m.downloading);
  const recent = [
    ...photoIds.slice(0, 6).map((id) => ({ kind: 'photo', t: photos[id].updatedAt, p: photos[id] })),
    ...sheets.slice(0, 4).map((s) => ({ kind: 'sheet', t: s.updatedAt, s })),
  ]
    .sort((a, b) => b.t - a.t)
    .slice(0, 7);
  const india = specs.filter((s) => s.group === 'India');
  const studio = settings['profile.studioName'];

  return (
    <div className="editor-scroll">
      <div className="welcome">
        <header className="welcome-head">
          <Logo size={44} />
          <div>
            <h1>ePhotography Studio</h1>
            <p className="muted">{studio ? `${studio} · ` : ''}Passport photos, background removal and print sheets - fully offline · v{version}</p>
          </div>
        </header>

        <div className="today" role="group" aria-label="Today">
          <div>
            <b>{stats.todayPhotos ?? 0}</b>
            <span>photos today</span>
          </div>
          <div>
            <b>{stats.todaySheets ?? 0}</b>
            <span>sheets today</span>
          </div>
          <div>
            <b>{rupees(stats.todayAmount || 0)}</b>
            <span>printed today</span>
          </div>
          <div>
            <b>{stats.photos ?? 0}</b>
            <span>in library</span>
          </div>
        </div>

        <div className="welcome-cols">
          <div className="welcome-col">
            <h2>Start</h2>
            <ul className="link-list">
              <li>
                <button type="button" onClick={() => runCommand('photos.import')}>
                  <VscAdd /> Import photos…
                </button>
                <Kbd keys="Mod+O" />
              </li>
              <li>
                <button type="button" onClick={() => runCommand('photos.importFolder')}>
                  <VscFolderOpened /> Import a folder (school / office batch)…
                </button>
                <Kbd keys="Mod+Shift+O" />
              </li>
              <li>
                <button type="button" onClick={() => runCommand('view.gallery')}>
                  <IcGrid /> Open gallery
                </button>
                <Kbd keys="Mod+G" />
              </li>
              <li>
                <button type="button" onClick={() => A.newSheet()}>
                  <IcSheet /> New print sheet from selection
                </button>
                <Kbd keys="Mod+N" />
              </li>
            </ul>
            <p className="subtle" style={{ marginTop: 10 }}>Tip: drop photos anywhere on this window, or paste a folder path into the import dialog.</p>

            <h2>Recent</h2>
            {recent.length ? (
              <ul className="link-list recent">
                {recent.map((r) =>
                  r.kind === 'photo' ? (
                    <li key={'p' + r.p.id}>
                      <button type="button" onClick={() => A.openTab({ type: 'photo', ref: r.p.id }, { pinned: true })}>
                        {r.p.urls.thumb ? <img src={r.p.urls.thumb} alt="" /> : <IcPassport />}
                        {r.p.customer || stripExt(r.p.name)}
                      </button>
                      <span className="subtle">{ago(r.t)}</span>
                    </li>
                  ) : (
                    <li key={'s' + r.s.id}>
                      <button type="button" onClick={() => A.openTab({ type: 'sheet', ref: r.s.id }, { pinned: true })}>
                        <IcSheet style={{ color: 'var(--success)' }} />
                        {r.s.name}
                      </button>
                      <span className="subtle">{ago(r.t)}</span>
                    </li>
                  ),
                )}
              </ul>
            ) : (
              <p className="subtle">Nothing yet - import your first photo.</p>
            )}
          </div>

          <div className="welcome-col">
            <h2>Get set up</h2>
            <div className="walk">
              <div className={`walk-card${active ? ' done' : ''}`}>
                <span className="walk-icon">{active ? <VscCheck /> : <VscSparkle />}</span>
                <div className="grow">
                  <h3>AI background removal</h3>
                  {active ? (
                    <p>
                      <b>{active.name}</b> is installed and runs offline on this PC.
                    </p>
                  ) : downloading ? (
                    <>
                      <p>Downloading {downloading.name}…</p>
                      <Progress value={(downloading.received / downloading.total) * 100} label="Model download" />
                    </>
                  ) : (
                    <>
                      <p>One-time {recommended?.sizeMB} MB download for remove.bg-quality hair edges. Without it the classic mode only handles plain walls.</p>
                      <button type="button" className="btn primary sm" onClick={() => invoke('models.download', recommended.id)}>
                        <VscDesktopDownload /> Download {recommended?.name}
                      </button>
                    </>
                  )}
                </div>
              </div>
              <div className="walk-card">
                <span className="walk-icon">
                  <IcPassport />
                </span>
                <div className="grow">
                  <h3>Indian photo sizes built in</h3>
                  <p>Head size, margins and background follow the official rules. Pick per photo, or set the default.</p>
                  <div className="row wrap" style={{ gap: 6 }}>
                    {india.map((s) => (
                      <span key={s.id} className="badge">
                        {s.name.replace(/\s*\(.*\)/, '')} · {s.widthMm}×{s.heightMm}
                      </span>
                    ))}
                  </div>
                </div>
              </div>
              <div className="walk-card">
                <span className="walk-icon">
                  <VscSymbolRuler />
                </span>
                <div className="grow">
                  <h3>Calibrate your printer once</h3>
                  <p>Print the test page, measure the 100 mm line and enter any offset - every 35×45 mm photo then comes out exact.</p>
                  <div className="row" style={{ gap: 6 }}>
                    <button type="button" className="btn sm" onClick={() => runCommand('print.calibrate')}>
                      <IcPrint /> Print test page
                    </button>
                    <button type="button" className="btn sm ghost" onClick={() => A.openSettings('print.')}>
                      Printer settings
                    </button>
                  </div>
                </div>
              </div>
              <div className={`walk-card${sync.configured ? ' done' : ''}`}>
                <span className="walk-icon">{sync.configured ? <VscCheck /> : <VscCloud />}</span>
                <div className="grow">
                  <h3>Cloud backup (optional)</h3>
                  <p>{sync.configured ? `Connected · last sync ${ago(sync.lastSync)}` : 'Everything stays on this PC by default. Turn on to back up chosen folders or share sheets with customers.'}</p>
                  {!sync.configured && (
                    <button type="button" className="btn sm" onClick={() => A.setView('cloud')}>
                      <VscCloud /> Set up
                    </button>
                  )}
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
