import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createLocalAdapter, createServerAdapter, createSessionGuard, GUEST_DATA_KEY, stockAmount
} from '../js/inventory-data.js';
import { BACKUP_KEY, STORAGE_KEY } from '../js/storage.js';

function memory(initial = {}) {
  const values = new Map(Object.entries(initial));
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
    removeItem: (key) => values.delete(key)
  };
}

function pendingStore() {
  const values = new Map();
  return {
    get: async (key) => values.get(key) ?? null,
    async reserve(key, body) {
      if (values.has(key)) return false;
      values.set(key, body);
      return true;
    },
    async settle(key, commandId) {
      if (values.get(key)?.command_id === commandId) values.delete(key);
    }
  };
}

const id = (suffix) => `00000000-0000-4000-8000-${String(suffix).padStart(12, '0')}`;
const alice = { id: id(1), personal_household_id: id(2), display_name: 'Synthetic Alice' };
const bob = { id: id(3), personal_household_id: id(4), display_name: 'Synthetic Bob' };
const batch = id(5);
const cabinet = id(6);
const json = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });
const applied = (body) => json({ command_id: body.command_id, entity_id: body.entity_id, status: 'applied' });

test('guest adapter preserves legacy keys and existing local inventory behavior', () => {
  const original = JSON.stringify({ version: 2, users: [], session: null });
  const store = memory({ [STORAGE_KEY]: original, [BACKUP_KEY]: 'original backup' });
  const local = createLocalAdapter(store, { separateGuest: true });
  const state = local.load();
  assert.equal(state.users.length, 0);
  const user = { id: 'guest', guest: true, meds: [], purchases: [], places: [] };
  state.users.push(user);
  state.session = user.id;
  const place = local.upsertPlace(user, 'Synthetic shelf', '');
  const medicine = local.saveMedication(user, { name: 'Synthetic stock', qty: '2', unit: 'шт.',
    expMonth: '2034-01', placeId: place.id });
  local.adjustQuantity(user, medicine.id, 1);
  local.save(state);
  assert.equal(local.load().users[0].meds[0].qty, 3);
  assert.equal(store.getItem(STORAGE_KEY), original);
  assert.equal(store.getItem(BACKUP_KEY), 'original backup');
  assert.ok(store.getItem(GUEST_DATA_KEY));
  local.reset();
  assert.equal(store.getItem(GUEST_DATA_KEY), null);
  assert.equal(createLocalAdapter(store).load().users.length, 0);
  assert.equal(store.getItem(STORAGE_KEY), original);
  assert.equal(store.getItem(BACKUP_KEY), 'original backup');
});

test('server adapter pages inventory and retains exact decimal strings and expiry metadata', async () => {
  const called = [];
  const adapter = createServerAdapter({ store: pendingStore(), fetcher: async (url, options) => {
    called.push(url);
    assert.equal(options.credentials, 'same-origin');
    assert.equal(options.cache, 'no-store');
    assert.equal(options.redirect, 'error');
    const path = new URL(url, 'https://timed.test');
    if (url === '/v1/me') return json(alice);
    if (path.pathname.endsWith('/cabinets')) {
      return path.searchParams.has('after') ? json({ items: [{ id: id(9) }] }) :
        json({ items: [{ id: cabinet }], next_after: cabinet });
    }
    if (path.pathname.endsWith('/places')) return json({ items: [{ id: id(8), name: 'Shelf', version: 2 }] });
    if (path.pathname.endsWith('/items')) return json({ items: [{ id: id(7), balance: '999999999999999.000001' }] });
    if (path.pathname.endsWith('/batches')) return json({ items: [{
      id: batch, item_id: id(7), display_name: 'Synthetic stock', balance: '999999999999999.000001',
      unit: 'pack', place_id: id(8), expires_on: '2034-01-08', expiry_precision: 'day', version: 5
    }] });
    if (path.pathname.endsWith('/inventory-units')) return json([{ code: 'pack', display_name: 'Pack' }]);
    assert.fail(`Unexpected route ${url}`);
  } });
  const profile = await adapter.profile();
  assert.deepEqual((await adapter.cabinets(profile)).map(({ id }) => id), [cabinet, id(9)]);
  const { meds, places, items } = await adapter.inventory(profile, cabinet);
  assert.equal(meds[0].qty, '999999999999999.000001');
  assert.equal(meds[0].expiryPrecision, 'day');
  assert.equal(meds[0].version, 5);
  assert.equal(places[0].version, 2);
  assert.equal(items[0].id, id(7));
  assert.ok(called.slice(1).every((url) => url.includes(alice.personal_household_id)));
  assert.equal(stockAmount('0,000001', true), '0.000001');
  assert.throws(() => stockAmount('1e-6', true));
});

test('ambiguous write is retried with the identical command after adapter recreation', async () => {
  const store = pendingStore();
  const posts = [];
  const fetcher = async (url, options) => {
    if (url === '/v1/me') return json(alice);
    posts.push(JSON.parse(options.body));
    if (posts.length === 1) throw new Error('Synthetic network loss');
    return applied(posts.at(-1));
  };
  const first = createServerAdapter({ store, fetcher, uuid: () => id(12) });
  const input = { kind: 'stock.credit', entity_id: batch, base_version: 3, quantity: '0.25' };
  await assert.rejects(first.execute(alice, cabinet, input), { uncertain: true });
  assert.ok(await first.pending(alice));
  let generated = 0;
  const reopened = createServerAdapter({ store, fetcher, uuid: () => { generated++; return id(99); } });
  await assert.rejects(reopened.execute(alice, cabinet, input), { reason: 'pending' });
  const beforeRetry = generated;
  await reopened.retry(alice);
  assert.equal(generated, beforeRetry);
  assert.deepEqual(posts[1], posts[0]);
  assert.equal(posts[1].command_id, id(12));
  assert.equal(await reopened.pending(alice), null);
});

test('terminal version conflict is surfaced without a retry, but unconfirmed acknowledgements remain pending', async () => {
  const store = pendingStore();
  const posts = [];
  const adapter = createServerAdapter({ store, uuid: () => id(13 + posts.length), fetcher: async (url, options) => {
    if (url === '/v1/me') return json(alice);
    posts.push(JSON.parse(options.body));
    return posts.length === 1
      ? json({ command_id: id(13), entity_id: batch, status: 'conflict', reason: 'stale_version' }, 409)
      : json({ command_id: id(99), entity_id: batch, status: 'applied' });
  } });
  const input = { kind: 'stock.debit', entity_id: batch, base_version: 2, quantity: '1' };
  await assert.rejects(adapter.execute(alice, cabinet, input), { status: 409, reason: 'stale_version' });
  assert.equal(await adapter.pending(alice), null);
  assert.equal(posts.length, 1);
  await assert.rejects(adapter.execute(alice, cabinet, { ...input, base_version: 3 }), { uncertain: true });
  assert.equal((await adapter.pending(alice)).command_id, id(14));
});

test('expired authorization does not issue a write, and another account cannot display or replay a pending command', async () => {
  const store = pendingStore();
  let identity = 'expired';
  const adapter = createServerAdapter({ store, uuid: () => id(15), fetcher: async (url, options) => {
    if (url !== '/v1/me') {
      assert.equal(identity, 'alice');
      assert.equal(JSON.parse(options.body).command_id, id(15));
      throw new Error('reply lost');
    }
    if (identity === 'expired') return json({ detail: 'Authentication required' }, 401);
    return json(identity === 'alice' ? alice : bob);
  } });
  const input = { kind: 'stock.credit', entity_id: batch, base_version: 1, quantity: '2' };
  await assert.rejects(adapter.execute(alice, cabinet, input), { status: 401 });
  assert.equal(await adapter.pending(alice), null);
  identity = 'alice';
  await assert.rejects(adapter.execute(alice, cabinet, input), { uncertain: true });
  identity = 'bob';
  await assert.rejects(adapter.retry(alice), { status: 401, reason: 'account_changed' });
  assert.equal(await adapter.pending(bob), null);
  assert.equal((await adapter.pending(alice)).entity_id, batch);
});

test('a response that arrives after a session switch is discarded even if fetch ignores cancellation', async () => {
  let respond;
  const adapter = createServerAdapter({ store: pendingStore(), fetcher: () =>
    new Promise((resolve) => { respond = resolve; }) });
  const guard = createSessionGuard();
  const previous = guard.start();
  const staleRead = adapter.profile(previous);
  const next = guard.start();
  assert.ok(previous.aborted);
  assert.equal(guard.owns(previous), false);
  assert.equal(guard.owns(next), true);
  respond(json(alice));
  guard.clear();
  assert.equal(guard.owns(next), false);
  await assert.rejects(staleRead, { status: 0 });
});

test('when a pending command cannot be saved, the server adapter never sends it', async () => {
  const adapter = createServerAdapter({ store: { ...pendingStore(), async reserve() { throw new Error('quota'); } },
    uuid: () => id(16), fetcher: async (url) => {
      assert.equal(url, '/v1/me', 'only the authenticated profile can be fetched before saving');
      return json(alice);
    } });
  await assert.rejects(adapter.execute(alice, cabinet, { kind: 'place.create', entity_id: id(17), name: 'Shelf' }), /quota/);
});

test('another tab cannot reserve a new UUID while the first write is unresolved', async () => {
  const store = pendingStore();
  let release;
  let sent;
  const started = new Promise((resolve) => { sent = resolve; });
  const posted = new Promise((resolve) => { release = resolve; });
  const first = createServerAdapter({ store, uuid: () => id(21), fetcher: async (url, options) => {
    if (url === '/v1/me') return json(alice);
    sent();
    await posted;
    return applied(JSON.parse(options.body));
  } });
  const second = createServerAdapter({ store, uuid: () => id(22), fetcher: async (url) => {
    assert.equal(url, '/v1/me');
    return json(alice);
  } });
  const fields = { kind: 'stock.debit', entity_id: batch, base_version: 4, quantity: '1' };
  const running = first.execute(alice, cabinet, fields);
  await started;
  try {
    await assert.rejects(second.execute(alice, cabinet, fields), { reason: 'pending' });
    assert.equal((await second.pending(alice)).command_id, id(21));
  } finally {
    release();
    await running;
  }
  assert.equal(await second.pending(alice), null);
});

test('request validation failure does not leave a command permanently pending', async () => {
  const adapter = createServerAdapter({ store: pendingStore(), uuid: () => id(23), fetcher: async (url) => {
    if (url === '/v1/me') return json(alice);
    return json({ detail: [{ loc: ['body', 'name'], type: 'string_too_short' }] }, 422);
  } });
  await assert.rejects(adapter.execute(alice, cabinet, { kind: 'place.create', entity_id: id(24), name: '' }),
    { status: 422, reason: 'invalid_command' });
  assert.equal(await adapter.pending(alice), null);
});
