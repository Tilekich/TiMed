export const STORAGE_KEY = 'timed.mvp.v2';
export const BACKUP_KEY = 'timed.mvp.v2.backup';
export const SCHEMA_VERSION = 3;

export function parseState(raw) {
  if (!raw) return { version: SCHEMA_VERSION, session: null, users: [] };
  const data = JSON.parse(raw);
  if (!data || !Array.isArray(data.users) || (data.version && data.version > SCHEMA_VERSION)) {
    throw new Error('Unsupported local data format');
  }
  return { ...data, version: SCHEMA_VERSION };
}

export function readState(store = localStorage) {
  return parseState(store.getItem(STORAGE_KEY));
}

export function writeState(state, store = localStorage) {
  const prior = store.getItem(STORAGE_KEY);
  if (prior && !store.getItem(BACKUP_KEY)) {
    const old = JSON.parse(prior);
    if (old.version !== SCHEMA_VERSION) store.setItem(BACKUP_KEY, prior);
  }
  store.setItem(STORAGE_KEY, JSON.stringify({ ...state, version: SCHEMA_VERSION }));
}

export function transaction(state, update, store = localStorage) {
  const draft = structuredClone(state);
  update(draft);
  writeState(draft, store);
  return draft;
}
