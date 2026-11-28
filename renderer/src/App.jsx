import { useEffect, useRef, useState } from 'react';
import { boot, importPaths } from './actions.js';
import { isDemo, pathForFile } from './api.js';
import { handleGlobalKey } from './commands.js';
import { Logo, VscError } from './icons.jsx';
import { clamp } from './lib/format.js';
import { getState, setUi, useStore } from './store.js';
import { ActivityBar, StatusBar, TitleBar } from './workbench/Chrome.jsx';
import { EditorArea } from './workbench/EditorArea.jsx';
import { CommandPalette, ContextMenu, Dialog, DropOverlay, Toasts } from './workbench/Overlays.jsx';
import { Panel } from './workbench/Panel.jsx';
import { SideBar } from './workbench/SideBar.jsx';

function Sash({ horizontal, onDrag, onDone, label }) {
  const [dragging, setDragging] = useState(false);
  return (
    <div
      className={`sash${horizontal ? ' h' : ''}${dragging ? ' dragging' : ''}`}
      role="separator"
      aria-orientation={horizontal ? 'horizontal' : 'vertical'}
      aria-label={label}
      onPointerDown={(e) => {
        e.currentTarget.setPointerCapture(e.pointerId);
        setDragging(true);
        document.body.style.cursor = horizontal ? 'row-resize' : 'col-resize';
      }}
      onPointerMove={(e) => dragging && onDrag(e)}
      onPointerUp={() => {
        setDragging(false);
        document.body.style.cursor = '';
        onDone?.();
      }}
      onDoubleClick={() => onDone?.('reset')}
    />
  );
}

export function App() {
  const ready = useStore((s) => s.ready);
  const bootError = useStore((s) => s.bootError);
  const ui = useStore((s) => s.ui);
  const statusBar = useStore((s) => s.settings['ui.statusBar'] !== false);
  const sidebarRight = useStore((s) => !!s.settings['ui.sidebarRight']);
  const [dropping, setDropping] = useState(false);
  const dragDepth = useRef(0);
  const centerRef = useRef(null);

  useEffect(() => {
    boot();
    const onKey = (e) => handleGlobalKey(e);
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // drag & drop files from Explorer / Finder anywhere on the window
  useEffect(() => {
    const isFiles = (e) => e.dataTransfer?.types?.includes('Files');
    const enter = (e) => {
      if (!isFiles(e)) return;
      e.preventDefault();
      dragDepth.current++;
      setDropping(true);
    };
    const over = (e) => isFiles(e) && e.preventDefault();
    const leave = (e) => {
      if (!isFiles(e)) return;
      dragDepth.current = Math.max(0, dragDepth.current - 1);
      if (!dragDepth.current) setDropping(false);
    };
    const drop = (e) => {
      if (!isFiles(e)) return;
      e.preventDefault();
      dragDepth.current = 0;
      setDropping(false);
      const paths = [...e.dataTransfer.files].map(pathForFile).filter(Boolean);
      if (paths.length) importPaths(paths);
    };
    window.addEventListener('dragenter', enter);
    window.addEventListener('dragover', over);
    window.addEventListener('dragleave', leave);
    window.addEventListener('drop', drop);
    return () => {
      window.removeEventListener('dragenter', enter);
      window.removeEventListener('dragover', over);
      window.removeEventListener('dragleave', leave);
      window.removeEventListener('drop', drop);
    };
  }, []);

  if (bootError) {
    return (
      <div className="boot">
        <VscError style={{ width: 40, height: 40, color: 'var(--danger)' }} />
        <h2>Could not open the library</h2>
        <p className="muted mono">{bootError}</p>
      </div>
    );
  }
  if (!ready) {
    return (
      <div className="boot" aria-busy="true">
        <Logo size={56} />
        <div className="progress indeterminate" style={{ width: 160 }}>
          <i />
        </div>
      </div>
    );
  }

  const resizeSidebar = (e) => {
    const x = sidebarRight ? window.innerWidth - e.clientX - 48 : e.clientX - 48;
    if (x < 120) setUi({ sidebar: false });
    else setUi({ sidebar: true, sidebarW: clamp(x, 200, 640) });
  };
  const resizePanel = (e) => {
    const r = centerRef.current.getBoundingClientRect();
    const h = r.bottom - e.clientY;
    if (h < 60) setUi({ panel: false });
    else setUi({ panel: true, panelH: clamp(h, 100, r.height - 120) });
  };

  return (
    <div className={`workbench${statusBar ? '' : ' no-status'}${isDemo ? ' demo' : ''}`}>
      <TitleBar />
      <div className={`wb-main${sidebarRight ? ' sidebar-right' : ''}`}>
        <ActivityBar />
        {ui.sidebar && (
          <>
            <SideBar width={ui.sidebarW} />
            <Sash label="Resize side bar" onDrag={resizeSidebar} onDone={(r) => r === 'reset' && setUi({ sidebarW: 280 })} />
          </>
        )}
        <main className="wb-center" ref={centerRef}>
          <EditorArea />
          {ui.panel && (
            <>
              <Sash horizontal label="Resize panel" onDrag={resizePanel} onDone={(r) => r === 'reset' && setUi({ panelH: 230 })} />
              <Panel height={ui.panelH} />
            </>
          )}
        </main>
      </div>
      {statusBar ? <StatusBar /> : <div />}
      <ContextMenu />
      <CommandPalette />
      <Dialog />
      <Toasts />
      <DropOverlay visible={dropping} />
    </div>
  );
}

// expose for debugging in dev tools
if (typeof window !== 'undefined') window.__ephotoState = getState;
