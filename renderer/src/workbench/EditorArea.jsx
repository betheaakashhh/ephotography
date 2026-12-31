import { useRef } from 'react';
import * as A from '../actions.js';
import { COMMANDS } from '../commands.js';
import { IconButton, Kbd } from '../components/controls.jsx';
import { CloudSetupEditor } from '../editors/CloudSetupEditor.jsx';
import { ColourEditor } from '../editors/ColourEditor.jsx';
import { EnhanceEditor } from '../editors/EnhanceEditor.jsx';
import { parseNotesRef, ReleaseNotesEditor } from '../editors/ReleaseNotesEditor.jsx';
import { GalleryEditor } from '../editors/GalleryEditor.jsx';
import { ImageEditor } from '../editors/ImageEditor.jsx';
import { ModelsEditor } from '../editors/ModelsEditor.jsx';
import { PhotoEditor } from '../editors/PhotoEditor.jsx';
import { ProfileEditor } from '../editors/ProfileEditor.jsx';
import { SettingsEditor } from '../editors/SettingsEditor.jsx';
import { SheetEditor } from '../editors/SheetEditor.jsx';
import { ShortcutsEditor } from '../editors/ShortcutsEditor.jsx';
import { WelcomeEditor } from '../editors/WelcomeEditor.jsx';
import { IcAdjust, IcGrid, IcKeyboard, IcPassport, IcSheet, Logo, VscChevronRight, VscClose, VscCloud, VscEllipsis, VscRocket, VscPerson, VscSettingsGear, VscSparkle, VscSymbolColor, VscZoomIn } from '../icons.jsx';
import { stripExt } from '../lib/format.js';
import { useStore } from '../store.js';

function useTabMeta(tab) {
  const photo = useStore((s) => (tab.type === 'photo' || tab.type === 'imageEditor' ? s.photos[tab.ref] : null));
  const sheet = useStore((s) => (tab.type === 'sheet' ? s.sheets.find((x) => x.id === tab.ref) : null));
  const folder = useStore((s) => (tab.type === 'gallery' && tab.ref !== 'all' ? s.folders.find((f) => f.id === tab.ref) : null));
  switch (tab.type) {
    case 'welcome':
      return { title: 'Welcome', icon: <Logo size={14} /> };
    case 'gallery':
      return { title: folder ? folder.name : 'All photos', icon: <IcGrid style={{ color: 'var(--cyan)' }} /> };
    case 'photo':
      return {
        title: photo ? photo.customer || stripExt(photo.name) : 'Photo',
        icon: photo?.urls.thumb ? <img src={photo.urls.thumb} alt="" style={{ width: 12, height: 15, objectFit: 'cover', borderRadius: 2, background: '#fff' }} /> : <IcPassport style={{ color: 'var(--accent-text)' }} />,
        busy: photo && (photo.status === 'processing' || photo.status === 'queued'),
        tooltip: photo?.name,
      };
    case 'imageEditor':
      return { title: `Edit: ${photo ? photo.customer || stripExt(photo.name) : 'photo'}`, icon: <IcAdjust style={{ color: 'var(--accent-text)' }} />, tooltip: photo ? `Image editor - ${photo.name}` : undefined };
    case 'sheet':
      return { title: sheet?.name || 'Print sheet', icon: <IcSheet style={{ color: 'var(--success)' }} /> };
    case 'settings':
      return { title: 'Settings', icon: <VscSettingsGear /> };
    case 'enhance':
      return { title: 'Enhance to 2K', icon: <VscZoomIn style={{ color: 'var(--accent-text)' }} /> };
    case 'colour':
      return { title: 'Print Colour', icon: <VscSymbolColor style={{ color: 'var(--cyan)' }} /> };
    case 'models':
      return { title: 'AI Models', icon: <VscSparkle style={{ color: 'var(--accent-text)' }} /> };
    case 'profile':
      return { title: 'Studio Profile', icon: <VscPerson /> };
    case 'shortcuts':
      return { title: 'Keyboard Shortcuts', icon: <IcKeyboard /> };
    case 'cloudSetup':
      return { title: 'Cloud Setup', icon: <VscCloud style={{ color: 'var(--info)' }} /> };
    case 'releaseNotes':
      return { title: `Release Notes: ${parseNotesRef(tab.ref).to || ''}`, icon: <VscRocket style={{ color: 'var(--accent-text)' }} /> };
    default:
      return { title: tab.type, icon: null };
  }
}

function Tab({ tab, active }) {
  const meta = useTabMeta(tab);
  const ref = useRef(null);
  const menu = (e) =>
    A.openMenu(e, [
      { label: 'Close', keys: 'Mod+W', run: () => A.closeTab(tab.id) },
      { label: 'Close Others', run: () => A.closeOtherTabs(tab.id) },
      { label: 'Close All', run: () => A.closeAllTabs() },
      'sep',
      { label: tab.preview ? 'Keep Open' : 'Kept Open', disabled: !tab.preview, run: () => A.pinTab(tab.id) },
    ]);
  return (
    <div
      ref={ref}
      role="tab"
      aria-selected={active}
      tabIndex={active ? 0 : -1}
      className={`tab${active ? ' active' : ''}${tab.preview ? ' preview' : ''}`}
      title={meta.tooltip || meta.title}
      onMouseDown={(e) => {
        if (e.button === 1) {
          e.preventDefault();
          A.closeTab(tab.id);
        } else if (e.button === 0) A.openTab(tab, { pinned: false });
      }}
      onDoubleClick={() => A.pinTab(tab.id)}
      onContextMenu={menu}
      onKeyDown={(e) => {
        if (e.key !== 'Delete') return;
        // closes the tab and nothing more: the same key is also the shortcut for "Delete photos"
        e.preventDefault();
        e.stopPropagation();
        A.closeTab(tab.id);
      }}
    >
      <span className="tab-icon">{meta.icon}</span>
      <span className="tab-title">{meta.title}</span>
      {meta.busy ? (
        <span className="status-dot processing" style={{ margin: '0 7px' }} aria-label="Processing" />
      ) : (
        <IconButton
          className="tab-close"
          icon={<VscClose />}
          label={`Close ${meta.title}`}
          onMouseDown={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.stopPropagation();
            A.closeTab(tab.id);
          }}
        />
      )}
    </div>
  );
}

function Breadcrumbs({ tab }) {
  const photo = useStore((s) => (tab.type === 'photo' || tab.type === 'imageEditor' ? s.photos[tab.ref] : null));
  const folder = useStore((s) => (photo?.folderId ? s.folders.find((f) => f.id === photo.folderId) : null));
  const sheet = useStore((s) => (tab.type === 'sheet' ? s.sheets.find((x) => x.id === tab.ref) : null));
  let crumbs = null;
  if (photo) crumbs = ['Library', folder?.name || 'All photos', photo.name, ...(tab.type === 'imageEditor' ? ['Image editor'] : [])];
  else if (sheet) crumbs = ['Print sheets', sheet.name];
  if (!crumbs) return null;
  return (
    <nav className="breadcrumbs" aria-label="Breadcrumb">
      {crumbs.map((c, i) => (
        <span key={i} className="row" style={{ gap: 4 }}>
          {i > 0 && <VscChevronRight />}
          <span className="crumb">{c}</span>
        </span>
      ))}
    </nav>
  );
}

function Editor({ tab }) {
  switch (tab.type) {
    case 'welcome':
      return <WelcomeEditor />;
    case 'gallery':
      return <GalleryEditor folderRef={tab.ref} />;
    case 'photo':
      return <PhotoEditor key={tab.ref} id={tab.ref} />;
    case 'imageEditor':
      return <ImageEditor key={tab.ref} id={tab.ref} />;
    case 'sheet':
      return <SheetEditor key={tab.ref} id={tab.ref} />;
    case 'settings':
      return <SettingsEditor />;
    case 'enhance':
      return <EnhanceEditor />;
    case 'colour':
      return <ColourEditor />;
    case 'models':
      return <ModelsEditor />;
    case 'profile':
      return <ProfileEditor />;
    case 'shortcuts':
      return <ShortcutsEditor />;
    case 'cloudSetup':
      return <CloudSetupEditor key={tab.ref} provider={tab.ref} />;
    case 'releaseNotes':
      return <ReleaseNotesEditor key={tab.ref} refValue={tab.ref} />;
    default:
      return null;
  }
}

export function EditorArea() {
  const tabs = useStore((s) => s.ui.tabs);
  const active = useStore((s) => s.ui.active);
  const tab = tabs.find((t) => t.id === active);
  if (!tab) return <EmptyEditor />;
  return (
    <div className="editor-host">
      <div className="tabs" role="tablist" aria-label="Open editors">
        {tabs.map((t) => (
          <Tab key={t.id} tab={t} active={t.id === active} />
        ))}
        <div className="tabs-rest" onDoubleClick={() => A.openTab({ type: 'gallery', ref: 'all' }, { pinned: true })} />
        <div className="row" style={{ padding: '0 8px' }}>
          <IconButton icon={<VscEllipsis />} label="Editor actions" onClick={(e) => A.openMenu(e.currentTarget, [{ label: 'Close All', run: A.closeAllTabs }, { label: 'Open Gallery', command: 'view.gallery' }])} />
        </div>
      </div>
      <Breadcrumbs tab={tab} />
      <div className="editor-host" role="tabpanel">
        <Editor tab={tab} />
      </div>
    </div>
  );
}

function EmptyEditor() {
  const hints = ['palette.commands', 'palette.quickOpen', 'photos.import', 'sheet.new', 'settings.open'];
  return (
    <div className="empty-editor">
      <div className="watermark" aria-hidden="true">
        <Logo size={150} />
      </div>
      <dl className="hint-list">
        {hints.map((id) => {
          const c = COMMANDS.find((x) => x.id === id);
          return (
            <div key={id} className="hint-row">
              <dt>{c.title.replace('…', '')}</dt>
              <dd>
                <Kbd keys={c.keys} />
              </dd>
            </div>
          );
        })}
      </dl>
    </div>
  );
}
