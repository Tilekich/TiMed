import test from 'node:test';
import assert from 'node:assert/strict';
import { createLegacyFence } from '../js/legacy-cutover.js';
import { createServerAdapter } from '../js/inventory-data.js';

function browserFixture() {
  const values = new Map([['timed.mvp.v2', 'original fixture']]);
  const store = { getItem: (key) => values.get(key) ?? null, setItem: (key, value) => values.set(key, value) };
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

test('an existing local writer blocks switching; after acknowledgement no new writer can open', async () => {
  const shared = browserFixture();
  const writer = createLegacyFence({ managed: true, ...shared });
  const checkout = createLegacyFence({ managed: true, ...shared });
  const unchanged = () => shared.store.getItem('timed.mvp.v2') === 'original fixture';
  assert.ok(await writer.enter());
  assert.ok(writer.writable());
  await assert.rejects(checkout.switchTo(target, importId, browserId, unchanged, () => assert.fail()), /Закройте вкладки/);
  writer.leave();
  await new Promise(queueMicrotask);
  await checkout.switchTo(target, importId, browserId, unchanged, () => {
    assert.equal(checkout.browser(target), browserId);
    assert.equal(writer.writable(), false);
  });
  assert.equal(await writer.enter(), false);
  assert.ok(unchanged());
});

test('lost acknowledgement preserves the exact fence across reopening and isolates accounts', async () => {
  const shared = browserFixture();
  const first = createLegacyFence({ managed: true, ...shared });
  await assert.rejects(first.switchTo(target, importId, browserId, () => true, () => {
    throw new Error('connection lost');
  }), /connection lost/);
  const reopened = createLegacyFence({ managed: true, ...shared });
  assert.equal(reopened.browser(target, importId), browserId);
  assert.equal(reopened.browser({ ...target, accountId: 'other' }), undefined);
  assert.equal(await reopened.enter(), false);
  assert.equal(await reopened.switchTo(target, importId, browserId, () => true, () => 'active'), 'active');
});

test('changed source and unavailable write fence cannot activate', async () => {
  const shared = browserFixture();
  const managed = createLegacyFence({ managed: true, ...shared });
  const unsupported = createLegacyFence({ managed: false, ...shared });
  await assert.rejects(unsupported.switchTo(target, importId, browserId, () => true, () => assert.fail()), /не поддерживает/);
  await assert.rejects(managed.switchTo(target, importId, browserId, () => false, () => assert.fail()), /снимок изменился/);
  await managed.switchTo(target, importId, browserId, () => shared.store.getItem('timed.mvp.v2') === 'original fixture',
    () => shared.store.setItem('timed.mvp.v2', 'simulated external drift'));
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
