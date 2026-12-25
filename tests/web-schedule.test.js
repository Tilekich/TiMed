import assert from 'node:assert/strict';
import test from 'node:test';
import { ApiError, createServerAdapter } from '../js/inventory-data.js';
import { buildTransfer, countReminders, describeReminders, suggestGroups } from '../js/schedule-transfer.js';
import { createMigrationPreview } from '../js/migration-preview-ui.js';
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

function workspace(t, { respond, doses = [], plans = [plan], scheduleStatus = 200, mode = 'on', events }) {
  const original = { document: globalThis.document, channel: globalThis.BroadcastChannel };
  const nodes = new Map();
  globalThis.document = { querySelector: (selector) => nodes.get(selector) ?? {} };
  globalThis.BroadcastChannel = undefined;
  t.after(() => { globalThis.document = original.document; globalThis.BroadcastChannel = original.channel; });
  const state = { profile: alice, posts: [], sheet: '', shown: '', doses, plans, scheduleStatus, mode, loads: 0 };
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
      if (path.pathname.endsWith('/plans')) state.loads++;
      return json({ mode: state.mode, items: !own ? [] : path.pathname.endsWith('/plans') ? state.plans : state.doses });
    }
    if (path.pathname.endsWith('/events')) return json(events);
    if (path.pathname.endsWith('/items')) return json({ items: [{ id: id(60), display_name: 'Synthetic', unit: 'pack', balance: '5', version: 1 }] });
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
  return { web, state, store, nodes };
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
    answers: new Map([['evening', 'open'], ['legacy', 'counted'], ['other-dose', 'counted']]), separate: new Set(), debits: [], history: 'all', consent: true, zone: 'Asia/Bishkek', today: TODAY,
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

// Regressions found by the independent review of the server schedule.

const slot = (suffix, time, extra = {}) => ({ id: id(suffix), local_time: time, remind_before_min: null,
  starts_on: '2026-03-01', ends_on: null, earliest_end: null, version: 1, ...extra });

function planForm({ replaces = '', start, times, extra = false, zone, values = {} }) {
  const error = { textContent: '', isConnected: true };
  return {
    error, id: 'server-plan-form', dataset: { replaces },
    elements: { medicine: { value: id(60) }, dose: { value: '2' }, start: { value: start }, end: { value: '' },
      extra: { checked: extra }, ...(zone ? { zone: { value: zone } } : {}), ...values },
    querySelector: (selector) => selector === '.form-error' ? error : null,
    querySelectorAll: () => times.map(([value, lead = '']) => ({ value, closest: () => ({ dataset: { lead } }) }))
  };
}

function slotForm(time, start, extra = false) {
  const error = { textContent: '', isConnected: true };
  return { error, id: 'server-slot-form', dataset: { plan: id(50) },
    elements: { time: { value: time }, start: { value: start }, extra: { checked: extra } },
    querySelector: (selector) => selector === '.form-error' ? error : null };
}

test('a read-only schedule shows plans and history but offers and sends no change', async (t) => {
  const { web, state } = workspace(t, { respond: applied, mode: 'read_only',
    plans: [{ ...plan, editable: false, slots: [slot(101, '08:00')] }], doses: [dose(1, 'unmarked', { editable: false })] });
  await web.refreshCutover();
  assert.match(state.shown, /только для чтения/);
  assert.match(state.shown, /schedule-history/);
  assert.ok(!state.shown.includes('schedule-new'));
  web.action('schedule-plan', { id: id(50) });
  assert.match(state.sheet, /08:00/);
  web.action('schedule-dose', { id: id(1) });
  assert.match(state.sheet, /не отмечено/);
  assert.ok(!/schedule-miss|server-dose-form/.test(state.sheet));
  web.action('schedule-miss', { id: id(1) });
  web.action('schedule-end-confirm', { id: id(50) });
  await settled();
  assert.equal(state.posts.length, 0);
});

test('a refusal in read-only mode keeps the command until its result is known', async (t) => {
  const { web, state, store } = workspace(t, { doses: [dose(1, 'unmarked')], respond(body, resolve, current) {
    current.mode = 'read_only';
    if (resolve) return applied(body);
    return json({ command_id: body.command_id, entity_id: body.entity_id, status: 'conflict', reason: 'schedule_read_only' }, 409);
  } });
  await web.refreshCutover();
  web.action('schedule-miss', { id: id(1) });
  await settled();
  assert.equal(store.values.size, 1);
  assert.match(web.banner(), /server-resolve/);
  web.action('server-resolve', {});
  await settled();
  assert.equal(store.values.size, 0);
});

test('ending a plan or a time respects marks that came with the transfer', async (t) => {
  // A transferred mark of yesterday is not in today's list, but it keeps the plan's history.
  const { web, state } = workspace(t, { respond: applied, doses: [dose(1, 'counted_before')], plans: [{ ...plan,
    starts_on: TODAY, earliest_end: TODAY,
    slots: [slot(101, '01:00', { starts_on: TODAY, earliest_end: TODAY }), slot(102, '02:00', { starts_on: TODAY })] }] });
  await web.refreshCutover();
  web.action('schedule-end', { id: id(50) });
  assert.ok(!state.sheet.includes('будет удалён'), state.sheet);
  assert.match(state.sheet, /История приёмов сохранится/);
  web.action('schedule-end-confirm', { id: id(50) });
  await settled();
  web.action('schedule-slot-end', { id: id(101), plan: id(50) });
  web.action('schedule-slot-end-confirm', { id: id(101), plan: id(50) });
  await settled();
  web.action('schedule-slot-end-confirm', { id: id(102), plan: id(50) });
  await settled();
  assert.deepEqual(state.posts.map(({ command }) => [command.kind, command.last_day]),
    [['plan.end', TODAY], ['slot.end', TODAY], ['slot.end', '2026-03-09']]);
});

test('an undone mark still keeps the day of the plan', async (t) => {
  const { web, state } = workspace(t, { respond: applied, doses: [], plans: [{ ...plan, earliest_end: '2026-03-12' }] });
  await web.refreshCutover();
  web.action('schedule-end-confirm', { id: id(50) });
  await settled();
  assert.equal(state.posts[0].command.last_day, '2026-03-12');
});

test('a time added after today\'s dose starts tomorrow unless an extra dose is confirmed', async (t) => {
  const { web, state } = workspace(t, { respond: applied, doses: [dose(1, 'taken')],
    plans: [{ ...plan, slots: [slot(101, '01:00', { earliest_end: TODAY })] }] });
  await web.refreshCutover();
  web.action('schedule-plan', { id: id(50) });
  assert.match(state.sheet, /name="start" value="2026-03-11"/);
  const hasty = slotForm('21:00', TODAY);
  web.submit(hasty);
  await settled();
  assert.equal(state.posts.length, 0);
  assert.match(hasty.error.textContent, /уже отмечена/);
  web.submit(slotForm('21:00', '2026-03-11'));
  await settled();
  web.submit(slotForm('22:00', TODAY, true));
  await settled();
  assert.deepEqual(state.posts.map(({ command }) => [command.starts_on, command.additional_dose]),
    [['2026-03-11', undefined], [TODAY, true]]);
});

test('removing a taken time warns about its replacement that is still open today', async (t) => {
  const { web, state } = workspace(t, { respond: applied, doses: [dose(1, 'taken'), dose(2, 'unmarked')], plans: [{ ...plan,
    slots: [slot(101, '01:00', { earliest_end: TODAY }), slot(102, '02:00', { starts_on: TODAY })] }] });
  await web.refreshCutover();
  web.action('schedule-slot-end', { id: id(101), plan: id(50) });
  assert.equal(state.posts.length, 0);
  assert.match(state.sheet, /не принимайте лекарство второй раз/);
});

test('today\'s manual decrease has to be explained before the dose is debited again', async (t) => {
  const { web, state } = workspace(t, { respond: applied, doses: [dose(1, 'unmarked', { quantity: '1' })],
    plans: [{ ...plan, debited_today: '1' }] });
  await web.refreshCutover();
  const error = { textContent: '' };
  const form = { id: 'server-dose-form', dataset: { id: id(1) }, querySelector: () => error, elements: {
    batch: { value: id(80), selectedOptions: [{ dataset: {} }] }, expired: { checked: false }, separate: { checked: false } } };
  web.submit(form);
  await settled();
  assert.equal(state.posts.length, 0);
  assert.match(error.textContent, /дважды/);
  form.elements.separate.checked = true;
  web.submit(form);
  await settled();
  assert.equal(state.posts[0].command.kind, 'intake.take');
});

test('changing the dose keeps the visibility, zone and reminder leads of the plan', async (t) => {
  const { web, state } = workspace(t, { respond: applied, plans: [{ ...plan, visibility: 'family', zone: 'Pacific/Apia',
    slots: [slot(101, '08:00', { remind_before_min: 15 })] }] });
  await web.refreshCutover();
  web.action('schedule-dose-change', { id: id(50) });
  assert.ok(!state.sheet.includes('План виден только вам'));
  assert.match(state.sheet, /виден участникам аптечки/);
  assert.match(state.sheet, /value="Pacific\/Apia" selected/);
  assert.match(state.sheet, /data-lead="15"/);
  web.submit(planForm({ replaces: id(50), start: TODAY, times: [['08:00', '15'], ['20:00']], zone: 'Pacific/Apia' }));
  await settled();
  const { zone, visibility, slots } = state.posts[0].command;
  assert.deepEqual([zone, visibility, slots.map((row) => row.remind_before_min)], ['Pacific/Apia', 'family', [15, undefined]]);
});

test('a page left open past midnight reloads instead of marking yesterday', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-03-10T12:00:00Z') });
  const { web, state } = workspace(t, { respond: applied, doses: [dose(1, 'unmarked')] });
  await web.refreshCutover();
  const loads = state.loads;
  t.mock.timers.setTime(new Date('2026-03-11T12:00:00Z').getTime());
  web.action('schedule-miss', { id: id(1) });
  await settled();
  assert.equal(state.posts.length, 0);
  assert.equal(state.loads, loads + 1);
  web.action('schedule-miss', { id: id(1) });
  await settled();
  assert.equal(state.posts.length, 1);
});

test('a long history says that it is cut, and an undone mark outside the plan is explained', async (t) => {
  const { web, state, nodes } = workspace(t, { respond: applied, events: { next_before: 7, items: [
    { previous: 'taken', state: 'pending', recorded_at: '2026-03-10T10:00:00Z' }] },
  doses: [dose(1, 'taken'), dose(2, 'unmarked', { version: 2, in_plan: false, editable: false })] });
  await web.refreshCutover();
  assert.equal(state.shown.match(/class="dose[ "]/g).length, 1, 'a day outside the plan is not due today');
  const node = { isConnected: true, innerHTML: '', textContent: '' };
  nodes.set('#server-dose-events', node);
  web.action('schedule-dose', { id: id(1) });
  await settled();
  assert.match(node.innerHTML, /Показаны последние изменения: 1/);
});

test('a server without schedule routes means a disabled schedule', async () => {
  const api = { schedule: { plans: async () => { throw new ApiError(404, 'Not Found'); } } };
  assert.deepEqual(await loadSchedule(api, alice), { state: 'off' });
});

class Node {
  value = ''; textContent = ''; checked = false; disabled = false; hidden = false; html = ''; isConnected = true;
  get innerHTML() { return this.html; }
  set innerHTML(html) { this.html = html; }
  replaceChildren() { this.html = ''; }
  hasChildNodes() { return Boolean(this.html); }
  add() {}
  remove() {}
}

/** Drives the real transfer screen against a scripted server. */
function mover(t, { server, schedule = 'on', intakes = [], tab = new Map(), account = id(1) }) {
  const original = { document: globalThis.document, option: globalThis.Option, location: globalThis.location };
  t.after(() => { Object.assign(globalThis, { document: original.document, Option: original.option, location: original.location }); });
  const nodes = new Map();
  const node = (name) => { if (!nodes.has(name)) nodes.set(name, new Node()); return nodes.get(name); };
  const answers = new Map();
  const unselected = new Set();
  const separate = new Set();
  const rows = (name) => [...node('legacy-prepared').innerHTML.matchAll(new RegExp(`data-transfer-${name}="([^"]*)"`, 'g'))].map((match) => match[1]);
  globalThis.Option = class {};
  globalThis.document = {
    getElementById: node,
    querySelectorAll: (selector) => {
      if (selector === '[data-transfer-id]:checked') {
        return rows('id').filter((name) => !unselected.has(name)).map((transferId) => ({ dataset: { transferId } }));
      }
      if (selector === '[data-transfer-today]') {
        return rows('today').map((transferToday) => ({ dataset: { transferToday }, value: answers.get(transferToday) ?? 'open' }));
      }
      if (selector === '[data-transfer-separate]:checked') return [...separate].map((transferSeparate) => ({ dataset: { transferSeparate } }));
      return [];
    }
  };
  const raw = JSON.stringify({ version: 3, session: 'u', users: [{ id: 'u', name: 'Synthetic', guest: true,
    places: [{ id: 'p', name: 'Shelf' }], meds: [{ id: 'm1', name: 'Synthetic one', qty: 10, unit: 'таб.', exp: '', placeId: 'p' }],
    reminders: [{ id: 'r1', medId: 'm1', time: '08:00', dose: 1 }, { id: 'r2', medId: 'm1', time: '20:00', dose: 1 }],
    purchases: [], intakes }] });
  const calls = [];
  const view = { account, schedule, moved: 0 };
  const ui = createMigrationPreview({
    store: { getItem: (key) => key === 'timed.mvp.v2' ? raw : null }, openSheet() {}, sheetHead: () => '',
    tabStore: { getItem: (key) => tab.get(key) ?? null, setItem: (key, value) => tab.set(key, value) },
    target: () => ({ account: 'Synthetic', accountId: view.account, householdId: id(2), cabinet: 'Synthetic', cabinetId: id(6),
      cutover: { state: 'active' }, schedule: view.schedule }),
    async scheduleTarget(_destination, _signal, operation, body) {
      calls.push([operation, body]);
      return server(operation, body, calls);
    },
    async scheduleMoved() { view.moved++; }
  });
  const run = async (action) => { ui.action(action); await settled(); };
  return {
    ui, node, answers, unselected, separate, calls, tab, view, run,
    status: () => node('migration-status').textContent, form: () => node('legacy-prepared').innerHTML,
    options: () => node('legacy-import-options').innerHTML,
    async open() {
      node('migration-source').value = 'timed.mvp.v2';
      ui.action('migration-open');
      node('migration-profile').value = '0';
      await run('migration-preview');
      node('legacy-consent').checked = true;
    },
    async prepare() {
      await run('schedule-move-prepare');
      node('transfer-history').value = 'all';
      node('transfer-consent').checked = true;
    },
    changed() { ui.change({ id: '', matches: (selector) => selector.includes('data-transfer-id') }); }
  };
}

const nothingMoved = { transferred: [], debits: [] };
const debit = { id: id(70), med_id: 'm1', quantity: '1', occurred_at: `${TODAY}T05:00:00Z` };
const receiptOf = (body) => ({ status: 'applied', command_id: body.command_id, plans: body.groups.length,
  times: body.groups.reduce((sum, group) => sum + group.reminders.length, 0), imported_marks: 0,
  declared_marks: body.already_counted.length, marks_left: 0 });

test('the transfer asks what happened to today\'s dose and explains every manual decrease', async (t) => {
  const move = mover(t, { server: (operation, body) => operation === 'status' ? { ...nothingMoved, debits: [debit] } : receiptOf(body) });
  await move.open();
  await move.prepare();
  assert.match(move.form(), /остаток уже уменьшен/);
  assert.match(move.form(), /списано вручную/);
  const sent = () => move.calls.filter(([operation]) => operation === 'transfer').map(([, body]) => body);
  move.answers.set('r1', '');
  await move.run('schedule-move-apply');
  assert.equal(sent().length, 0, 'no answer is assumed');
  move.answers.set('r1', 'open');
  await move.run('schedule-move-apply');
  assert.equal(sent().length, 0, 'the decrease is still unexplained');
  assert.match(move.status(), /вручную списано/);
  move.answers.set('r1', 'counted');
  move.answers.set('r2', 'owed');
  await move.run('schedule-move-apply');
  assert.deepEqual([sent()[0].already_counted, sent()[0].debits], [['r1'], [id(70)]]);
  assert.match(move.form(), /ещё не вычтены из остатка/);
  assert.match(move.form(), /20:00/);
});

test('a decrease unrelated to the doses can be confirmed as such', async (t) => {
  const move = mover(t, { server: (operation, body) => operation === 'status' ? { ...nothingMoved, debits: [debit] } : receiptOf(body) });
  await move.open();
  await move.prepare();
  move.separate.add('m1');
  await move.run('schedule-move-apply');
  assert.deepEqual(move.calls.at(-1)[1].already_counted, []);
  assert.deepEqual(move.calls.at(-1)[1].debits, [id(70)]);
});

test('a decrease made while the form was open brings the questions back', async (t) => {
  let late = [];
  const move = mover(t, { server(operation) {
    if (operation === 'status') return { ...nothingMoved, debits: late };
    late = [debit];
    throw new ApiError(409, 'manual_debits_changed');
  } });
  await move.open();
  await move.prepare();
  await move.run('schedule-move-apply');
  assert.deepEqual(move.calls.map(([operation]) => operation), ['status', 'transfer', 'status']);
  assert.match(move.form(), /списано вручную/);
  assert.match(move.status(), /новое ручное списание/);
});

test('a refused transfer never claims that nothing has moved', async (t) => {
  let reason = 'schedule_unavailable';
  const move = mover(t, { server(operation, body) {
    if (operation === 'status') return nothingMoved;
    if (reason) throw new ApiError(409, reason);
    return receiptOf(body);
  } });
  await move.open();
  await move.prepare();
  await move.run('schedule-move-apply');
  assert.ok(!/Ничего не перенесено/.test(move.status()), move.status());
  assert.match(move.status(), /не подтверждён/);
  reason = 'schedule_read_only';
  await move.run('schedule-move-apply');
  assert.match(move.status(), /не подтверждён/);
  reason = '';
  await move.run('schedule-move-apply');
  const ids = move.calls.filter(([operation]) => operation === 'transfer').map(([, body]) => body.command_id);
  assert.equal(new Set(ids).size, 1, 'the same request is repeated');
  assert.match(move.form(), /Расписание перенесено/);
});

test('a changed choice first settles the unanswered transfer', async (t) => {
  let outcome = 'not_applied';
  let lost = true;
  const move = mover(t, { server(operation, body) {
    if (operation === 'status') return nothingMoved;
    if (operation === 'resolve') return { command_id: body.command_id, status: outcome };
    if (lost) throw new ApiError(0, 'unavailable', { uncertain: true });
    return receiptOf(body);
  } });
  await move.open();
  await move.prepare();
  await move.run('schedule-move-apply');
  const first = move.calls.at(-1)[1].command_id;
  move.unselected.add('r2');
  move.changed();
  await move.run('schedule-move-apply');
  assert.deepEqual(move.calls.at(-2), ['resolve', { command_id: first }]);
  const second = move.calls.at(-1)[1];
  assert.notEqual(second.command_id, first);
  // This time the lost answer belongs to a transfer that did apply.
  outcome = 'applied';
  lost = false;
  move.unselected.clear();
  move.changed();
  await move.run('schedule-move-apply');
  assert.deepEqual(move.calls.slice(-2).map(([operation]) => operation), ['resolve', 'status']);
  assert.match(move.status(), /уже выполнен/);
  assert.equal(move.view.moved, 1);
});

test('an unanswered transfer survives a reload, even if the schedule is then closed for writing', async (t) => {
  const tab = new Map();
  const first = mover(t, { tab, server(operation) {
    if (operation === 'status') return nothingMoved;
    throw new ApiError(0, 'unavailable', { uncertain: true });
  } });
  await first.open();
  await first.prepare();
  await first.run('schedule-move-apply');
  const { command_id: command } = first.calls.at(-1)[1];
  assert.ok([...tab.values()].join().includes(command));
  assert.ok(![...tab.values()].join().includes('Synthetic one'), 'no medical data is stored');
  const other = mover(t, { tab, account: id(3), schedule: 'read_only', server: assert.fail });
  await other.open();
  assert.ok(!other.options().includes('schedule-move-resolve'), 'another account is not offered it');
  const reopened = mover(t, { tab, schedule: 'read_only', server: (operation, body) => ({ command_id: body.command_id, status: 'applied' }) });
  await reopened.open();
  assert.match(reopened.options(), /schedule-move-resolve/);
  await reopened.run('schedule-move-resolve');
  assert.deepEqual(reopened.calls, [['resolve', { command_id: command }]]);
  assert.match(reopened.status(), /уже выполнен/);
  assert.ok(!reopened.options().includes('schedule-move-resolve'));
});

test('the transfer form says what cannot be moved later and which marks stay behind', async (t) => {
  const move = mover(t, { server: () => nothingMoved,
    intakes: [{ id: 'i1', date: '2999-01-01', medId: 'm1', remId: 'r1', time: '08:00', qty: 1 }] });
  await move.open();
  await move.prepare();
  assert.match(move.form(), /переносится один раз/);
  assert.match(move.form(), /с будущей датой: 1/);
});
