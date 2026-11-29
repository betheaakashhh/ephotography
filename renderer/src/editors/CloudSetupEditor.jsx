// Step-by-step cloud setup (Google Drive / OneDrive / Dropbox / any synced folder).
// The app never sees a password: the provider's own desktop app uploads the folder, and this
// guide checks every step live (installed? signed in? folder chosen? anything marked online?).
import { useCallback, useEffect, useMemo, useState } from 'react';
import * as A from '../actions.js';
import { invoke } from '../api.js';
import { Badge, Segmented } from '../components/controls.jsx';
import { VscCheck, VscCloud, VscFolderOpened, VscLinkExternal, VscLoading, VscLock, VscRefresh, VscSync, VscWarning } from '../icons.jsx';
import { useStore } from '../store.js';

const GUIDES = {
  google: {
    name: 'Google Drive',
    app: 'Google Drive for desktop',
    download: 'https://www.google.com/drive/download/',
    install: 'Free app from Google. After installing it, a "Google Drive" drive appears in This PC (usually G:).',
    signIn: {
      win32: 'Click the Google Drive icon near the clock (bottom-right of the taskbar; open the ^ arrow if you don’t see it) and choose "Sign in with browser". Sign in with the Google account the studio should back up to.',
      darwin: 'Click the Google Drive icon in the menu bar and choose "Sign in with browser". Sign in with the Google account the studio should back up to.',
    },
    account: 'Photos go to whichever Google account is signed in to Google Drive for desktop - not to this app. To use a different account, sign out there and sign in with the other one.',
    tips: [
      'Either "Stream files" or "Mirror files" mode works. Keep Google Drive running - if it is closed, files wait on this PC and upload when it starts again.',
      'Everything counts toward that Google account’s storage, which is shared with Gmail and Google Photos.',
      'If you use two Google accounts in Drive for desktop, each gets its own drive letter - pick the right one below.',
    ],
  },
  onedrive: {
    name: 'OneDrive',
    app: 'OneDrive',
    download: 'https://www.microsoft.com/microsoft-365/onedrive/download',
    install: 'OneDrive comes with Windows 10 and 11. Search "OneDrive" in the Start menu - if it isn’t there, download it from Microsoft.',
    signIn: {
      win32: 'Open OneDrive from the Start menu (or the cloud icon near the clock) and sign in with your Microsoft account - the one you use for Outlook.com, Hotmail or Microsoft 365. Work or school accounts work too.',
      darwin: 'Open OneDrive from Applications and sign in with your Microsoft account (Outlook.com, Hotmail, Microsoft 365, or a work/school account).',
    },
    account: 'Photos go to the Microsoft account signed in to the OneDrive app. Each signed-in account has its own folder, shown with its email below.',
    tips: [
      'With "Files On-Demand", files on other PCs download when opened. On a second counter PC, right-click the ephotography folder and choose "Always keep on this device" to work offline.',
      'Everything counts toward that Microsoft account’s OneDrive storage, which is shared with Outlook.com attachments.',
    ],
  },
  dropbox: {
    name: 'Dropbox',
    app: 'Dropbox',
    download: 'https://www.dropbox.com/install',
    install: 'Install the Dropbox desktop app. It creates a Dropbox folder on this PC.',
    signIn: {
      win32: 'Sign in when Dropbox opens (or click the Dropbox icon near the clock). Use the account the studio should back up to.',
      darwin: 'Sign in when Dropbox opens (or click the Dropbox icon in the menu bar).',
    },
    account: 'Photos go to the Dropbox account signed in to the Dropbox app.',
    tips: ['Keep Dropbox running so changes upload. Everything counts toward that Dropbox account’s storage.'],
  },
  other: {
    name: 'Another folder',
    tips: [
      'Any folder another app keeps in sync works - iCloud for Windows, Synology Drive, a NAS share, or an external drive for a plain backup.',
      'If nothing syncs the folder, it is just a second copy on this PC (still useful as a backup on another disk).',
    ],
  },
};

const PROVIDER_OPTIONS = [
  { value: 'google', label: 'Google Drive' },
  { value: 'onedrive', label: 'OneDrive' },
  { value: 'dropbox', label: 'Dropbox' },
  { value: 'other', label: 'Other folder' },
];

export function CloudSetupEditor({ provider: initial }) {
  const [provider, setProvider] = useState(GUIDES[initial] ? initial : 'google');
  const [det, setDet] = useState(null);
  const [checking, setChecking] = useState(false);
  const [busy, setBusy] = useState(null);
  const [picked, setPicked] = useState(null);
  const [custom, setCustom] = useState(null); // { folder, syncedBy }
  const settings = useStore((s) => s.settings);
  const folders = useStore((s) => s.folders);
  const stats = useStore((s) => s.stats);
  const sync = useStore((s) => s.sync);
  const platform = useStore((s) => s.platform) || 'win32';
  const g = GUIDES[provider];

  const check = useCallback(async (force = true) => {
    setChecking(true);
    try {
      setDet(await invoke('sync.detect', force));
    } catch (e) {
      A.toast('error', `Could not check cloud folders: ${e.message}`);
    } finally {
      setChecking(false);
    }
  }, []);

  // re-check on open, when the window regains focus (user comes back from installing), and every 5 s
  useEffect(() => {
    check(true);
    const onFocus = () => check(true);
    window.addEventListener('focus', onFocus);
    const t = setInterval(() => document.hasFocus() && check(true), 5000);
    return () => {
      window.removeEventListener('focus', onFocus);
      clearInterval(t);
    };
  }, [check]);

  const roots = useMemo(() => (det?.roots || []).filter((r) => r.provider === provider), [det, provider]);
  useEffect(() => {
    if (!roots.length) setPicked(null);
    else if (!picked || !roots.some((r) => r.root === picked)) setPicked(roots[0].root);
  }, [roots, picked]);

  const prefix = det?.prefix || settings['cloud.prefix'] || 'ephotography';
  const sep = platform === 'win32' ? '\\' : '/';
  const join = (a) => (a.endsWith(sep) ? a + prefix : a + sep + prefix);
  const usingFolder = settings['cloud.provider'] === 'folder' && settings['cloud.folderPath'];
  const syncedBy = det?.syncedBy;
  const installed = provider === 'other' || !!det?.installed?.[provider];
  const signedIn = provider === 'other' || roots.length > 0;
  const chosen = usingFolder && (provider === 'other' ? true : syncedBy?.provider === provider);
  const anyOnline = folders.some((f) => f.cloud) || (stats.cloud || 0) > 0;

  const use = async (folder) => {
    setBusy(folder);
    try {
      const r = await invoke('sync.useFolder', folder);
      A.toast('success', r.syncedBy ? `Connected - photos you mark go to ${r.syncedBy.label}: ${r.location}` : `Saving to ${r.location} (this folder is not synced by a cloud app)`);
      await check(true);
    } catch (e) {
      A.toast('error', e.message);
    } finally {
      setBusy(null);
    }
  };

  const browse = async () => {
    const folder = await invoke('dialog.pickFolder', 'Choose the folder to save the ephotography cloud folder in');
    if (!folder) return;
    const info = await invoke('sync.inspectFolder', folder);
    setCustom({ folder, syncedBy: info.syncedBy });
  };

  const open = (url) => invoke('app.openExternal', url).catch((e) => A.toast('error', e.message));

  // ----- steps --------------------------------------------------------------
  const steps = [];
  if (provider !== 'other') {
    steps.push({
      id: 'install',
      done: installed,
      title: `Install ${g.app}`,
      body: (
        <>
          <p>{g.install}</p>
          {!installed && (
            <div className="row wrap" style={{ gap: 8 }}>
              <button type="button" className="btn primary sm" onClick={() => open(g.download)}>
                <VscLinkExternal /> Download {g.app}
              </button>
              <span className="subtle">This page ticks automatically when it is installed.</span>
            </div>
          )}
        </>
      ),
    });
    steps.push({
      id: 'signin',
      done: signedIn,
      title: `Sign in to ${g.name}`,
      body: (
        <>
          <p>{g.signIn[platform] || g.signIn.win32}</p>
          <p className="muted">
            <VscLock style={{ verticalAlign: '-2px' }} /> {g.account}
          </p>
          {signedIn && (
            <ul className="found-list">
              {roots.map((r) => (
                <li key={r.root}>
                  <VscCheck className="ok" />
                  <b>{r.label}</b>
                  {r.account && <span className="acct">{r.account}</span>}
                  <code>{r.root}</code>
                </li>
              ))}
            </ul>
          )}
        </>
      ),
    });
  }

  steps.push({
    id: 'folder',
    done: !!chosen,
    title: 'Choose where ePhotography saves',
    body: (
      <>
        {provider !== 'other' && roots.length > 0 && (
          <>
            <p>
              The app creates an <code>{prefix}</code> folder here. {g.name} uploads it - you will see it appear in {g.name} on the web and on your phone.
            </p>
            <div className="root-pick" role="radiogroup" aria-label={`${g.name} folders`}>
              {roots.map((r) => (
                <label key={r.root} className={`root-opt${picked === r.root ? ' on' : ''}`}>
                  <input type="radio" name={`root-${provider}`} checked={picked === r.root} onChange={() => setPicked(r.root)} />
                  <span className="grow">
                    <b>{r.label}</b>
                    {r.account && <span className="acct">{r.account}</span>}
                    <code>{join(r.root)}</code>
                  </span>
                  {usingFolder && settings['cloud.folderPath'] === r.root && <Badge tone="success">In use</Badge>}
                </label>
              ))}
            </div>
            <div className="row wrap" style={{ gap: 8 }}>
              <button type="button" className="btn primary sm" disabled={!picked || !!busy || (usingFolder && settings['cloud.folderPath'] === picked)} onClick={() => use(picked)}>
                {busy === picked ? <VscLoading className="spin" /> : <VscCheck />} {usingFolder && settings['cloud.folderPath'] === picked ? 'Using this folder' : 'Use this folder'}
              </button>
              <button type="button" className="btn sm ghost" onClick={browse}>
                <VscFolderOpened /> Choose a subfolder instead…
              </button>
            </div>
          </>
        )}
        {provider !== 'other' && !roots.length && <p className="muted">Finish the steps above first - the {g.name} folder appears here once you are signed in.</p>}
        {provider === 'other' && (
          <>
            <p>Pick a folder that another app keeps in sync (or a backup disk). The app creates an <code>{prefix}</code> folder inside it.</p>
            <button type="button" className="btn primary sm" onClick={browse}>
              <VscFolderOpened /> Choose folder…
            </button>
          </>
        )}
        {custom && (
          <div className={`custom-pick${custom.syncedBy ? '' : ' warn'}`}>
            <code>{join(custom.folder)}</code>
            {custom.syncedBy ? (
              <span>
                <VscCheck className="ok" /> Synced by {custom.syncedBy.label}
                {custom.syncedBy.account ? ` (${custom.syncedBy.account})` : ''}
              </span>
            ) : (
              <span>
                <VscWarning /> Not inside Google Drive, OneDrive or Dropbox - files will stay on this PC only.
              </span>
            )}
            <button type="button" className="btn sm" disabled={!!busy} onClick={() => use(custom.folder)}>
              {busy === custom.folder ? <VscLoading className="spin" /> : null} Use this folder
            </button>
          </div>
        )}
        {usingFolder && (
          <p className="subtle" style={{ marginTop: 10 }}>
            Currently saving to <code>{join(settings['cloud.folderPath'])}</code>{' '}
            {syncedBy ? `- synced by ${syncedBy.label}${syncedBy.account ? ` (${syncedBy.account})` : ''}.` : '- not synced by any cloud app.'}
          </p>
        )}
      </>
    ),
  });

  steps.push({
    id: 'online',
    done: chosen && anyOnline,
    title: 'Choose what goes online',
    body: (
      <>
        <p>Nothing uploads until you choose. Switch on whole folders in the Cloud view, or right-click a photo or sheet and choose "Available in cloud".</p>
        <div className="row wrap" style={{ gap: 8 }}>
          <button type="button" className="btn sm" onClick={() => A.setView('cloud')}>
            <VscCloud /> Open Cloud view
          </button>
          <button type="button" className="btn sm" disabled={!chosen || sync.syncing} onClick={A.syncNow}>
            <VscSync className={sync.syncing ? 'spin' : ''} /> Sync now
          </button>
        </div>
      </>
    ),
  });

  steps.push({
    id: 'second',
    optional: true,
    title: 'Optional: open the same photos on another PC',
    body: (
      <p>
        On the other PC install ePhotography Studio{provider !== 'other' ? ` and ${g.app}` : ''}, sign in with the <b>same account</b>, open this guide (Help → Cloud Setup Guide) and choose the same folder. It downloads everything on the next sync.
      </p>
    ),
  });

  const current = steps.findIndex((s) => !s.done && !s.optional);
  const ready = steps.filter((s) => !s.optional).every((s) => s.done);

  return (
    <div className="editor-scroll">
      <div className="doc-page narrow cloud-guide">
        <header className="doc-head">
          <VscCloud className="doc-icon" />
          <div className="grow">
            <h1>Set up {provider === 'other' ? 'a synced folder' : `${g.name} sync`}</h1>
            <p className="muted">
              Your library stays on this PC. The cloud app you already trust uploads one folder - ePhotography Studio never asks for your password.
            </p>
          </div>
          <button type="button" className="btn sm ghost" onClick={() => check(true)} aria-label="Check again" title="Check again">
            {checking ? <VscLoading className="spin" /> : <VscRefresh />}
          </button>
        </header>

        <Segmented
          label="Cloud service"
          options={PROVIDER_OPTIONS.map((o) => ({
            ...o,
            icon: det?.installed?.[o.value] ? <span className="found-dot" aria-hidden="true" /> : null,
            ariaLabel: det?.installed?.[o.value] ? `${o.label} (found on this PC)` : o.label,
            title: det?.installed?.[o.value] ? 'Found on this PC' : undefined,
          }))}
          value={provider}
          onChange={(v) => (setProvider(v), setCustom(null))}
        />

        {ready && (
          <div className="guide-done" role="status">
            <VscCheck />
            <span>
              <b>Connected.</b> Photos and sheets you mark go to <code>{join(settings['cloud.folderPath'])}</code>
              {syncedBy ? ` and ${syncedBy.label} uploads them.` : '.'}
            </span>
          </div>
        )}

        <ol className="guide-steps">
          {steps.map((s, i) => {
            const state = s.done ? 'done' : s.optional ? 'optional' : i === current ? 'current' : 'todo';
            return (
              <li key={s.id} className={`guide-step ${state}`} aria-current={state === 'current' ? 'step' : undefined}>
                <span className="step-mark" aria-hidden="true">
                  {s.done ? <VscCheck /> : i + 1}
                </span>
                <div className="step-body">
                  <h3>
                    {s.title}
                    {s.done && <span className="sr-only"> (done)</span>}
                  </h3>
                  {s.body}
                </div>
              </li>
            );
          })}
        </ol>

        {g.tips?.length > 0 && (
          <section className="guide-tips" aria-label="Tips">
            <h4>Good to know</h4>
            <ul>
              {g.tips.map((t) => (
                <li key={t}>{t}</li>
              ))}
            </ul>
          </section>
        )}
        <p className="subtle" style={{ marginTop: 16 }}>
          Prefer storage with share links? Use{' '}
          <button type="button" className="link-btn" onClick={() => (A.setSetting('cloud.provider', 's3'), A.openSettings('cloud.'))}>
            S3-compatible storage
          </button>{' '}
          (Cloudflare R2, Backblaze B2, AWS S3) instead.
        </p>
      </div>
    </div>
  );
}
