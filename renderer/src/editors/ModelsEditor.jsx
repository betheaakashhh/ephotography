import { useEffect, useState } from 'react';
import { upscaleStatus } from '../../../shared/enhance.js';
import { addOnStatus, describeHardware, recommendedModel } from '../../../shared/tiers.js';
import * as A from '../actions.js';
import { invoke } from '../api.js';
import { Badge, Progress } from '../components/controls.jsx';
import { VscCheck, VscChip, VscDebugStop, VscDesktopDownload, VscFolderOpened, VscInfo, VscLoading, VscPassFilled, VscShield, VscSparkle, VscTrash } from '../icons.jsx';
import { bytes } from '../lib/format.js';
import { useStore } from '../store.js';

export function ModelsEditor() {
  const models = useStore((s) => s.models);
  const matting = useStore((s) => s.matting);
  const upscale = useStore((s) => s.upscale);
  const settings = useStore((s) => s.settings);
  const engine = useStore((s) => s.engine);
  const [verifying, setVerifying] = useState(null);
  const sys = engine.info?.system;
  const gpus = sys?.providers?.filter((p) => p !== 'CPUExecutionProvider').map((p) => p.replace('ExecutionProvider', '').replace('Dml', 'DirectML')) || [];
  const active = settings['ai.model'];
  const hw = engine.info?.hardware;
  const recommended = recommendedModel(hw?.tier);
  const addOns = [...matting, ...upscale];
  // the upscaling model Enhance to 2K would use right now (the main process knows the setting, what is downloaded and what this PC may run)
  const [chosenUp, setChosenUp] = useState(null);
  const upKey = `${upscale.map((m) => `${m.id}:${m.installed}`).join(',')}|${settings['enhance.model']}`;
  useEffect(() => {
    let live = true;
    invoke('enhance.status')
      .then((s) => live && setChosenUp(s?.model?.id || null))
      .catch(() => live && setChosenUp(null));
    return () => {
      live = false;
    };
  }, [upKey]);
  const statusOf = (m) => (m.role === 'upscale' ? upscaleStatus({ m, installed: m.installed, chosenId: chosenUp, hw }) : addOnStatus({ installed: m.installed, enabled: !!settings['ai.matting'], hw }));

  const verify = async (m) => {
    setVerifying(m.id);
    try {
      const r = await invoke('models.verify', m.id);
      const where = (r?.providers?.[0] || 'CPU').replace('ExecutionProvider', '').replace('Dml', 'DirectML');
      A.toast(r?.ok ? 'success' : 'error', r?.ok ? `${m.name} works · ${where}${r.gpuFallback ? ' (GPU memory too small)' : ''} · warm-up ${r.warmupMs} ms` : `${m.name} failed: ${r?.error || 'unknown error'}`);
    } catch (e) {
      A.toast('error', e.message);
    } finally {
      setVerifying(null);
    }
  };

  return (
    <div className="editor-scroll">
      <div className="doc-page">
        <header className="doc-head">
          <VscSparkle className="doc-icon" />
          <div>
            <h1>AI models</h1>
            <p className="muted">Background removal runs entirely on this PC with ONNX Runtime - no internet, no per-photo fees, no uploads. Download a model once, or copy the .onnx file from a USB drive.</p>
          </div>
        </header>

        <div className="sys-strip">
          <div>
            <VscChip />
            <span>
              <b>{sys ? `${sys.cores} cores${hw?.ramGiB ? ` · ${Math.round(hw.ramGiB)} GB` : ''}` : '…'}</b>
              <small>{sys ? describeHardware(hw) || `${sys.logicalCores} threads · ${sys.platform}` : 'engine starting'}</small>
            </span>
          </div>
          <div>
            <VscSparkle />
            <span>
              <b>{gpus.length ? gpus.join(', ') : 'CPU only'}</b>
              <small>{gpus.length ? 'GPU acceleration available' : 'Works fine - about 1–3 s per photo'}</small>
            </span>
          </div>
          <div>
            <VscShield />
            <span>
              <b>Offline & private</b>
              <small>Photos never leave this computer</small>
            </span>
          </div>
        </div>

        <div className="model-grid">
          {models.map((m) => {
            const isActive = active === m.id && m.installed;
            return (
              <article key={m.id} className={`model-card${isActive ? ' active' : ''}`} aria-label={m.name}>
                <div className="row">
                  <h3 className="grow">{m.name}</h3>
                  {recommended === m.id && <Badge tone="success">Recommended for this PC</Badge>}
                  <Badge tone={m.tier === 'Best' ? 'accent' : m.tier === 'Fastest' ? 'cyan' : ''}>{m.tier}</Badge>
                </div>
                <p className="muted">{m.description}</p>
                <div className="model-meta">
                  <span>{m.sizeMB} MB</span>
                  <span>{m.license}</span>
                  <span>{m.kind}</span>
                </div>
                {m.installed && m.gpuBlocked && gpus.length > 0 && (
                  <div className="model-note" role="note">
                    <VscInfo aria-hidden="true" />
                    <span className="grow">Runs on CPU on this PC: {m.gpuBlocked}. Same quality, slower. With two graphics chips, try Settings &gt; Graphics card.</span>
                    <button type="button" className="btn sm ghost" onClick={() => A.retryGpu(m)}>
                      Retry GPU
                    </button>
                  </div>
                )}
                {m.downloading ? (
                  <div className="col" style={{ gap: 6 }}>
                    <Progress value={(m.received / m.total) * 100} label={`Downloading ${m.name}`} />
                    <div className="row">
                      <span className="subtle grow">
                        {bytes(m.received)} of {bytes(m.total)} · {bytes(m.speed)}/s
                      </span>
                      <button type="button" className="btn sm" onClick={() => invoke('models.cancel', m.id)}>
                        <VscDebugStop /> Cancel
                      </button>
                    </div>
                  </div>
                ) : m.installed ? (
                  <div className="row wrap" style={{ gap: 6 }}>
                    {isActive ? (
                      <Badge tone="success" icon={<VscPassFilled />}>
                        In use
                      </Badge>
                    ) : (
                      <button type="button" className="btn sm primary" onClick={() => A.setSetting('ai.model', m.id)}>
                        <VscCheck /> Use this model
                      </button>
                    )}
                    <button type="button" className="btn sm" onClick={() => verify(m)} disabled={verifying === m.id}>
                      {verifying === m.id ? <VscLoading className="spin" /> : <VscShield />} Test
                    </button>
                    <span className="grow" />
                    <button type="button" className="btn sm ghost" aria-label={`Remove ${m.name}`} onClick={async () => (await A.confirmDialog({ title: `Remove ${m.name}?`, message: `Frees ${bytes(m.bytes)}. You can download it again later.`, confirm: 'Remove', danger: true })) && invoke('models.remove', m.id)}>
                      <VscTrash />
                    </button>
                  </div>
                ) : (
                  <div className="row wrap" style={{ gap: 6 }}>
                    <button type="button" className="btn sm primary" onClick={() => invoke('models.download', m.id)}>
                      <VscDesktopDownload /> Download
                    </button>
                    <button type="button" className="btn sm" onClick={() => invoke('models.import', m.id)} title="Install from a file copied from another PC or USB drive">
                      <VscFolderOpened /> From file…
                    </button>
                  </div>
                )}
              </article>
            );
          })}
          <article className={`model-card${active === 'classic' ? ' active' : ''}`} aria-label="Classic mode">
            <div className="row">
              <h3 className="grow">Classic (no download)</h3>
              <Badge>Fallback</Badge>
            </div>
            <p className="muted">Colour-based cut-out guided by face detection. Only reliable on plain studio walls; used automatically until an AI model is installed.</p>
            <div className="model-meta">
              <span>built in</span>
              <span>GrabCut</span>
            </div>
            {active === 'classic' ? (
              <Badge tone="success" icon={<VscPassFilled />}>In use</Badge>
            ) : (
              <button type="button" className="btn sm" onClick={() => A.setSetting('ai.model', 'classic')}>
                Use classic mode
              </button>
            )}
          </article>
        </div>
        {addOns.length > 0 && (
          <section aria-label="Add-ons" style={{ marginTop: 26 }}>
            <h2 className="section-title">Add-ons</h2>
            <div className="model-grid">
              {addOns.map((m) => (
                <AddOnCard key={m.id} m={m} status={statusOf(m)} onTurnOn={m.role === 'matting' ? () => A.setSetting('ai.matting', true) : null} verifying={verifying === m.id} onVerify={() => verify(m)} />
              ))}
            </div>
          </section>
        )}
        <p className="subtle" style={{ marginTop: 18 }}>
          All models are MIT, Apache-2.0 or BSD-3-Clause licensed and safe for commercial studio use. Downloads resume if the connection drops, and files are checked before use.
        </p>
      </div>
    </div>
  );
}

/** One add-on card. `status` says where the add-on stands on this PC, in words (pure and tested: shared/tiers.js and shared/enhance.js). */
function AddOnCard({ m, status, onTurnOn, verifying, onVerify }) {
  return (
    <article className={`model-card${status.active ? ' active' : ''}`} aria-label={m.name}>
      <div className="row">
        <h3 className="grow">{m.name}</h3>
        <Badge>{m.tier}</Badge>
      </div>
      <p className="muted">{m.description}</p>
      <div className="model-meta">
        <span>{m.sizeMB} MB</span>
        <span>{m.license}</span>
        <span>{m.kind}</span>
      </div>
      <div className="model-note" role="note">
        <VscInfo aria-hidden="true" />
        <span className="grow">{status.text}</span>
        {status.canEnable && onTurnOn && (
          <button type="button" className="btn sm ghost" onClick={onTurnOn}>
            Turn on
          </button>
        )}
      </div>
      {m.downloading ? (
        <div className="col" style={{ gap: 6 }}>
          <Progress value={(m.received / m.total) * 100} label={`Downloading ${m.name}`} />
          <div className="row">
            <span className="subtle grow">
              {bytes(m.received)} of {bytes(m.total)} · {bytes(m.speed)}/s
            </span>
            <button type="button" className="btn sm" onClick={() => invoke('models.cancel', m.id)}>
              <VscDebugStop /> Cancel
            </button>
          </div>
        </div>
      ) : m.installed ? (
        <div className="row wrap" style={{ gap: 6 }}>
          {status.active && (
            <Badge tone="success" icon={<VscPassFilled />}>
              Active
            </Badge>
          )}
          <button type="button" className="btn sm" onClick={onVerify} disabled={verifying}>
            {verifying ? <VscLoading className="spin" /> : <VscShield />} Test
          </button>
          <span className="grow" />
          <button type="button" className="btn sm ghost" aria-label={`Remove ${m.name}`} onClick={async () => (await A.confirmDialog({ title: `Remove ${m.name}?`, message: `Frees ${bytes(m.bytes)}. You can download it again later.`, confirm: 'Remove', danger: true })) && invoke('models.remove', m.id)}>
            <VscTrash />
          </button>
        </div>
      ) : (
        <div className="row wrap" style={{ gap: 6 }}>
          <button type="button" className="btn sm primary" onClick={() => invoke('models.download', m.id)}>
            <VscDesktopDownload /> Download
          </button>
          <button type="button" className="btn sm" onClick={() => invoke('models.import', m.id)} title="Install from a file copied from another PC or USB drive">
            <VscFolderOpened /> From file…
          </button>
        </div>
      )}
    </article>
  );
}
