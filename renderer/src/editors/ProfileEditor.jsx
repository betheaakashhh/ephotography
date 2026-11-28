import { SETTINGS_SCHEMA } from '../../../shared/settings-schema.js';
import * as A from '../actions.js';
import { TextInput } from '../components/controls.jsx';
import { VscCloud, VscDatabase, VscPerson } from '../icons.jsx';
import { ago, initials, rupees } from '../lib/format.js';
import { useStore } from '../store.js';

const FIELDS = SETTINGS_SCHEMA.filter((s) => s.category === 'Profile');

export function ProfileEditor() {
  const settings = useStore((s) => s.settings);
  const stats = useStore((s) => s.stats);
  const sync = useStore((s) => s.sync);
  const dbDriver = useStore((s) => s.dbDriver);
  const libraryRoot = useStore((s) => s.libraryRoot);
  const name = settings['profile.studioName'] || 'Your studio';

  return (
    <div className="editor-scroll">
      <div className="doc-page narrow">
        <header className="profile-head">
          <div className="avatar xl">{initials(name)}</div>
          <div>
            <h1>{name}</h1>
            <p className="muted">{settings['profile.ownerName'] || 'Local profile on this PC'}{settings['profile.phone'] ? ` · ${settings['profile.phone']}` : ''}</p>
          </div>
        </header>
        <div className="today" style={{ marginBottom: 24 }}>
          <div>
            <b>{stats.photos ?? 0}</b>
            <span>photos</span>
          </div>
          <div>
            <b>{stats.sheets ?? 0}</b>
            <span>print sheets</span>
          </div>
          <div>
            <b>{rupees(stats.todayAmount || 0)}</b>
            <span>printed today</span>
          </div>
          <div>
            <b>{stats.cloud ?? 0}</b>
            <span>in cloud</span>
          </div>
        </div>

        <h2 className="settings-cat" style={{ marginTop: 0 }}>
          <VscPerson /> Studio details
        </h2>
        <p className="subtle" style={{ marginTop: -4 }}>Shown on print sheets (when enabled) and used for the price estimate on each sheet.</p>
        <div className="profile-form">
          {FIELDS.map((f) => (
            <div key={f.key} className={`field${f.type === 'text' ? ' span2' : ''}`}>
              <label htmlFor={`pf-${f.key}`}>{f.title}</label>
              {f.type === 'text' ? (
                <textarea id={`pf-${f.key}`} className="textarea" defaultValue={settings[f.key]} onBlur={(e) => e.target.value !== settings[f.key] && A.setSetting(f.key, e.target.value)} />
              ) : (
                <TextInput id={`pf-${f.key}`} type={f.type === 'number' ? 'number' : f.key.includes('email') ? 'email' : f.key.includes('phone') ? 'tel' : 'text'} value={String(settings[f.key] ?? '')} onCommit={(v) => A.setSetting(f.key, f.type === 'number' ? Number(v) || 0 : v)} />
              )}
            </div>
          ))}
        </div>

        <h2 className="settings-cat">
          <VscDatabase /> Data
        </h2>
        <div className="kv wide">
          <span>Library folder</span>
          <b className="mono ellipsis" title={libraryRoot}>{libraryRoot}</b>
          <span>Database</span>
          <b>SQLite ({dbDriver})</b>
          <span>Cloud</span>
          <b>
            <VscCloud style={{ verticalAlign: -2 }} /> {sync.configured ? `${sync.provider === 's3' ? 'S3 storage' : 'Synced folder'} · last sync ${ago(sync.lastSync)}` : 'Off - everything stays on this PC'}
          </b>
        </div>
        <div className="row" style={{ marginTop: 12 }}>
          <button type="button" className="btn" onClick={() => A.openSettings('library.')}>
            Library settings
          </button>
          <button type="button" className="btn" onClick={() => A.setView('cloud')}>
            Cloud sync
          </button>
        </div>
      </div>
    </div>
  );
}
