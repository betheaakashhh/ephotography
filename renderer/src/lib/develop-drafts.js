// Edits made in the image editor and not applied yet. Only the tab on screen is mounted, so without this switching to another
// tab (or closing the tab) threw the work away. A draft belongs to the photo AND to the settings it was started from: if those
// changed meanwhile (the photo was edited elsewhere) the draft is ignored. Apply and Discard remove it.
const drafts = new Map();

/** The history {past, present, future} to start from, or null. */
export function draftFor(id, baseKey) {
  const d = drafts.get(id);
  return d && d.baseKey === baseKey ? d : null;
}

export function keepDraft(id, baseKey, history, resolved) {
  drafts.set(id, { baseKey, history, resolved });
}

export function dropDraft(id) {
  drafts.delete(id);
}

export function hasDraft(id) {
  return drafts.has(id);
}
