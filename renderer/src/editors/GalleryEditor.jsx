import { useMemo, useState } from 'react';
import * as A from '../actions.js';
import { runCommand } from '../commands.js';
import { Badge, Segmented } from '../components/controls.jsx';
import { IcSheet, VscAdd, VscCloud, VscError, VscFilter, VscLoading, VscTrash, VscWand } from '../icons.jsx';
import { stripExt } from '../lib/format.js';
import { setUi, useStore } from '../store.js';

const FILTERS = [
  { value: '', label: 'All' },
  { value: 'done', label: 'Ready' },
  { value: 'busy', label: 'Processing' },
  { value: 'new', label: 'Not processed' },
  { value: 'error', label: 'Failed' },
];

export function GalleryEditor({ folderRef }) {
  const photos = useStore((s) => s.photos);
  const photoIds = useStore((s) => s.photoIds);
  const folders = useStore((s) => s.folders);
  const selection = useStore((s) => s.ui.selection);
  const specs = useStore((s) => s.specs);
  const jobs = useStore((s) => s.jobs);
  const [q, setQ] = useState('');
  const [status, setStatus] = useState('');
  const [size, setSize] = useState(150);
  const folderId = folderRef === 'all' ? undefined : folderRef;
  const folder = folders.find((f) => f.id === folderId);

  const progress = useMemo(() => {
    const m = {};
    for (const j of jobs) for (const it of j.items || []) if (it.status === 'running') m[it.photoId] = it.progress;
    return m;
  }, [jobs]);

  const list = useMemo(() => {
    const query = q.trim().toLowerCase();
    return photoIds.filter((id) => {
      const p = photos[id];
      if (folderId !== undefined && p.folderId !== folderId) return false;
      if (status === 'busy' && !['queued', 'processing'].includes(p.status)) return false;
      if (status && status !== 'busy' && p.status !== status) return false;
      return !query || (p.name + ' ' + p.customer).toLowerCase().includes(query);
    });
  }, [photoIds, photos, folderId, status, q]);

  const selectClick = (id, e) => {
    if (folderId !== undefined) setUi({ folderId });
    A.select(id, e);
  };

  return (
    <div className="gallery" onClick={(e) => e.target === e.currentTarget && setUi({ selection: [] })}>
      <div className="pe-toolbar">
        <h2 className="gal-title">{folder ? folder.name : 'All photos'}</h2>
        <span className="subtle">{list.length}</span>
        <span className="tb-sep" />
        <Segmented label="Status filter" value={status} onChange={setStatus} options={FILTERS} />
        <span className="grow" />
        <div className="input-icon" style={{ width: 220 }}>
          <VscFilter />
          <input className="input" placeholder="Filter" aria-label="Filter photos" value={q} onChange={(e) => setQ(e.target.value)} />
        </div>
        <input className="slider" type="range" min={100} max={260} value={size} aria-label="Thumbnail size" style={{ width: 90, '--pct': `${((size - 100) / 160) * 100}%` }} onChange={(e) => setSize(Number(e.target.value))} />
      </div>
      {selection.length > 0 && (
        <div className="selbar" role="toolbar" aria-label="Selection actions">
          <b>{selection.length} selected</b>
          <button type="button" className="btn sm" onClick={() => A.processPhotos(selection)}>
            <VscWand /> Remove background
          </button>
          <button type="button" className="btn sm primary" onClick={() => A.newSheet(selection)}>
            <IcSheet /> Print sheet
          </button>
          <button type="button" className="btn sm" onClick={() => A.setPhotosCloud(selection, true)}>
            <VscCloud /> Cloud
          </button>
          <button type="button" className="btn sm danger" onClick={() => A.deletePhotos(selection)}>
            <VscTrash /> Delete
          </button>
          <span className="grow" />
          <button type="button" className="btn sm ghost" onClick={() => setUi({ selection: [] })}>
            Clear selection
          </button>
        </div>
      )}
      <div className="editor-scroll">
        {list.length ? (
          <div className="gal-grid" style={{ gridTemplateColumns: `repeat(auto-fill, minmax(${size}px, 1fr))` }} role="listbox" aria-multiselectable="true" aria-label="Photos">
            {list.map((id) => {
              const p = photos[id];
              const sel = selection.includes(id);
              const spec = specs.find((s) => s.id === p.edit.specId);
              return (
                <div
                  key={id}
                  role="option"
                  aria-selected={sel}
                  tabIndex={0}
                  className={`gal-card${sel ? ' selected' : ''}`}
                  onClick={(e) => selectClick(id, e)}
                  onDoubleClick={() => A.openTab({ type: 'photo', ref: id }, { pinned: true })}
                  onKeyDown={(e) => e.key === 'Enter' && A.openTab({ type: 'photo', ref: id }, { pinned: true })}
                  onContextMenu={(e) => {
                    if (!sel) A.select(id);
                    const ids = sel ? selection : [id];
                    A.openMenu(e, [
                      { label: 'Open', run: () => A.openTab({ type: 'photo', ref: id }, { pinned: true }) },
                      { label: 'Edit Image…', run: () => A.openImageEditor(id) },
                      { label: 'Remove Background', run: () => A.processPhotos(ids) },
                      { label: 'New Print Sheet', run: () => A.newSheet(ids) },
                      'sep',
                      { label: 'Delete', danger: true, run: () => A.deletePhotos(ids) },
                    ]);
                  }}
                >
                  <div className={`gal-thumb${p.status === 'done' ? ' cut' : ''}`}>
                    {p.urls.thumb && <img src={p.urls.thumb} alt="" loading="lazy" />}
                    {(p.status === 'processing' || p.status === 'queued') && (
                      <div className="gal-busy">
                        <VscLoading className="spin" />
                        {p.status === 'processing' && progress[id] != null && <span>{progress[id]}%</span>}
                      </div>
                    )}
                    {p.status === 'error' && (
                      <div className="gal-busy err">
                        <VscError />
                      </div>
                    )}
                    {p.cloud && <VscCloud className="gal-cloud" aria-label="In cloud" />}
                  </div>
                  <div className="gal-meta">
                    <span className="ellipsis">{p.customer || stripExt(p.name)}</span>
                    {p.status === 'done' ? <span className="subtle">{spec ? `${spec.widthMm}×${spec.heightMm}` : ''}</span> : p.status === 'new' ? <Badge>new</Badge> : null}
                  </div>
                </div>
              );
            })}
          </div>
        ) : (
          <div className="empty-state">
            <h3>{q || status ? 'Nothing matches' : 'No photos here yet'}</h3>
            <p>{q || status ? 'Try a different filter.' : 'Import photos or drop them on the window. Backgrounds are removed automatically in the background.'}</p>
            {!q && !status && (
              <button type="button" className="btn primary" onClick={() => runCommand('photos.import')}>
                <VscAdd /> Import photos
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
