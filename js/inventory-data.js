import { readState, writeState, STORAGE_KEY, BACKUP_KEY } from './storage.js';
import { saveMedication, adjustQuantity, removeMedication } from './medications.js';
import { upsertPlace, removePlace, inferPlaceIcon, PLACE_TONES } from './places.js';

export const GUEST_DATA_KEY = 'timed.web.guest.v1';
export const PENDING_COMMAND_KEY = 'timed.web.pending.v1';

export function createLocalAdapter(store, { separateGuest = false } = {}) {
  const keyFor = (key) => separateGuest
    ? (key === BACKUP_KEY ? `${GUEST_DATA_KEY}.backup` : GUEST_DATA_KEY)
    : key;
  const data = {
    getItem: (key) => store.getItem(keyFor(key)),
    setItem: (key, value) => store.setItem(keyFor(key), value)
  };
  return {
    load: () => readState(data),
    save: (state) => writeState(state, data),
    reset: () => [STORAGE_KEY, BACKUP_KEY].forEach((key) => store.removeItem(keyFor(key))),
    saveMedication, adjustQuantity, removeMedication, upsertPlace, removePlace
  };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const AMOUNT = /^(?:0|[1-9]\d{0,14})(?:\.\d{1,6})?$/;

export class ApiError extends Error {
  constructor(status, reason, { uncertain = false } = {}) {
    super(reason);
    this.status = status;
    this.reason = reason;
    this.uncertain = uncertain;
  }
}

export function stockAmount(value, positive = false) {
  const amount = String(value).trim().replace(',', '.');
  if (!AMOUNT.test(amount) || (positive && !/[1-9]/.test(amount))) {
    throw new Error('Введите количество: до 6 знаков после запятой.');
  }
  return amount;
}

const pathFor = (profile) => `/v1/households/${encodeURIComponent(profile.personal_household_id)}`;
const cabinetPath = (profile, cabinet) => `${pathFor(profile)}/cabinets/${encodeURIComponent(cabinet)}`;
const query = (path, params) => `${path}?${new URLSearchParams(params)}`;

export function createServerAdapter({ fetcher = fetch, uuid = () => crypto.randomUUID(), store } = {}) {
  let busy = false;

  async function request(path, { body, signal } = {}) {
    const writing = body !== undefined;
    const controller = new AbortController();
    const abort = () => controller.abort();
    if (signal?.aborted) abort();
    else signal?.addEventListener('abort', abort, { once: true });
    const timeout = setTimeout(abort, 15000);
    let response;
    let result;
    try {
      response = await fetcher(path, {
        credentials: 'same-origin', cache: 'no-store', redirect: 'error',
        signal: controller.signal,
        ...(writing ? {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
        } : {})
      });
      result = await response.json().catch(() => null);
      if (controller.signal.aborted) throw new Error('Request aborted');
    } catch {
      throw new ApiError(0, 'unavailable', { uncertain: writing });
    } finally {
      clearTimeout(timeout);
      signal?.removeEventListener('abort', abort);
    }
    if (writing) {
      const matched = result?.command_id === body.command_id && result?.entity_id === body.entity_id;
      if (response.ok && matched && result.status === 'applied') return result;
      if (matched && ['conflict', 'rejected'].includes(result.status) && typeof result.reason === 'string'
          && [404, 409, 422].includes(response.status)) {
        throw new ApiError(response.status, result.reason);
      }
      // A gateway error or a reply without the expected acknowledgement cannot settle a command.
      throw new ApiError(response.status, 'unconfirmed', { uncertain: true });
    }
    if (!response.ok || !result || typeof result !== 'object') throw new ApiError(response.status, 'unavailable');
    return result;
  }

  async function all(path, signal, parameters = {}) {
    const rows = [];
    let after;
    const cursors = new Set();
    do {
      const page = await request(query(path, { ...parameters, limit: 100, ...(after ? { after } : {}) }), { signal });
      if (!Array.isArray(page.items) || (page.next_after && (!UUID.test(page.next_after) || cursors.has(page.next_after)))) {
        throw new ApiError(0, 'invalid_response');
      }
      rows.push(...page.items);
      after = page.next_after;
      if (after) cursors.add(after);
    } while (after);
    return rows;
  }

  function storedCommand() {
    try {
      const value = JSON.parse(store.getItem(PENDING_COMMAND_KEY));
      return UUID.test(value?.account) && UUID.test(value?.household) &&
        UUID.test(value?.body?.command_id) && UUID.test(value.body.cabinet_id) ? value : null;
    } catch {
      return null;
    }
  }

  function pending(profile) {
    const value = storedCommand();
    if (value && (value.account !== profile.id || value.household !== profile.personal_household_id)) {
      store.removeItem(PENDING_COMMAND_KEY);
      return null;
    }
    return value?.body || null;
  }

  async function send(profile, cabinet, fields, signal) {
    if (busy) throw new ApiError(0, 'busy');
    if (signal?.aborted) throw new ApiError(0, 'unavailable');
    let command = pending(profile);
    if (fields) {
      if (command) throw new ApiError(0, 'pending');
      command = { ...fields, command_id: uuid(), cabinet_id: cabinet };
      // Persist before sending: reloads and lost acknowledgements must reuse this exact operation.
      store.setItem(PENDING_COMMAND_KEY, JSON.stringify({
        account: profile.id, household: profile.personal_household_id, body: command
      }));
    }
    if (!command) throw new ApiError(0, 'no_pending');
    busy = true;
    try {
      const session = await api.profile(signal);
      if (session.id !== profile.id || session.personal_household_id !== profile.personal_household_id) {
        pending(session);
        throw new ApiError(401, 'account_changed');
      }
      let result;
      try {
        result = await request(`${pathFor(profile)}/commands`, { body: command, signal });
      } catch (error) {
        if (!error.uncertain) discard(command);
        throw error;
      }
      discard(command);
      return result;
    } finally {
      busy = false;
    }
  }

  function discard(command) {
    if (storedCommand()?.body.command_id === command.command_id) store.removeItem(PENDING_COMMAND_KEY);
  }

  const api = {
    async profile(signal) {
      const profile = await request('/v1/me', { signal });
      if (!UUID.test(profile.id) || !UUID.test(profile.personal_household_id) || typeof profile.display_name !== 'string') {
        throw new ApiError(0, 'invalid_response');
      }
      return profile;
    },
    cabinets: (profile, signal) => all(`${pathFor(profile)}/cabinets`, signal),
    async inventory(profile, cabinet, signal) {
      const path = cabinetPath(profile, cabinet);
      const [places, items, batches, units] = await Promise.all([
        all(`${path}/places`, signal), all(`${path}/items`, signal), all(`${path}/batches`, signal),
        request(`${pathFor(profile)}/inventory-units`, { signal })
      ]);
      if (!Array.isArray(units)) throw new ApiError(0, 'invalid_response');
      const unitLabel = (code) => code === 'pack' ? 'уп.' : (units.find((unit) => unit.code === code)?.display_name || code);
      return {
        units, items,
        places: places.map((place, index) => ({
          ...place, icon: inferPlaceIcon(place.name), tone: PLACE_TONES[index % PLACE_TONES.length]
        })),
        meds: batches.map((batch) => ({
          id: batch.id, itemId: batch.item_id, name: batch.display_name, qty: batch.balance,
          unit: unitLabel(batch.unit), unitCode: batch.unit, placeId: batch.place_id, barcode: batch.local_barcode,
          exp: batch.expires_on || '', expiryPrecision: batch.expiry_precision, version: batch.version
        }))
      };
    },
    movements: (profile, cabinet, id, cursor, signal) =>
      request(query(`${cabinetPath(profile, cabinet)}/batches/${encodeURIComponent(id)}/movements`, cursor || {}), { signal }),
    search: (params, signal) => request(query('/v1/catalog/search', params), { signal }),
    product: (id, params, signal) => request(query(`/v1/catalog/products/${encodeURIComponent(id)}`, params), { signal }),
    package: (id, market, signal) => request(query(`/v1/catalog/packages/${encodeURIComponent(id)}`, { market }), { signal }),
    lookup: (params, signal) => request(query('/v1/catalog/lookup', params), { signal }),
    pending, newId: uuid,
    execute: (profile, cabinet, fields, signal) => send(profile, cabinet, fields, signal),
    retry: (profile, signal) => send(profile, null, null, signal),
    discardPending: (profile) => { const command = pending(profile); if (command) discard(command); }
  };
  return api;
}

export function createSessionGuard() {
  let current;
  return {
    start() {
      current?.abort();
      current = new AbortController();
      return current.signal;
    },
    clear() {
      current?.abort();
      current = undefined;
    },
    owns: (signal) => current?.signal === signal && !signal.aborted
  };
}
