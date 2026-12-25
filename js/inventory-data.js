import { readState, writeState, STORAGE_KEY, BACKUP_KEY } from './storage.js';
import { saveMedication, adjustQuantity, removeMedication } from './medications.js';
import { upsertPlace, removePlace, inferPlaceIcon, PLACE_TONES } from './places.js';
import { createPendingInventoryStore } from './pending-inventory.js';

export const GUEST_DATA_KEY = 'timed.web.guest.v1';

export function createLocalAdapter(store, { separateGuest = false, trackSnapshot = false } = {}) {
  const keyFor = (key) => separateGuest
    ? (key === BACKUP_KEY ? `${GUEST_DATA_KEY}.backup` : GUEST_DATA_KEY)
    : key;
  let snapshot;
  const data = {
    getItem: (key) => store.getItem(keyFor(key)),
    setItem(key, value) {
      store.setItem(keyFor(key), value);
      if (key === STORAGE_KEY) snapshot = value;
    }
  };
  function checkSnapshot() {
    if (trackSnapshot && snapshot !== data.getItem(STORAGE_KEY)) throw new Error('Local snapshot changed');
  }
  return {
    load() {
      snapshot = data.getItem(STORAGE_KEY);
      return readState({ getItem: () => snapshot });
    },
    save(state) {
      checkSnapshot();
      writeState(state, data);
    },
    reset() {
      checkSnapshot();
      for (const key of [STORAGE_KEY, BACKUP_KEY]) store.removeItem(keyFor(key));
      snapshot = null;
    },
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

// The server refused without recording the command, so its earlier copy may still have an outcome.
const UNRECORDED = ['legacy_cutover_required', 'schedule_unavailable', 'schedule_read_only'];

const pathFor = (profile) => `/v1/households/${encodeURIComponent(profile.personal_household_id)}`;
const cabinetPath = (profile, cabinet) => `${pathFor(profile)}/cabinets/${encodeURIComponent(cabinet)}`;
const query = (path, params) => `${path}?${new URLSearchParams(params)}`;
const commandScope = (profile) => `${profile.id}:${profile.personal_household_id}`;

export function createServerAdapter({
  fetcher = fetch, uuid = () => crypto.randomUUID(), store = createPendingInventoryStore()
} = {}) {
  let busy = false;

  async function request(path, { body, signal, method = body === undefined ? 'GET' : 'POST', legacy = false, browser } = {}) {
    const writing = method !== 'GET';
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
        signal: controller.signal, ...(writing ? { method } : {}),
        ...(body !== undefined || browser ? {
          headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
            ...(browser ? { 'X-Timed-Cutover-Browser': browser } : {}) }
        } : {}),
        ...(body !== undefined ? { body: JSON.stringify(body) } : {})
      });
      result = await response.json().catch(() => null);
      if (controller.signal.aborted) throw new Error('Request aborted');
    } catch {
      throw new ApiError(0, 'unavailable', { uncertain: writing });
    } finally {
      clearTimeout(timeout);
      signal?.removeEventListener('abort', abort);
    }
    if (legacy) {
      if (method === 'DELETE' && response.status === 204) return {};
      if (!response.ok || !result || typeof result !== 'object') {
        throw new ApiError(response.status, typeof result?.detail === 'string' ? result.detail : 'unavailable',
          { uncertain: method === 'POST' && response.status >= 500 });
      }
      return result;
    }
    if (writing) {
      const matched = result?.command_id === body.command_id && result?.entity_id === body.entity_id;
      if (response.ok && matched && result.status === 'applied') return result;
      if (matched && ['conflict', 'rejected'].includes(result.status) && typeof result.reason === 'string'
          && [404, 409, 422].includes(response.status)) {
        throw new ApiError(response.status, result.reason, { uncertain: UNRECORDED.includes(result.reason) });
      }
      if (response.status === 422 && Array.isArray(result?.detail) && result.detail.length &&
          result.detail.every((issue) => issue?.loc?.[0] === 'body' && typeof issue.type === 'string')) {
        throw new ApiError(422, 'invalid_command');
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

  async function listOf(path, signal) {
    // The legacy flag keeps the reason of a refusal, such as a disabled schedule.
    const page = await request(path, { signal, legacy: true });
    if (!Array.isArray(page.items)) throw new ApiError(0, 'invalid_response');
    return page;
  }

  async function verifyProfile(profile, signal) {
    const session = await api.profile(signal);
    if (session.id !== profile.id || session.personal_household_id !== profile.personal_household_id) {
      throw new ApiError(401, 'account_changed');
    }
  }

  async function send(profile, cabinet, fields, signal, browser, resolveOnly = false) {
    if (busy) throw new ApiError(0, 'busy');
    if (signal?.aborted) throw new ApiError(0, 'unavailable');
    busy = true;
    try {
      await verifyProfile(profile, signal);
      const scope = commandScope(profile);
      const command = fields ? { ...fields, command_id: uuid(), cabinet_id: cabinet } : await store.get(scope);
      if (!command) throw new ApiError(0, 'no_pending');
      if (fields && !await store.reserve(scope, command)) {
        throw new ApiError(0, 'pending');
      }
      let result;
      try {
        const path = `${pathFor(profile)}/commands`;
        result = await request(resolveOnly ? query(path, { resolve_only: true }) : path, { body: command, signal, browser });
      } catch (error) {
        if (!error.uncertain) await store.settle(scope, command.command_id);
        throw error;
      }
      await store.settle(scope, command.command_id);
      return result;
    } finally {
      busy = false;
    }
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
    legacyImport(profile, cabinet, operation, body, signal) {
      const path = `${cabinetPath(profile, cabinet)}/legacy-import`;
      const options = { body, signal, legacy: true };
      switch (operation) {
        case 'preview': return request(`${path}/preview`, options);
        case 'commit':
        case 'status': return request(path, options);
        case 'history': return request(`${path}/history`, options);
        case 'delete-history': return request(`${path}/history`, { ...options, method: 'DELETE' });
        default: throw new Error('Unknown legacy import operation');
      }
    },
    legacyCutover(profile, cabinet, operation, body, signal, browser) {
      const path = `${cabinetPath(profile, cabinet)}/legacy-cutover`;
      if (!['status', 'review', 'activate'].includes(operation)) throw new Error('Unknown cutover operation');
      return request(operation === 'review' ? `${path}/review` : path, { body, signal, browser, legacy: true });
    },
    schedule: {
      plans: (profile, signal) => listOf(query(`${pathFor(profile)}/plans`, { status: 'active' }), signal),
      debits: (profile, cabinet, slot, day, signal) =>
        listOf(query(`${cabinetPath(profile, cabinet)}/manual-debits`, { slot_id: slot, local_day: day }), signal),
      intakes: (profile, from, to, signal) => listOf(query(`${pathFor(profile)}/intakes`, { from, to }), signal),
      events: (profile, id, signal) => listOf(`${pathFor(profile)}/intakes/${encodeURIComponent(id)}/events`, signal)
    },
    legacySchedule(profile, cabinet, operation, body, signal, browser) {
      const path = `${cabinetPath(profile, cabinet)}/legacy-schedule`;
      if (!['status', 'transfer', 'resolve'].includes(operation)) throw new Error('Unknown schedule transfer operation');
      return request(operation === 'transfer' ? path : `${path}/${operation}`, { body, signal, browser, legacy: true });
    },
    search: (params, signal) => request(query('/v1/catalog/search', params), { signal }),
    product: (id, params, signal) => request(query(`/v1/catalog/products/${encodeURIComponent(id)}`, params), { signal }),
    package: (id, market, signal) => request(query(`/v1/catalog/packages/${encodeURIComponent(id)}`, { market }), { signal }),
    lookup: (params, signal) => request(query('/v1/catalog/lookup', params), { signal }),
    verifyProfile, pending: (profile) => store.get(commandScope(profile)), newId: uuid,
    execute: (profile, cabinet, fields, signal, browser) => send(profile, cabinet, fields, signal, browser),
    retry: (profile, signal, browser, resolveOnly) => send(profile, null, null, signal, browser, resolveOnly)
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
