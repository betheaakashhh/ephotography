// Debounced autosave that cannot lose the last change: flush() saves what is waiting right now (when an editor
// closes, before an export or print) and resolves once it is saved.
export function createAutosave(save, delay) {
  let timer = null;
  let waiting = null; // { value } not handed to save() yet
  let chain = Promise.resolve(); // saves run one after another, in order

  const flush = () => {
    clearTimeout(timer);
    if (!waiting) return chain;
    const { value } = waiting;
    waiting = null;
    const job = chain.then(() => save(value));
    chain = job.catch(() => {}); // one failed save must not stop the next
    return job;
  };

  return {
    schedule(value) {
      waiting = { value };
      clearTimeout(timer);
      timer = setTimeout(() => flush().catch(() => {}), delay); // save() reports its own errors
    },
    flush,
    waiting: () => !!waiting,
  };
}

/** Flush when the window closes and when the returned cleanup runs (the editor closes). For useEffect. */
export function flushOnClose(autosave, target = globalThis) {
  const now = () => void autosave.flush().catch(() => {}); // save() reports its own errors
  target.addEventListener?.('beforeunload', now);
  return () => {
    target.removeEventListener?.('beforeunload', now);
    now();
  };
}
