// All builds served on the managed origin must use the same writer lock.
const LOCK = 'timed.legacy.writer.v1';
const MARKER = 'timed.legacy.cutover.v1';

function activationRejected(error) {
  // These API replies are produced before activation or after transaction rollback.
  return (error.status === 401 && error.reason === 'Authentication required') ||
    (error.status === 404 && error.reason === 'personal_cabinet_not_found') ||
    (error.status === 409 && [
      'unmanaged_cutover_origin', 'cutover_review_invalid', 'cutover_review_changed', 'cutover_pending_command'
    ].includes(error.reason));
}

export function createLegacyFence({ managed, store, locks, newId = () => crypto.randomUUID() }) {
  let release;
  let acquiring;
  function marker() {
    const raw = store.getItem(MARKER);
    return raw === null ? null : JSON.parse(raw);
  }

  function writable() {
    try {
      return store.getItem(MARKER) === null && (!managed || Boolean(release));
    } catch {
      return false;
    }
  }

  function enter() {
    if (!managed || release) return Promise.resolve(writable());
    if (!locks) return Promise.resolve(false);
    if (acquiring) return acquiring;
    const attempt = new Promise((resolve) => {
      void Promise.resolve().then(() => locks.request(LOCK, { ifAvailable: true }, (lock) => {
        if (acquiring !== attempt || !lock || marker() !== null) return resolve(false);
        return new Promise((finish) => {
          release = finish;
          resolve(true);
        });
      })).catch(() => resolve(false));
    });
    acquiring = attempt;
    return attempt.finally(() => { if (acquiring === attempt) acquiring = null; });
  }

  function leave() {
    acquiring = null;
    const finish = release;
    release = null;
    finish?.();
  }

  function matches(existing, destination, importId) {
    return existing?.accountId === destination.accountId && existing?.householdId === destination.householdId &&
      existing?.cabinetId === destination.cabinetId && (!importId || existing.importId === importId);
  }

  function browser(destination, importId) {
    try {
      const existing = marker();
      return matches(existing, destination, importId) && !existing.blocked ? existing.browserId : undefined;
    } catch {
      return undefined;
    }
  }

  function newBrowser(destination, importId) {
    if (!managed || !locks) throw new Error('Браузер или этот адрес не поддерживает защищённое переключение.');
    if (store.getItem(MARKER) === null) return newId();
    const id = browser(destination, importId);
    if (!id) throw new Error('В этом браузере запись уже заблокирована для другой аптечки.');
    return id;
  }

  async function switchTo(destination, importId, browserId, { unchanged, prepare }) {
    if (!managed || !locks) throw new Error('Этот клиент не поддерживает блокировку локальной записи.');
    return locks.request(LOCK, { ifAvailable: true }, async (lock) => {
      if (!lock) throw new Error('Закройте вкладки с локальной аптечкой и повторите проверку.');
      if (!unchanged()) throw new Error('Локальный снимок изменился. Повторите сверку.');
      const existing = marker();
      if (existing && (!matches(existing, destination, importId) || existing.browserId !== browserId || existing.blocked)) {
        throw new Error('Сохранённая блокировка относится к другому переключению.');
      }
      const dispatch = await prepare();
      if (!unchanged()) throw new Error('Локальный снимок изменился. Повторите сверку.');
      const { accountId, householdId, cabinetId } = destination;
      const record = { accountId, householdId, cabinetId, importId, browserId };
      const serialized = JSON.stringify(record);
      // Keep the fence even when the HTTP outcome is uncertain.
      store.setItem(MARKER, serialized);
      if (browser(destination, importId) !== browserId) throw new Error('Не удалось сохранить локальную блокировку.');
      try {
        return await dispatch();
      } catch (error) {
        if (!existing && activationRejected(error) && unchanged() && store.getItem(MARKER) === serialized) {
          store.removeItem(MARKER);
        }
        throw error;
      } finally {
        if (!unchanged()) store.setItem(MARKER, JSON.stringify({ ...record, blocked: true }));
      }
    });
  }

  return { enter, leave, writable, browser, newBrowser, switchTo };
}
