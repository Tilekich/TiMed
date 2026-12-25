import assert from 'node:assert/strict';
import test from 'node:test';
import { ApiError, createServerAdapter } from '../js/inventory-data.js';
import { buildTransfer, countReminders, describeReminders, suggestGroups } from '../js/schedule-transfer.js';
import { createWebInventory } from '../js/web-inventory-ui.js';
import { enough, loadSchedule, orderBatches } from '../js/web-schedule-ui.js';

const id = (suffix) => `00000000-0000-4000-8000-${String(suffix).padStart(12, '0')}`;
const alice = { id: id(1), personal_household_id: id(2), display_name: 'Synthetic Alice' };
const bob = { id: id(3), personal_household_id: id(4), display_name: 'Synthetic Bob' };
const json = (value, status = 200) => new Response(JSON.stringify(value), { status });
const TODAY = '2026-03-10';

const dose = (suffix, state, extra = {}) => ({
  id: id(suffix), slot_id: id(suffix + 100), plan_id: id(50), item_id: id(60), display_name: 'Synthetic <b>stock</b>',
  unit: 'pack', quantity: '1.5', local_day: TODAY, local_time: `0${suffix % 10}:00`, due_at: `${TODAY}T02:00:00Z`, state,
  origin: state === 'unmarked' ? null : state === 'counted_before' ? 'imported' : 'server', marked_at: null,
  batch_id: null, version: ['taken', 'missed'].includes(state) ? 3 : 0, own: true,
  editable: state !== 'counted_before', ...extra
});
const plan = { id: id(50), item_id: id(60), display_name: 'Synthetic <b>stock</b>', unit: 'pack', dose: '1.5',
  starts_on: '2026-03-01', ends_on: null, zone: 'Asia/Bishkek', today: TODAY, visibility: 'private', own: true,
  editable: true, version: 4, slots: [] };

function pendingStore() {
  const values = new Map();
  return {
    values, get: async (key) => values.get(key) ?? null,
    async reserve(key, body) { if (values.has(key)) return false; values.set(key, body); return true; },
    async settle(key, command) { if (values.get(key)?.command_id === command) values.delete(key); }
  };
}

function workspace(t, { respond, doses = [], plans = [plan], scheduleStatus = 200 }) {
  const original = { document: globalThis.document, channel: globalThis.BroadcastChannel };
  globalThis.document = { querySelector: () => ({}) };
  globalThis.BroadcastChannel = undefined;
  t.after(() => { globalThis.document = original.document; globalThis.BroadcastChannel = original.channel; });
  const state = { profile: alice, posts: [], sheet: '', shown: '', doses, plans, scheduleStatus };
  const store = pendingStore();
  let serial = 900;
  const api = createServerAdapter({ store, uuid: () => id(serial++), async fetcher(url, { method, body }) {
    const path = new URL(url, 'https://timed.test');
    if (url === '/v1/me') return state.profile ? json(state.profile) : json({ detail: 'Authentication required' }, 401);
    if (method === 'POST') {
      const command = JSON.parse(body);
      state.posts.push({ command, resolve: path.searchParams.has('resolve_only') });
      return respond(command, path.searchParams.has('resolve_only'), state);
    }
    if (path.pathname.endsWith('/plans') || path.pathname.endsWith('/intakes')) {
      if (state.scheduleStatus !== 200) {
        return json({ detail: state.scheduleStatus === 404 ? 'schedule_unavailable' : 'down' }, state.scheduleStatus);
      }
      assert.ok(path.pathname.includes(state.profile.personal_household_id));
      const own = state.profile === alice;
      return json({ items: !own ? [] : path.pathname.endsWith('/plans') ? state.plans : state.doses });
    }
    if (path.pathname.endsWith('/inventory-units')) return json([]);
    if (path.pathname.endsWith('/cabinets')) return json({ items: [{ id: id(6), name: 'Synthetic cabinet' }] });
    return json({ items: [] });
  } });
  const web = createWebInventory({
    api, store: { getItem: () => 'server', setItem() {} },
    ui: {
      show: () => { state.shown = web.scheduleVisible ? web.renderSchedule() : 'off'; },
      render: () => { state.shown = web.scheduleVisible ? web.renderSchedule() : 'off'; },
      clear: () => { state.shown = state.sheet = ''; }, openSheet: (html) => { state.sheet = html; },
      closeSheet: () => { state.sheet = ''; }, sheetHead: (title) => title, icon: () => '', toast() {}, hidePrivate() {}, inert() {}
    }
  });
  return { web, state, store };
}

const settled = () => new Promise((resolve) => setTimeout(resolve, 20));
const applied = (body) => json({ command_id: body.command_id, entity_id: body.entity_id, status: 'applied' });

test('today shows four distinct states and escapes names', async (t) => {
  const { web, state } = workspace(t, { respond: applied, doses: [
    dose(1, 'unmarked'), dose(2, 'taken'), dose(3, 'missed'), dose(4, 'counted_before'),
    dose(5, 'counted_before', { origin: 'declared' }), dose(6, 'unmarked', { local_day: '2026-03-11' })
  ] });
  await web.refreshCutover();
  assert.equal(state.shown.match(/class="dose[ "]/g).length, 5, 'another day is not today');
  for (const text of ['не отмечено', 'принято', 'пропущено', 'учтено до переноса',
    'перенесено из локальной истории', 'указано вами при переносе', 'Не отмечено: 1 из 5']) assert.ok(state.shown.includes(text), text);
  assert.ok(!state.shown.includes('<b>stock'));
  // An unmarked dose is never presented as a missed one.
  assert.equal(state.shown.match(/is-missed/g).length, 1);
  web.action('schedule-dose', { id: id(4) });
  assert.match(state.sheet, /списать её ещё раз нельзя/);
  assert.ok(!state.sheet.includes('server-dose-form') && !state.sheet.includes('schedule-undo'));
});

test('undo and miss carry the seen version of the dose', async (t) => {
  const { web, state } = workspace(t, { respond: applied, doses: [dose(1, 'unmarked'), dose(2, 'taken')] });
  await web.refreshCutover();
  web.action('schedule-miss', { id: id(1) });
  await settled();
  web.action('schedule-undo', { id: id(2) });
  await settled();
  assert.deepEqual(state.posts.map(({ command: { command_id, cabinet_id, ...rest } }) => rest), [
    { entity_id: id(1), slot_id: id(101), local_day: TODAY, base_version: 0, kind: 'intake.miss' },
    { kind: 'intake.undo', entity_id: id(2), base_version: 3 }
  ]);
});

test('an unknown result blocks other marks until it is resolved without a repeat', async (t) => {
  let lost = true;
  const { web, state, store } = workspace(t, { doses: [dose(1, 'unmarked'), dose(2, 'taken')], respond(body, resolve) {
    if (lost) throw new Error('reply lost');
    assert.ok(resolve);
    return applied(body);
  } });
  await web.refreshCutover();
  web.action('schedule-miss', { id: id(1) });
  await settled();
  assert.equal(store.values.size, 1);
  web.action('schedule-undo', { id: id(2) });
  await settled();
  assert.equal(state.posts.length, 1, 'a second mark is not sent while the first is unresolved');
  assert.match(web.banner(), /server-resolve/);
  lost = false;
  await web.refreshCutover();  // Reopening the page keeps the pending command.
  assert.match(web.banner(), /Проверить результат без повтора/);
  web.action('server-resolve', {});
  await settled();
  assert.equal(state.posts[1].command.command_id, state.posts[0].command.command_id);
  assert.equal(store.values.size, 0);
});

test('a schedule switched off on the server keeps an uncertain command and hides the screens', async (t) => {
  const { web, state, store } = workspace(t, { doses: [dose(1, 'unmarked')], respond(body, resolve, current) {
    current.scheduleStatus = 404;
    return json({ command_id: body.command_id, entity_id: body.entity_id, status: 'conflict',
      reason: resolve ? 'command_not_applied' : 'schedule_unavailable' }, 409);
  } });
  await web.refreshCutover();
  web.action('schedule-miss', { id: id(1) });
  await settled();
  assert.equal(store.values.size, 1);
  assert.equal(state.shown, 'off');
  assert.match(web.banner(), /server-resolve/);
  web.action('server-resolve', {});
  await settled();
  assert.equal(store.values.size, 0);
});

test('schedule failure keeps the cabinet open; another account sees nothing of the first', async (t) => {
  const { web, state } = workspace(t, { respond: applied, doses: [dose(1, 'unmarked')], scheduleStatus: 503 });
  await web.refreshCutover();
  assert.equal(web.mode, 'server');
  assert.match(state.shown, /Расписание не загрузилось/);
  state.scheduleStatus = 200;
  await web.refreshCutover();
  assert.match(state.shown, /Synthetic/);
  web.action('schedule-dose', { id: id(1) });
  state.profile = null;
  await web.refreshCutover();
  assert.deepEqual([web.mode, state.shown, state.sheet], ['entry', '', '']);
  state.profile = bob;
  await web.refreshCutover();
  assert.ok(state.shown && !state.shown.includes('Synthetic &lt;b&gt;'));
  web.action('schedule-dose', { id: id(1) });
  assert.equal(state.sheet, '');
  state.profile = alice;
  await web.refreshCutover();
  assert.match(state.shown, /Synthetic &lt;b&gt;/);
});

test('sharing a plan warns about past history and stays private by default', async (t) => {
  const { web, state } = workspace(t, { respond: applied, doses: [] });
  await web.refreshCutover();
  web.action('schedule-plan', { id: id(50) });
  assert.match(state.sheet, /План виден только вам/);
  web.action('schedule-share', { id: id(50) });
  assert.match(state.sheet, /всю историю приёмов, включая прошлую/);
  assert.match(state.sheet, /личной аптечке/);
  assert.equal(state.posts.length, 0);
  web.action('schedule-share-confirm', { id: id(50) });
  await settled();
  assert.equal(state.posts[0].command.visibility, 'family');
});

test('batches are offered by nearest valid expiry, expired ones last, too small ones never', () => {
  const target = dose(1, 'unmarked', { quantity: '0.3' });
  const med = (suffix, exp, qty = '1', itemId = id(60)) => ({ id: id(suffix), exp, qty, itemId });
  const rows = orderBatches([med(1, ''), med(2, '2027-01-31'), med(3, '2026-03-09'), med(4, '2026-03-10'),
    med(5, '2026-04-30', '0.299999'), med(6, '2026-04-30', '9', id(61))], target);
  assert.deepEqual(rows.map((row) => [row.id, row.expired]), [[id(4), false], [id(2), false], [id(1), false], [id(3), true]]);
  assert.ok(enough('999999999999999.000001', '999999999999999.000001'));
  assert.ok(!enough('999999999999999', '999999999999999.000001'));
});

test('loading distinguishes a disabled schedule from a failure and ends an expired session', async () => {
  const api = (error) => ({ schedule: { plans: async () => { throw error; } } });
  assert.deepEqual(await loadSchedule({}, alice), { state: 'off' });
  assert.deepEqual(await loadSchedule(api(new ApiError(404, 'schedule_unavailable')), alice), { state: 'off' });
  assert.deepEqual(await loadSchedule(api(new ApiError(404, 'unavailable')), alice), { state: 'error' });
  assert.deepEqual(await loadSchedule(api(new ApiError(0, 'unavailable')), alice), { state: 'error' });
  await assert.rejects(loadSchedule(api(new ApiError(401, 'unavailable')), alice), { status: 401 });
});

function localReport() {
  const mark = (remId, date) => ({ remId, date });
  return {
    batches: [{ id: 'm1', name: 'Synthetic one', unit: 'таб.' }, { id: 'm2', name: 'Synthetic two', unit: 'мл' }],
    reminders: [
      { id: 'morning', medId: 'm1', time: '08:00', dose: 1 }, { id: 'evening', medId: 'm1', time: '20:00', dose: '1.0' },
      { id: 'other-dose', medId: 'm1', time: '12:00', dose: 2 }, { id: 'legacy', med: 'm2', time: '08:00', dose: 0.5 },
      { id: 'twin', medId: 'm1', time: '08:00', dose: 3 }, { id: 'tiny', medId: 'm2', time: '09:00', dose: '0.0000001' },
      { id: 'moved', medId: 'm2', time: '10:00', dose: 1 }
    ],
    archive: { intakes: [mark('morning', TODAY), mark('morning', '2026-03-09'), mark('evening', '2026-03-08'), mark('evening', '2026-03-11')] }
  };
}

test('every local reminder is accounted for exactly once in the transfer', () => {
  const report = localReport();
  const before = JSON.stringify(report);
  const entries = describeReminders(report, ['moved'], TODAY);
  const groups = suggestGroups(entries);
  assert.deepEqual(groups.map((group) => [group.dose, group.entries.map((entry) => entry.id)]),
    [['1', ['morning', 'evening']], ['2', ['other-dose']], ['0.5', ['legacy']]]);
  assert.deepEqual(entries.filter((entry) => entry.status === 'error').map((entry) => entry.id), ['twin', 'tiny']);
  const morning = entries.find((entry) => entry.id === 'morning');
  assert.deepEqual([morning.markedToday, morning.past], [true, 1]);
  const counts = countReminders(entries, new Set(['morning', 'evening', 'legacy']));
  assert.deepEqual(counts, { total: 7, moving: 3, declined: 1, moved: 1, errors: 2 });
  assert.equal(counts.moving + counts.declined + counts.moved + counts.errors, counts.total);

  const input = { plan: { version: 1 }, groups, selected: new Set(['morning', 'evening', 'legacy']), split: new Set(),
    counted: new Set(['morning', 'legacy', 'other-dose']), history: 'all', consent: true, zone: 'Asia/Bishkek', today: TODAY,
    commandId: id(70) };
  const body = buildTransfer(input);
  assert.deepEqual(body.groups, [
    { dose: '1', reminders: [{ id: 'morning', time: '08:00' }, { id: 'evening', time: '20:00' }] },
    { dose: '0.5', reminders: [{ id: 'legacy', time: '08:00' }] }
  ]);
  // A local mark already proves the dose; a statement about an unselected reminder is not sent.
  assert.deepEqual(body.already_counted, ['legacy']);
  assert.equal(buildTransfer({ ...input, split: new Set([0]) }).groups.length, 3);
  assert.throws(() => buildTransfer({ ...input, consent: false }), /согласие/);
  assert.throws(() => buildTransfer({ ...input, history: '' }), /какие отметки/);
  assert.throws(() => buildTransfer({ ...input, selected: new Set() }), /хотя бы одно/);
  assert.equal(JSON.stringify(report), before);
});
