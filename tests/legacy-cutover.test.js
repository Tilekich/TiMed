import test from 'node:test';
import assert from 'node:assert/strict';
import { createLegacyFence } from '../js/legacy-cutover.js';
import { ApiError, createLocalAdapter, createServerAdapter } from '../js/inventory-data.js';
import { createWebInventory } from '../js/web-inventory-ui.js';

test('managed local snapshots cannot overwrite or reset state saved by the previous writer', () => {
  const values = new Map([['timed.mvp.v2', '{"version":3,"session":null,"users":[]}']]);
  const store = { getItem: (key) => values.get(key) ?? null, setItem: (key, value) => values.set(key, value),
    removeItem: (key) => values.delete(key) };
  const tab = createLocalAdapter(store, { trackSnapshot: true });
  const stale = tab.load();
  const newer = '{"version":3,"session":null,"users":[],"note":"newer"}';
  store.setItem('timed.mvp.v2', newer);
  assert.throws(() => tab.save(stale), /snapshot changed/i);
  assert.throws(() => tab.reset(), /snapshot changed/i);
  assert.equal(store.getItem('timed.mvp.v2'), newer);
  tab.save(tab.load());
  assert.equal(store.getItem('timed.mvp.v2'), newer);
});

function browserFixture() {
  const values = new Map([['timed.mvp.v2', 'original fixture']]);
  const store = { getItem: (key) => values.get(key) ?? null, setItem: (key, value) => values.set(key, value),
    removeItem: (key) => values.delete(key) };
  let locked = false;
  const locks = {
    async request(_name, _options, run) {
      if (locked) return run(null);
      locked = true;
      try { return await run({}); } finally { locked = false; }
    }
  };
  return { store, locks };
}

const target = { accountId: 'person', householdId: 'group', cabinetId: 'primary' };
const importId = 'fixture';
const browserId = 'browser';
const activation = (unchanged, send) => ({ unchanged, prepare: async () => send });

test('an existing local writer blocks switching; after acknowledgement no new writer can open', async () => {
  const shared = browserFixture();
  const writer = createLegacyFence({ managed: true, ...shared });
  const checkout = createLegacyFence({ managed: true, ...shared });
  const unchanged = () => shared.store.getItem('timed.mvp.v2') === 'original fixture';
  assert.ok(await writer.enter());
  assert.ok(writer.writable());
  await assert.rejects(checkout.switchTo(target, importId, browserId, activation(unchanged, assert.fail)), /Закройте вкладки/);
  writer.leave();
  await new Promise(queueMicrotask);
  await checkout.switchTo(target, importId, browserId, activation(unchanged, () => {
    assert.equal(checkout.browser(target), browserId);
    assert.equal(writer.writable(), false);
  }));
  assert.equal(await writer.enter(), false);
  assert.ok(unchanged());
});

test('lost acknowledgement preserves the exact fence across reopening and isolates accounts', async () => {
  const shared = browserFixture();
  const first = createLegacyFence({ managed: true, ...shared });
  await assert.rejects(first.switchTo(target, importId, browserId, activation(() => true, () => {
    throw new Error('connection lost');
  })), /connection lost/);
  const reopened = createLegacyFence({ managed: true, ...shared });
  assert.equal(reopened.browser(target, importId), browserId);
  assert.equal(reopened.browser({ ...target, accountId: 'other' }), undefined);
  assert.equal(await reopened.enter(), false);
  assert.equal(await reopened.switchTo(target, importId, browserId, activation(() => true, () => 'active')), 'active');
});

test('activation preflight failure does not fence local writes', async () => {
  const fixture = browserFixture();
  const fence = createLegacyFence({ managed: true, ...fixture });
  await assert.rejects(fence.switchTo(target, importId, browserId, {
    unchanged: () => true, prepare: async () => { throw new Error('preflight failed'); }
  }), /preflight failed/);
  assert.equal(fence.browser(target), undefined);
  assert.ok(await fence.enter());
  fence.leave();
});

test('a definitive refusal clears only a fence created by that attempt', async () => {
  const fixture = browserFixture();
  const fence = createLegacyFence({ managed: true, ...fixture });
  const refuse = new Error('definitive refusal');
  const denied = { ...activation(() => true, () => { throw refuse; }), rejected: (error) => error === refuse };
  await assert.rejects(fence.switchTo(target, importId, browserId, denied), /definitive refusal/);
  assert.equal(fence.browser(target), undefined);
  await assert.rejects(fence.switchTo(target, importId, browserId, activation(() => true, () => {
    throw new Error('unknown outcome');
  })), /unknown outcome/);
  await assert.rejects(fence.switchTo(target, importId, browserId, denied), /definitive refusal/);
  assert.equal(fence.browser(target), browserId);
});

test('changed source and unavailable write fence cannot activate', async () => {
  const shared = browserFixture();
  const managed = createLegacyFence({ managed: true, ...shared });
  const unsupported = createLegacyFence({ managed: false, ...shared });
  await assert.rejects(unsupported.switchTo(target, importId, browserId, activation(() => true, assert.fail)), /не поддерживает/);
  await assert.rejects(managed.switchTo(target, importId, browserId, activation(() => false, assert.fail)), /снимок изменился/);
  await managed.switchTo(target, importId, browserId, activation(() => shared.store.getItem('timed.mvp.v2') === 'original fixture',
    () => shared.store.setItem('timed.mvp.v2', 'simulated external drift')));
  assert.equal(managed.browser(target), undefined);
  assert.equal(await managed.enter(), false);
});

test('only matching browser state and server commands carry the cutover header', async () => {
  const calls = [];
  const profile = { id: '11111111-1111-4111-8111-111111111111',
    personal_household_id: '22222222-2222-4222-8222-222222222222', display_name: 'Synthetic' };
  const store = { reserve: async () => true, settle: async () => {} };
  const api = createServerAdapter({ store, uuid: () => 'command-fixture', fetcher: async (path, args) => {
    calls.push([path, args.headers?.['X-Timed-Cutover-Browser']]);
    if (path === '/v1/me') return Response.json(profile);
    if (path.endsWith('/commands')) return Response.json({
      status: 'applied', command_id: 'command-fixture', entity_id: 'place-fixture'
    });
    return Response.json({ state: 'active' });
  } });
  await api.legacyCutover(profile, 'cabinet', 'status', undefined, undefined, browserId);
  await api.execute(profile, 'cabinet', { kind: 'place.create', entity_id: 'place-fixture' }, undefined, browserId);
  assert.deepEqual(calls.map(([, header]) => header), [browserId, undefined, browserId]);
});

test('a cutover rejection retains pending state until explicit result-only resolution', async () => {
  const profile = { id: '11111111-1111-4111-8111-111111111111',
    personal_household_id: '22222222-2222-4222-8222-222222222222', display_name: 'Synthetic' };
  const command = { command_id: 'pending-id', entity_id: 'synthetic-place', cabinet_id: 'cabinet', kind: 'place.create' };
  let pending = command;
  const store = { get: async () => pending, settle: async () => { pending = null; } };
  const api = createServerAdapter({ store, fetcher: async (path, args) => {
    if (path === '/v1/me') return Response.json(profile);
    assert.deepEqual(JSON.parse(args.body), command);
    const reason = path.endsWith('?resolve_only=true') ? 'command_not_applied' : 'legacy_cutover_required';
    return Response.json({ command_id: command.command_id, entity_id: command.entity_id, status: 'conflict', reason },
      { status: 409 });
  } });
  await assert.rejects(api.retry(profile), { reason: 'legacy_cutover_required' });
  assert.equal(pending, command);
  await assert.rejects(api.retry(profile, undefined, undefined, true), { reason: 'command_not_applied' });
  assert.equal(pending, null);
});

test('migration authorization failure clears the displayed server workspace', async (t) => {
  const originalDocument = globalThis.document;
  const originalChannel = globalThis.BroadcastChannel;
  const auth = {};
  globalThis.document = { querySelector: () => auth };
  globalThis.BroadcastChannel = undefined;
  t.after(() => {
    globalThis.document = originalDocument;
    globalThis.BroadcastChannel = originalChannel;
  });
  const profile = { id: target.accountId, personal_household_id: target.householdId, display_name: 'Synthetic' };
  let revoked = false;
  let displayed = false;
  const web = createWebInventory({
    api: {
      profile: async () => profile,
      cabinets: async () => [{ id: target.cabinetId, name: 'Synthetic cabinet' }],
      inventory: async () => ({ meds: [] }),
      pending: async () => null,
      verifyProfile: async () => { if (revoked) throw new ApiError(401, 'unavailable'); }
    },
    store: { getItem: () => 'server', setItem() {} },
    ui: { show: () => { displayed = true; }, clear: () => { displayed = false; }, inert() {}, icon: () => '' }
  });
  await web.refreshCutover();
  assert.ok(displayed);
  const destination = web.migrationTarget();
  revoked = true;
  await assert.rejects(web.readMigrationTarget(destination, new AbortController().signal), { status: 401 });
  assert.equal(web.user, null);
  assert.equal(displayed, false);
  assert.equal(web.mode, 'entry');
});
