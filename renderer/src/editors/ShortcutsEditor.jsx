import { useState } from 'react';
import { COMMANDS, runCommand } from '../commands.js';
import { Kbd } from '../components/controls.jsx';
import { VscSearch } from '../icons.jsx';

const EDITOR_KEYS = [
  ['Photo editor: Final / Cut-out / Original / Compare', '1 … 4'],
  ['Photo editor: Move subject', 'Arrow keys (Shift = bigger steps)'],
  ['Photo editor: Head size', '+ / -  or mouse wheel'],
  ['Photo editor: Erase brush / Restore brush / View', 'E / R / V'],
  ['Photo editor: Brush size', '[ / ]'],
  ['Photo editor: Toggle head guides', 'G'],
  ['Photo editor: Undo brush stroke', 'Ctrl+Z'],
  ['Library: Multi-select', 'Ctrl+Click / Shift+Click'],
  ['Library: Rename folder', 'F2'],
];

export function ShortcutsEditor() {
  const [q, setQ] = useState('');
  const query = q.toLowerCase();
  const list = COMMANDS.filter((c) => !query || `${c.category} ${c.title} ${c.keys || ''}`.toLowerCase().includes(query));
  return (
    <div className="settings-editor">
      <div className="settings-search">
        <div className="input-icon">
          <VscSearch />
          <input className="input lg" autoFocus placeholder="Search keyboard shortcuts" aria-label="Search keyboard shortcuts" value={q} onChange={(e) => setQ(e.target.value)} />
        </div>
      </div>
      <div className="editor-scroll" style={{ padding: '0 24px 24px' }}>
        <table className="data-table keys-table">
          <thead>
            <tr>
              <th>Command</th>
              <th style={{ width: 220 }}>Keybinding</th>
              <th style={{ width: 140 }}>Category</th>
            </tr>
          </thead>
          <tbody>
            {list.map((c) => (
              <tr key={c.id} onDoubleClick={() => runCommand(c.id)} title="Double-click to run">
                <td>{c.title}</td>
                <td>{c.keys ? <Kbd keys={c.keys} /> : <span className="subtle">-</span>}</td>
                <td className="subtle">{c.category}</td>
              </tr>
            ))}
            {EDITOR_KEYS.filter(([t]) => !query || t.toLowerCase().includes(query)).map(([t, k]) => (
              <tr key={t}>
                <td>{t}</td>
                <td className="mono subtle">{k}</td>
                <td className="subtle">Editor</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
