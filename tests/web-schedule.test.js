import assert from 'node:assert/strict';
import test from 'node:test';
import { ApiError, createServerAdapter } from '../js/inventory-data.js';
import { buildTransfer, countReminders, describeReminders, suggestGroups } from '../js/schedule-transfer.js';
import { createMigrationPreview } from '../js/migration-preview-ui.js';
import { createWebInventory } from '../js/web-inventory-ui.js';
import { enough, loadSchedule, mergeSchedule, orderBatches } from '../js/web-schedule-ui.js';
import { countedAmount, debitProblem, spareAfter } from '../js/manual-debits.js';

const id = (suffix) => `00000000-0000-4000-8000-${String(suffix).padStart(12, '0')}`;
const alice = { id: id(1), personal_household_id: id(2), display_name: 'Synthetic Alice' };
const bob = { id: id(3), personal_household_id: id(4), display_name: 'Synthetic Bob' };
const json = (value, status = 200) => {
  const response = new Response(JSON.stringify(value), { status });
  const read = response.json.bind(response);
  // Reading a body takes turns of its own, so it is waited for like the request itself.
  response.json = () => tracked(read);
  return response;
};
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

// Work outside the event loop's own turn: requests to the scripted server, their bodies and the digest of a copy.
let running = 0;
let started = 0;
async function tracked(work) {
  running++;
  started++;
  try {
    return await work();
  } finally {
    running--;
  }
}
const hash = crypto.subtle.digest.bind(crypto.subtle);
crypto.subtle.digest = (...input) => tracked(() => hash(...input));

/** Waits for the work itself, not for a number of milliseconds that a busy computer may exceed. */
async function settled() {
  const limit = performance.now() + 20000;
  for (let quiet = 0; quiet < 5;) {
    assert.ok(performance.now() < limit, 'a request has never been answered');
    const before = started;
    await new Promise((resolve) => setImmediate(resolve));
    quiet = running || started !== before ? 0 : quiet + 1;
  }
}

function pendingStore() {
  const values = new Map();
  return {
    values, get: async (key) => values.get(key) ?? null,
    async reserve(key, body) { if (values.has(key)) return false; values.set(key, body); return true; },
    async settle(key, command) { if (values.get(key)?.command_id === command) values.delete(key); }
  };
}

function workspace(t, { respond, doses = [], plans = [plan], scheduleStatus = 200, mode = 'on', events, debits = [], batches = [], places = [] }) {
  const original = { document: globalThis.document, channel: globalThis.BroadcastChannel };
  const nodes = new Map();
  const listeners = {};
  globalThis.addEventListener = (name, listener) => { listeners[name] = listener; };
  t.after(() => { delete globalThis.addEventListener; });
  globalThis.document = { querySelector: (selector) => nodes.has(selector) ? nodes.get(selector) : {} };
  globalThis.BroadcastChannel = undefined;
  t.after(() => { globalThis.document = original.document; globalThis.BroadcastChannel = original.channel; });
  const state = { profile: alice, posts: [], sheet: '', shown: '', doses, plans, scheduleStatus, mode, loads: 0,
    debits, asked: [], toasts: [], closed: 0, offline: false, batches, broken: null };
  const store = pendingStore();
  let serial = 900;
  const api = createServerAdapter({ store, uuid: () => id(serial++), fetcher: (url, { method, body }) => tracked(async () => {
    const path = new URL(url, 'https://timed.test');
    if (state.offline) throw new Error('offline');
    if (state.broken && path.pathname.endsWith(state.broken)) return json({ detail: 'down' }, 503);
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
    if (path.pathname.endsWith('/manual-debits')) {
      state.asked.push([path.searchParams.get('slot_id'), path.searchParams.get('local_day')]);
      return state.debits ? json({ items: state.debits }) : json({ detail: 'down' }, 500);
    }
    if (path.pathname.endsWith('/batches')) return json({ items: state.batches });
    if (path.pathname.endsWith('/places')) return json({ items: places });
    if (path.pathname.endsWith('/items')) return json({ items: [{ id: id(60), display_name: 'Synthetic', unit: 'pack', balance: '5', version: 1 }] });
    if (path.pathname.endsWith('/inventory-units')) return json([]);
    if (path.pathname.endsWith('/cabinets')) return json({ items: [{ id: id(6), name: 'Synthetic cabinet' }] });
    return json({ items: [] });
  }) });
  const web = createWebInventory({
    api, store: { getItem: () => 'server', setItem() {} },
    ui: {
      show: () => { state.shown = web.scheduleVisible ? web.renderSchedule() : 'off'; },
      render: () => { state.shown = web.scheduleVisible ? web.renderSchedule() : 'off'; },
      clear: () => { state.shown = state.sheet = ''; }, openSheet: (html) => { state.sheet = html; },
      closeSheet: () => { state.sheet = ''; state.closed++; }, sheetHead: (title) => title, icon: () => '',
      toast: (text) => { state.toasts.push(text); }, hidePrivate() {}, inert() {}
    }
  });
  return { web, state, store, nodes, online: async () => { listeners.online(); await settled(); } };
}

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

test('a partial transfer names every shown mark for the selected medicines only', () => {
  const groups = suggestGroups(describeReminders(localReport(), ['moved'], TODAY));
  const taken = [
    { id: id(90), version: 3, med_id: 'm1' },
    { id: id(91), version: 0, med_id: 'm1' },
    { id: id(92), version: 1, med_id: 'm2' }
  ];
  const input = { plan: { version: 1 }, groups, split: new Set(), separate: new Set(), debits: [], taken,
    answers: new Map([['evening', 'open'], ['legacy', 'open']]), history: 'all', consent: true,
    zone: 'Asia/Bishkek', today: TODAY, commandId: id(71) };
  const first = buildTransfer({ ...input, selected: new Set(['evening']) });
  assert.deepEqual(first.marks, [{ id: id(90), version: 3 }, { id: id(91), version: 0 }]);
  const second = buildTransfer({ ...input, selected: new Set(['legacy']), commandId: id(72) });
  assert.deepEqual(second.marks, [{ id: id(92), version: 1 }]);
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
    querySelectorAll: () => times.map(([value, lead = '', first = '', last = '']) => ({ value, closest: () => ({ dataset: { lead, first, last } }) }))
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
    slots: [slot(101, '01:00', { earliest_end: TODAY }), slot(102, '02:00', { starts_on: TODAY, added_on: TODAY })] }] });
  await web.refreshCutover();
  web.action('schedule-slot-end', { id: id(101), plan: id(50) });
  assert.equal(state.posts.length, 0);
  assert.match(state.sheet, /Вы перенесли время\?/);
  assert.match(state.sheet, /Если это отдельный приём, ничего менять не нужно/);
});

test('removing a taken time never advises against an ordinary dose of the first day', async (t) => {
  // Both times exist since the plan began today; only a time added later today can be a moved one.
  const { web, state } = workspace(t, { respond: applied, doses: [dose(1, 'taken'), dose(2, 'unmarked')], plans: [{ ...plan,
    starts_on: TODAY, slots: [slot(101, '01:00', { starts_on: TODAY, earliest_end: TODAY }), slot(102, '02:00', { starts_on: TODAY })] }] });
  await web.refreshCutover();
  web.action('schedule-slot-end', { id: id(101), plan: id(50) });
  assert.match(state.sheet, /schedule-slot-end-confirm/);
  assert.ok(!/второй раз|уберите/.test(state.sheet), state.sheet);
});

const batch = (suffix, balance, extra = {}) => ({ id: id(suffix), item_id: id(60), place_id: id(7), balance, version: 1, expiry: null, ...extra });
const byHand = (suffix, quantity, extra = {}) => ({ id: id(suffix), batch_id: id(80), display_name: 'Synthetic <i>stock</i>', unit: 'pack', quantity,
  occurred_at: `${TODAY}T05:00:00Z`, countable: true, ...extra });

/** The parts of the dose sheet that the module fills itself, with the answers a person would give. */
function doseSheet(nodes) {
  const answers = new Map();
  const part = (name) => {
    const node = { hidden: true, textContent: '', innerHTML: '' };
    nodes.set(name, node);
    return node;
  };
  const debits = part('#server-dose-debits');
  const batches = part('#server-dose-batches');
  const expired = part('#server-dose-expired');
  const past = part('#server-dose-past');
  const partial = part('#server-dose-partial');
  const text = part('#server-dose-partial-text');
  const error = { textContent: '', isConnected: true };
  const checks = { expired: { checked: false }, past: { checked: false }, partial: { checked: false } };
  const form = {
    id: 'server-dose-form', dataset: { id: id(1) }, isConnected: true, querySelector: () => error,
    querySelectorAll: () => [...debits.innerHTML.matchAll(/data-debit="([^"]+)"/g)].map(([, key]) => ({ dataset: { debit: key }, value: answers.get(key) ?? '' })),
    elements: { ...checks, get batch() {
      const chosen = /<option value="([^"]+)"( data-expired="1")? selected/.exec(batches.innerHTML);
      return chosen ? { value: chosen[1], selectedOptions: [{ dataset: { expired: chosen[2] ? '1' : undefined } }] } : undefined;
    } }
  };
  nodes.set('#server-dose-form', form);
  return { form, error, checks, debits, batches, expired, past, partial, text,
    answer(web, key, value) { answers.set(key, value); web.change({ dataset: { debit: key }, value }); } };
}

async function openedDose(t, options = {}) {
  const context = workspace(t, { respond: applied, doses: [dose(1, 'unmarked', { quantity: '1' })], batches: [batch(80, '5'), batch(81, '9')], ...options });
  const sheet = doseSheet(context.nodes);
  await context.web.refreshCutover();
  context.web.action('schedule-dose', { id: id(1) });
  await settled();
  return { ...context, sheet, send: async () => { context.web.submit(sheet.form); await settled(); } };
}

test('every manual decrease from the server has to be explained before the dose is debited', async (t) => {
  const { state, web, sheet, send } = await openedDose(t, { debits: [byHand(70, '1'), byHand(71, '1', { countable: false, batch_id: id(99) })] });
  assert.deepEqual(state.asked, [[id(101), TODAY]]);
  assert.ok(!sheet.debits.innerHTML.includes('<i>stock'));
  assert.equal(sheet.debits.innerHTML.match(/value="same"/g).length, 1, 'only a countable decrease can be the dose');
  await send();
  sheet.answer(web, id(70), 'same');
  await send();
  assert.equal(state.posts.length, 0);
  assert.match(sheet.error.textContent, /дважды/);
  sheet.answer(web, id(71), 'separate');
  await send();
  const { command } = state.posts[0];
  assert.deepEqual([command.kind, command.batch_id, command.manual_debits, command.confirm_partial], ['intake.take', id(80),
    [{ id: id(70), answer: 'same' }, { id: id(71), answer: 'separate' }], undefined]);
});

test('the balance beside the question includes a decrease made on another device', async (t) => {
  const stock = [batch(80, '5')];
  const context = workspace(t, { respond: applied, doses: [dose(1, 'unmarked', { quantity: '1' })], batches: stock, debits: [byHand(70, '2')] });
  const sheet = doseSheet(context.nodes);
  await context.web.refreshCutover();
  stock[0] = batch(80, '3');
  context.web.action('schedule-dose', { id: id(1) });
  await settled();
  assert.match(sheet.batches.innerHTML, /остаток 3 /);
});

test('a decrease already used in the transfer is not offered silently for another dose', async (t) => {
  const declared = dose(4, 'counted_before', { origin: 'declared' });
  const { sheet } = await openedDose(t, { debits: [byHand(70, '1')], doses: [dose(1, 'unmarked', { quantity: '1' }), declared] });
  assert.match(sheet.debits.innerHTML, /уже учли его\s+при переносе/);
});

test('a decrease that is not exactly the dose is counted only after a separate confirmation', async (t) => {
  const { state, web, sheet, send } = await openedDose(t, { debits: [byHand(70, '3')] });
  assert.equal(sheet.partial.hidden, true);
  sheet.answer(web, id(70), 'same');
  assert.equal(sheet.partial.hidden, false);
  assert.match(sheet.text.textContent, /остальные 2 уп\. оставить ручным списанием/);
  await send();
  assert.equal(state.posts.length, 0);
  sheet.checks.partial.checked = true;
  await send();
  assert.equal(state.posts[0].command.confirm_partial, true);
});

test('without the list of decreases a dose is not marked, and the check can be repeated', async (t) => {
  const { state, web, sheet, send } = await openedDose(t, { debits: null });
  assert.match(sheet.debits.innerHTML, /schedule-debits/);
  await send();
  assert.equal(state.posts.length, 0);
  state.debits = [];
  web.action('schedule-debits', {});
  await settled();
  await send();
  assert.deepEqual(state.posts[0].command.manual_debits, []);
});

test('a decrease made after the sheet was opened brings a new question and keeps the answers', async (t) => {
  let refuse = true;
  const { state, web, sheet, send } = await openedDose(t, { debits: [byHand(70, '1')], respond(body, _resolve, current) {
    if (!refuse) return applied(body);
    refuse = false;
    current.debits = [byHand(70, '1'), byHand(72, '1')];
    return json({ command_id: body.command_id, entity_id: body.entity_id, status: 'conflict', reason: 'manual_debits_changed' }, 409);
  } });
  sheet.answer(web, id(70), 'separate');
  await send();
  assert.equal(state.closed, 0, 'the form stays open');
  assert.match(sheet.error.textContent, /отметка не сохранена/);
  assert.match(sheet.debits.innerHTML, new RegExp(id(72)));
  assert.match(sheet.debits.innerHTML, /value="separate" selected/);
  await send();
  assert.equal(state.posts.length, 1, 'the new decrease is still unexplained');
  sheet.answer(web, id(72), 'separate');
  await send();
  assert.equal(state.posts.length, 2);
  assert.notEqual(state.posts[1].command.command_id, state.posts[0].command.command_id);
});

test('undoing a counted dose asks where the medicine is and assumes nothing', async (t) => {
  const { web, state } = workspace(t, { respond: applied, doses: [dose(1, 'taken', { replaced_debit: '1' })] });
  await web.refreshCutover();
  web.action('schedule-undo', { id: id(1) });
  await settled();
  assert.equal(state.posts.length, 0);
  assert.match(state.sheet, /не возвращает лекарство/);
  web.action('schedule-undo-keep', { id: id(1) });
  await settled();
  web.action('schedule-undo-returned', { id: id(1) });
  await settled();
  assert.deepEqual(state.posts.map(({ command }) => [command.kind, command.medicine_returned]),
    [['intake.undo', undefined], ['intake.undo', true]]);
});

test('counted decreases return to their batch before the balance is judged', () => {
  const rows = [{ id: 'a', itemId: 'i', qty: '0', exp: '' }, { id: 'b', itemId: 'i', qty: '5', exp: '' }];
  const wanted = { item_id: 'i', quantity: '1', local_day: TODAY };
  assert.deepEqual(orderBatches(rows, wanted, [{ batch_id: 'a', quantity: '1' }]).map((row) => row.id), ['a']);
  assert.deepEqual(orderBatches(rows, wanted, [{ batch_id: 'a', quantity: '0.5' }]), []);
  assert.equal(spareAfter('0.1', [{ quantity: '0.2' }]), '0.3');
  assert.equal(countedAmount([{ quantity: '1.0' }], '1', ''), '');
  assert.match(countedAmount([{ quantity: '0.25' }], '1', 'уп.'), /списать ещё 0\.75 уп\./);
  const pair = [{ id: 'x', batch_id: 'a' }, { id: 'y', batch_id: 'b' }];
  assert.match(debitProblem(pair, new Map([['x', 'same'], ['y', 'same']]), 'a'), /одной партии/);
  assert.match(debitProblem(pair, new Map([['x', 'same'], ['y', 'separate']]), 'b'), /Выберите партию/);
  assert.equal(debitProblem(pair, new Map([['x', 'same'], ['y', 'separate']]), 'a'), '');
});

const MIDNIGHT = new Date('2026-03-11T00:05:00+06:00').getTime();
function beforeMidnight(t) {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-03-10T12:00:00Z') });
  return () => t.mock.timers.setTime(MIDNIGHT);
}
const minute = async (web) => { web.freshen(); await settled(); };

test('midnight keeps an open form and asks to confirm the previous day', async (t) => {
  const midnight = beforeMidnight(t);
  const { state, web, sheet, send } = await openedDose(t);
  midnight();
  state.plans = [{ ...plan, today: '2026-03-11' }];
  state.doses = [dose(2, 'unmarked', { local_day: '2026-03-11' })];
  const shown = state.sheet;
  await minute(web);
  assert.equal(state.sheet, shown);
  assert.equal(state.closed, 0);
  assert.equal(state.toasts.filter((text) => /Расписание обновлено/.test(text)).length, 1);
  await send();
  assert.equal(state.posts.length, 0);
  assert.equal(sheet.past.hidden, false);
  assert.match(sheet.error.textContent, /Начался новый день/);
  sheet.checks.past.checked = true;
  await send();
  assert.equal(state.posts[0].command.local_day, TODAY);
});

test('without a connection midnight changes nothing, claims nothing and recovers later', async (t) => {
  const midnight = beforeMidnight(t);
  const { state, web, sheet, send } = await openedDose(t);
  midnight();
  state.offline = true;
  const shown = state.sheet;
  await minute(web);
  assert.equal(state.sheet, shown);
  assert.deepEqual(state.toasts, []);
  assert.match(state.shown, /Нет связи с сервером\. Показаны данные за/);
  assert.match(state.shown, /Synthetic/, 'yesterday stays readable');
  await send();
  assert.match(sheet.error.textContent, /Нет связи/);
  web.action('schedule-miss', { id: id(1) });
  await settled();
  assert.equal(state.posts.length, 0);
  assert.equal(state.closed, 0);
  state.offline = false;
  state.plans = [{ ...plan, today: '2026-03-11' }];
  state.doses = [];
  web.freshen({ now: true });
  await settled();
  assert.equal(state.sheet, shown, 'the restored connection keeps the form too');
  assert.ok(!/Нет связи/.test(state.shown));
  assert.equal(state.toasts.filter((text) => /Расписание обновлено/.test(text)).length, 1);
  sheet.checks.past.checked = true;
  await send();
  assert.equal(state.posts.length, 1);
});

test('a failed update is repeated less and less often', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-03-10T12:00:00Z') });
  const { state, web } = workspace(t, { respond: applied });
  await web.refreshCutover();
  let now = MIDNIGHT;
  let tries = 0;
  state.scheduleStatus = 500;
  const plans = state.profile;
  state.profile = null;
  Object.defineProperty(state, 'profile', { get: () => { tries++; return plans; } });
  const moments = [];
  for (let step = 0; step < 30; step++) {
    t.mock.timers.setTime(now);
    const before = tries;
    await minute(web);
    if (tries > before) moments.push(step);
    now += 60000;
  }
  assert.deepEqual(moments, [0, 1, 3, 8, 18, 28]);
});

test('a plan form opened yesterday keeps its input and asks to check the first day', async (t) => {
  const midnight = beforeMidnight(t);
  const { web, state } = workspace(t, { respond: applied });
  await web.refreshCutover();
  web.action('schedule-plan', { id: id(50) });
  const form = slotForm('21:00', TODAY);
  form.dataset.today = TODAY;
  midnight();
  state.plans = [{ ...plan, today: '2026-03-11' }];
  web.submit(form);
  await settled();
  assert.equal(state.posts.length, 0);
  assert.equal(state.closed, 0);
  assert.match(form.error.textContent, /Проверьте первый день/);
  web.submit(form);
  await settled();
  assert.deepEqual([state.posts[0].command.starts_on, state.posts[0].command.local_time], [TODAY, '21:00']);
});

test('a last day calculated before midnight is shown again before it is sent', async (t) => {
  const midnight = beforeMidnight(t);
  const { web, state } = workspace(t, { respond: applied });
  await web.refreshCutover();
  web.action('schedule-end', { id: id(50) });
  const [, day] = /data-day="([^"]+)"/.exec(state.sheet);
  midnight();
  state.plans = [{ ...plan, today: '2026-03-11' }];
  await minute(web);
  web.action('schedule-end-confirm', { id: id(50), day });
  await settled();
  assert.equal(state.posts.length, 0);
  web.action('schedule-end-confirm', { id: id(50), day: /data-day="([^"]+)"/.exec(state.sheet)[1] });
  await settled();
  assert.equal(state.posts[0].command.last_day, TODAY);
});

test('a dose marked on another device is not changed by an answer about its old state', async (t) => {
  const { state, web } = await openedDose(t);
  state.doses = [dose(1, 'taken', { quantity: '1', version: 7 })];
  await web.refreshSchedule();
  web.action('schedule-miss', { id: id(1) });
  await settled();
  assert.equal(state.posts[0].command.base_version, 0);
});

test('changing the dose keeps the first and last day of every time and leaves finished ones out', async (t) => {
  const { web, state } = workspace(t, { respond: applied, plans: [{ ...plan, slots: [
    slot(101, '08:00', { ends_on: '2026-03-20' }), slot(102, '12:00', { ends_on: '2026-03-05' }),
    slot(103, '20:00', { starts_on: '2026-03-11', added_on: '2026-03-11' })] }] });
  await web.refreshCutover();
  web.action('schedule-dose-change', { id: id(50) });
  assert.ok(!state.sheet.includes('value="12:00"'));
  const rows = [...state.sheet.matchAll(/data-first="([^"]*)" data-last="([^"]*)"/g)].map(([, first, last]) => [first, last]);
  assert.deepEqual(rows, [['', '2026-03-20'], ['2026-03-11', '']]);
  web.submit(planForm({ replaces: id(50), start: TODAY, times: [['08:00', '', '', '2026-03-20'], ['20:00', '', '2026-03-11', '']] }));
  await settled();
  assert.deepEqual(state.posts[0].command.slots.map((row) => [row.local_time, row.starts_on, row.ends_on]),
    [['08:00', undefined, '2026-03-20'], ['20:00', '2026-03-11', undefined]]);
});

test('a finished time that comes back today after the dose needs a confirmation', async (t) => {
  const { web, state } = workspace(t, { respond: applied, doses: [dose(1, 'taken')], plans: [{ ...plan, slots: [
    slot(101, '08:00'), slot(102, '12:00', { ends_on: '2026-03-09' })] }] });
  await web.refreshCutover();
  const form = planForm({ replaces: id(50), start: TODAY, times: [['08:00'], ['12:00']] });
  web.submit(form);
  await settled();
  assert.equal(state.posts.length, 0);
  assert.match(form.error.textContent, /уже отмечена/);
});

test('a failed update keeps the last answer of the server, marked as old', () => {
  const known = { state: 'on', plans: [plan], stale: false };
  assert.deepEqual(mergeSchedule(known, { state: 'error' }), { ...known, stale: true });
  assert.deepEqual(mergeSchedule(known, { state: 'off' }), { state: 'off' });
  assert.deepEqual(mergeSchedule({ state: 'off' }, { state: 'error' }), { state: 'error' });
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

test('the transfer names the marks it was based on, and a changed one brings the questions back', async (t) => {
  let marks = [{ id: id(90), version: 1, med_id: 'm1', local_day: TODAY, time: '19:59', quantity: '1' }];
  const move = mover(t, { server(operation, body, calls) {
    if (operation === 'status') return { ...nothingMoved, taken_today: marks };
    if (calls.length > 2) return receiptOf(body);
    marks = [{ ...marks[0], version: 3 }, { ...marks[0], id: id(91), time: '07:55' }];
    throw new ApiError(409, 'marks_changed');
  } });
  await move.open();
  await move.prepare();
  await move.run('schedule-move-apply');
  assert.deepEqual(move.calls.map(([operation]) => operation), ['status', 'transfer', 'status']);
  assert.deepEqual(move.calls[1][1].marks, [{ id: id(90), version: 1 }]);
  assert.match(move.form(), /19:59.*07:55/);
  assert.match(move.status(), /изменилась отметка о сегодняшнем приёме/);
  move.node('transfer-history').value = 'all';
  move.node('transfer-consent').checked = true;
  await move.run('schedule-move-apply');
  assert.deepEqual(move.calls.at(-1)[1].marks, [{ id: id(90), version: 3 }, { id: id(91), version: 1 }]);
  assert.notEqual(move.calls.at(-1)[1].command_id, move.calls[1][1].command_id);
});

test('a dose already marked in a server plan is named in the transfer form', async (t) => {
  const move = mover(t, { server: () => ({ ...nothingMoved, taken_today: [{ med_id: 'm1', time: '08:10', quantity: '1' }] }) });
  await move.open();
  await move.prepare();
  assert.match(move.form(), /уже принято: 08:10/);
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

// A page that stays open while the data behind it changes.

const refusedWith = (reason) => (body) => json({ command_id: body.command_id, entity_id: body.entity_id, status: 'conflict', reason }, 409);

for (const [name, lose, restore] of [
  ['one failed request', (state) => { state.broken = '/batches'; }, (state) => { state.broken = null; }],
  ['a lost connection', (state) => { state.offline = true; }, (state) => { state.offline = false; }]
]) test(`a refusal followed by ${name} keeps the form, its answers and the cabinet`, async (t) => {
  let answer = 'refuse';
  const { state, web, sheet, store, send } = await openedDose(t, { debits: [byHand(70, '1')], respond(body, _resolve, current) {
    if (answer !== 'refuse') return applied(body);
    current.debits = [byHand(70, '1'), byHand(72, '1')];
    lose(current);
    return refusedWith('manual_debits_changed')(body);
  } });
  sheet.answer(web, id(70), 'separate');
  const shown = state.sheet;
  await send();
  assert.deepEqual([web.mode, state.sheet, state.closed], ['server', shown, 0], 'nothing on the screen disappears');
  assert.match(sheet.error.textContent, /отметка не сохранена/, 'the refusal stays readable');
  assert.match(sheet.debits.innerHTML, /value="separate" selected/);
  assert.match(state.shown, /Нет связи с сервером/, 'the data behind the form is marked as old');
  assert.equal(store.values.size, 0, 'the refused command is settled');
  // Without the connection nothing is sent and nothing is lost.
  await send();
  assert.equal(state.posts.length, 1);
  assert.equal(state.sheet, shown);
  restore(state);
  answer = 'apply';
  web.action('schedule-debits', {});
  await settled();
  sheet.answer(web, id(72), 'separate');
  await send();
  assert.deepEqual(state.posts[1].command.manual_debits, [{ id: id(70), answer: 'separate' }, { id: id(72), answer: 'separate' }]);
});

test('an expired session after a refusal still closes everything', async (t) => {
  const { state, web, send } = await openedDose(t, { respond(body, _resolve, current) {
    current.profile = null;
    return refusedWith('manual_debits_changed')(body);
  } });
  await send();
  assert.deepEqual([web.mode, state.sheet, state.shown], ['entry', '', '']);
});

const shelves = [{ id: id(7), name: 'Synthetic shelf', version: 1 }, { id: id(8), name: 'Synthetic drawer', version: 1 }];

function batchForm({ place, precision = 'unknown', expiry = '' }) {
  const error = { textContent: '', isConnected: true };
  return { error, id: 'server-batch-form', dataset: { batch: id(80) }, querySelector: () => error,
    elements: { precision: { value: precision }, expiry: { value: expiry }, place: { value: place } } };
}

test('a decrease from an open card carries the version that the card shows', async (t) => {
  const { web, state } = workspace(t, { respond: refusedWith('stale_version'), batches: [batch(80, '20')], places: shelves });
  await web.refreshCutover();
  web.openBatch(web.user.meds[0]);
  assert.match(state.sheet, /<b>20<\/b>/);
  // Another device marks a dose, and the page updates itself behind the card.
  state.batches = [batch(80, '19', { version: 2 })];
  await web.refreshSchedule();
  assert.equal(web.user.meds[0].version, 2);
  web.stock(id(80), 'stock.debit', 1);
  await settled();
  assert.equal(state.posts[0].command.base_version, 1, 'the server has to notice the change');
  assert.match(web.banner(), /Данные уже изменились/);
  // The card opened again shows the new balance and may change it.
  web.openBatch(web.user.meds[0]);
  web.submit({ id: 'server-stock-form', dataset: { batch: id(80) }, querySelector: () => ({}),
    elements: { operation: { value: 'stock.debit' }, quantity: { value: '2' } } });
  await settled();
  assert.deepEqual([state.posts[1].command.base_version, state.posts[1].command.quantity], [2, '2']);
});

test('changing only the expiry never takes back a place changed on another device', async (t) => {
  const { web, state } = workspace(t, { respond: refusedWith('stale_version'), batches: [batch(80, '20')], places: shelves });
  await web.refreshCutover();
  web.openBatchForm(web.user.meds[0]);
  state.batches = [batch(80, '20', { version: 2, place_id: id(8) })];
  await web.refreshSchedule();
  web.submit(batchForm({ place: id(7), precision: 'month', expiry: '2034-01' }));
  await settled();
  const { base_version: version, place_id: place, expiry } = state.posts[0].command;
  assert.deepEqual([version, place, expiry], [1, undefined, { precision: 'month', value: '2034-01' }]);
});

test('a form that changes nothing sends nothing, whatever happened behind it', async (t) => {
  const { web, state } = workspace(t, { respond: applied, batches: [batch(80, '20')], places: shelves });
  await web.refreshCutover();
  web.openBatchForm(web.user.meds[0]);
  state.batches = [batch(80, '20', { version: 2, place_id: id(8) })];
  await web.refreshSchedule();
  web.submit(batchForm({ place: id(7) }));
  await settled();
  assert.deepEqual([state.posts.length, state.closed], [0, 1]);
});

test('a dose changed in an open form carries the version of the plan that the form shows', async (t) => {
  const { web, state } = workspace(t, { respond: refusedWith('stale_version'), plans: [{ ...plan, slots: [slot(101, '08:00')] }] });
  await web.refreshCutover();
  web.action('schedule-dose-change', { id: id(50) });
  const [, version] = /data-version="(\d+)"/.exec(state.sheet) ?? [];
  state.plans = [{ ...plan, version: 5, slots: [slot(101, '08:00'), slot(102, '14:00')] }];
  await web.refreshSchedule();
  const form = planForm({ replaces: id(50), start: TODAY, times: [['08:00']] });
  form.dataset.version = version;
  web.submit(form);
  await settled();
  assert.deepEqual(state.posts[0].command.replaces, { plan_id: id(50), base_version: 4 });
});

test('a question about a plan that has changed meanwhile is asked again instead of being answered', async (t) => {
  const old = { ...plan, slots: [slot(101, '08:00'), slot(102, '20:00')] };
  const { web, state } = workspace(t, { respond: applied, plans: [old] });
  const seen = () => /data-seen="([^"]+)"/.exec(state.sheet)?.[1];
  await web.refreshCutover();
  for (const [ask, confirm, fields] of [['schedule-end', 'schedule-end-confirm', { id: id(50) }],
    ['schedule-slot-end', 'schedule-slot-end-confirm', { id: id(101), plan: id(50) }]]) {
    state.plans = [old];
    await web.refreshSchedule();
    web.action(ask, fields);
    const before = seen();
    // A dose marked on another device moves the last day from yesterday to today.
    state.plans = [{ ...old, earliest_end: TODAY, slots: [slot(101, '08:00', { earliest_end: TODAY }), slot(102, '20:00')] }];
    await web.refreshSchedule();
    const sent = state.posts.length;
    web.action(confirm, { ...fields, seen: before });
    await settled();
    assert.equal(state.posts.length, sent, `${confirm} is not sent with a last day nobody has seen`);
    assert.notEqual(seen(), before);
    web.action(confirm, { ...fields, seen: seen() });
    await settled();
    assert.equal(state.posts.at(-1).command.last_day, TODAY);
  }
});

const NO_DOSE_FORM = (state) => {
  assert.ok(!/server-plan-form|08:00/.test(state.sheet), state.sheet);
  assert.equal(state.posts.length, 0);
};

test('the dose of a course that ends today is never turned into a plan without an end', async (t) => {
  const ending = { ...plan, ends_on: TODAY, earliest_end: TODAY, slots: [
    slot(101, '10:00', { ends_on: TODAY, earliest_end: TODAY }), slot(102, '22:00', { ends_on: TODAY })] };
  const { web, state } = workspace(t, { respond: applied, plans: [ending],
    doses: [dose(1, 'taken', { local_time: '10:00' }), dose(2, 'unmarked', { local_time: '22:00' })] });
  await web.refreshCutover();
  web.action('schedule-dose-change', { id: id(50) });
  NO_DOSE_FORM(state);
  assert.match(state.sheet, /заканчивается/);
  // Before the first mark of the day the dose can still change, within the same last day.
  state.plans = [{ ...ending, earliest_end: null, slots: ending.slots.map((row) => ({ ...row, earliest_end: null })) }];
  state.doses = [dose(1, 'unmarked'), dose(2, 'unmarked')];
  await web.refreshSchedule();
  web.action('schedule-dose-change', { id: id(50) });
  assert.match(state.sheet, new RegExp(`name="start" value="${TODAY}"`));
  assert.match(state.sheet, new RegExp(`name="end" value="${TODAY}"`));
  assert.deepEqual([...state.sheet.matchAll(/name="time" value="([^"]+)"/g)].map(([, time]) => time), ['10:00', '22:00']);
});

test('a plan without times left offers no invented time for the new dose', async (t) => {
  const { web, state } = workspace(t, { respond: applied, doses: [dose(1, 'taken')], plans: [{ ...plan, earliest_end: TODAY,
    slots: [slot(101, '10:00', { ends_on: TODAY, earliest_end: TODAY })] }] });
  await web.refreshCutover();
  web.action('schedule-dose-change', { id: id(50) });
  NO_DOSE_FORM(state);
  web.action('schedule-dose-change', { id: id(51) });  // Ended meanwhile: neither a silent refusal nor an empty new plan.
  NO_DOSE_FORM(state);
});

test('a new dose entered before midnight shows its new first day before it is sent', async (t) => {
  const midnight = beforeMidnight(t);
  const { web, state, nodes } = workspace(t, { respond: applied, plans: [{ ...plan, slots: [slot(101, '08:00')] }] });
  await web.refreshCutover();
  const form = planForm({ replaces: id(50), start: TODAY, times: [['08:00']] });
  form.dataset.today = TODAY;
  const from = { textContent: '' };
  nodes.set('#server-plan-from', from);
  midnight();
  state.plans = [{ ...plan, today: '2026-03-11', slots: [slot(101, '08:00')] }];
  web.submit(form);
  await settled();
  assert.equal(state.posts.length, 0);
  // The day cannot be edited in this form, so the form moves it and says so.
  assert.equal(form.elements.start.value, '2026-03-11');
  assert.match(form.error.textContent, /будет действовать с 11/);
  assert.match(from.textContent, /11/);
  web.submit(form);
  await settled();
  assert.equal(state.posts[0].command.starts_on, '2026-03-11');
});

test('a new dose that begins later anyway is not asked about at midnight', async (t) => {
  const midnight = beforeMidnight(t);
  const marked = { ...plan, earliest_end: TODAY, slots: [slot(101, '08:00', { earliest_end: TODAY })] };
  const { web, state } = workspace(t, { respond: applied, plans: [marked], doses: [dose(1, 'taken')] });
  await web.refreshCutover();
  const form = planForm({ replaces: id(50), start: '2026-03-11', times: [['08:00']] });
  form.dataset.today = TODAY;
  midnight();
  state.plans = [{ ...marked, today: '2026-03-11' }];
  state.doses = [];
  web.submit(form);
  await settled();
  assert.equal(state.posts[0].command.starts_on, '2026-03-11');
});

test('forms and questions about a plan that has ended say so instead of doing nothing', async (t) => {
  const { web, state } = workspace(t, { respond: applied, plans: [{ ...plan, slots: [slot(101, '08:00'), slot(102, '20:00')] }] });
  await web.refreshCutover();
  state.plans = [];
  await web.refreshSchedule();
  const dosage = planForm({ replaces: id(50), start: TODAY, times: [['08:00']] });
  const time = slotForm('21:00', TODAY);
  for (const form of [dosage, time]) {
    web.submit(form);
    assert.match(form.error.textContent, /уже завершён или удалён/);
  }
  for (const action of ['schedule-plan', 'schedule-dose-change', 'schedule-end', 'schedule-end-confirm', 'schedule-share', 'schedule-share-confirm', 'schedule-hide']) {
    state.toasts.length = 0;
    web.action(action, { id: id(50) });
    assert.match(state.toasts.join(), /уже завершён или удалён/, action);
  }
  for (const action of ['schedule-slot-end', 'schedule-slot-end-confirm']) {
    state.toasts.length = 0;
    web.action(action, { id: id(101), plan: id(50) });
    assert.match(state.toasts.join(), /уже завершён или удалён/, action);
  }
  await settled();
  assert.deepEqual([state.posts.length, state.sheet], [0, '']);
});

test('the same time may pause and come back, and only a real repetition is refused', async (t) => {
  const { web, state } = workspace(t, { respond: applied, plans: [{ ...plan, slots: [
    slot(101, '12:00', { ends_on: '2026-03-12' }), slot(102, '12:00', { starts_on: '2026-03-15', added_on: '2026-03-15' })] }] });
  await web.refreshCutover();
  web.action('schedule-dose-change', { id: id(50) });
  const times = [...state.sheet.matchAll(/data-first="([^"]*)" data-last="([^"]*)"/g)].map(([, first, last]) => ['12:00', '', first, last]);
  assert.deepEqual(times, [['12:00', '', '', '2026-03-12'], ['12:00', '', '2026-03-15', '']]);
  web.submit(planForm({ replaces: id(50), start: TODAY, times }));
  await settled();
  assert.deepEqual(state.posts[0].command.slots.map((row) => [row.local_time, row.starts_on, row.ends_on]),
    [['12:00', undefined, '2026-03-12'], ['12:00', '2026-03-15', undefined]]);
  for (const repeated of [[['12:00'], ['12:00']], [['12:00', '', '', '2026-03-15'], ['12:00', '', '2026-03-15', '']]]) {
    const form = planForm({ replaces: id(50), start: TODAY, times: repeated });
    web.submit(form);
    await settled();
    assert.match(form.error.textContent, /12:00 повторяется в одни и те же дни/);
  }
  assert.equal(state.posts.length, 1);
});

// What the review found without a test.

test('the page updates as soon as the connection returns, without waiting for the next attempt', async (t) => {
  const midnight = beforeMidnight(t);
  const { web, state, online } = workspace(t, { respond: applied, doses: [dose(1, 'unmarked')] });
  await web.refreshCutover();
  midnight();
  state.offline = true;
  await minute(web);
  assert.match(state.shown, /Нет связи/);
  state.offline = false;
  state.plans = [{ ...plan, today: '2026-03-11' }];
  await minute(web);
  assert.match(state.shown, /Нет связи/, 'the next attempt is not due yet');
  await online();
  assert.ok(!/Нет связи/.test(state.shown));
});

test('nothing is updated in the background while a command waits for its answer', async (t) => {
  const midnight = beforeMidnight(t);
  let answer;
  const { web, state } = workspace(t, { doses: [dose(1, 'unmarked')],
    respond: (body) => new Promise((resolve) => { answer = () => resolve(applied(body)); }) });
  await web.refreshCutover();
  web.action('schedule-miss', { id: id(1) });
  const until = async (ready) => { while (!ready()) await new Promise((resolve) => setImmediate(resolve)); };
  await until(() => answer);
  t.after(() => answer());
  const loads = state.loads;
  midnight();
  web.freshen({ now: true });
  for (let turn = 0; turn < 20; turn++) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(state.loads, loads);
  answer();
  await settled();
  assert.ok(state.loads > loads, 'the answer itself brings the update');
});

test('an action chosen on an old page is not sent when the update fails', async (t) => {
  const midnight = beforeMidnight(t);
  const { web, state } = workspace(t, { respond: applied, doses: [dose(1, 'unmarked')] });
  await web.refreshCutover();
  midnight();
  // Reading fails while writing would still work.
  state.scheduleStatus = 503;
  for (const [action, data] of [['schedule-miss', { id: id(1) }], ['schedule-hide', { id: id(50) }], ['schedule-end-confirm', { id: id(50) }]]) {
    web.action(action, data);
    await settled();
  }
  assert.equal(state.posts.length, 0);
  assert.match(state.toasts.join(), /Изменения не отправлены/);
});

test('a device clock ahead of the server is checked again later and never announces a new day', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: MIDNIGHT });
  const { web, state } = workspace(t, { respond: applied, doses: [dose(1, 'unmarked')] });
  await web.refreshCutover();
  const loads = state.loads;
  await minute(web);
  assert.equal(state.loads, loads + 1);
  await minute(web);
  assert.equal(state.loads, loads + 1, 'not every minute');
  assert.deepEqual(state.toasts, []);
  t.mock.timers.setTime(MIDNIGHT + 10 * 60000);
  state.plans = [{ ...plan, today: '2026-03-11' }];
  state.doses = [];
  await minute(web);
  assert.equal(state.toasts.filter((text) => /Начался новый день/.test(text)).length, 1);
});

test('an open batch reminds of a dose taken today', async (t) => {
  const { web, state } = workspace(t, { respond: applied, batches: [batch(80, '5')], places: shelves,
    doses: [dose(1, 'taken'), dose(2, 'taken', { own: false }), dose(3, 'unmarked')] });
  await web.refreshCutover();
  web.openBatch(web.user.meds[0]);
  assert.match(state.sheet, /Сегодня уже списан ваш приём: 01:00 — 1\.5 уп\.\./);
});

test('a confirmation of one split does not cover another amount', async (t) => {
  const { web, sheet } = await openedDose(t, { debits: [byHand(70, '3'), byHand(71, '1')] });
  sheet.answer(web, id(70), 'same');
  sheet.checks.partial.checked = true;
  sheet.answer(web, id(71), 'same');
  assert.match(sheet.text.textContent, /остальные 3 уп\./);
  assert.equal(sheet.checks.partial.checked, false);
});

test('a dose known only to the server brings the confirmation of an extra dose into the open form', async (t) => {
  let known = true;
  const { web, state } = workspace(t, { plans: [{ ...plan, slots: [slot(101, '08:00')] }],
    respond: (body) => known ? refusedWith('dose_marked_today')(body) : applied(body) });
  await web.refreshCutover();
  const form = slotForm('21:00', TODAY);
  web.submit(form);
  await settled();
  assert.equal(state.closed, 0);
  assert.match(form.error.textContent, /уже отмечена/);
  known = false;
  web.submit(form);
  await settled();
  assert.equal(state.posts.length, 1, 'the confirmation is required first');
  form.elements.extra.checked = true;
  web.submit(form);
  await settled();
  assert.equal(state.posts[1].command.additional_dose, true);
});

test('a time that began tomorrow and now begins today needs a confirmation after the dose', async (t) => {
  const { web, state } = workspace(t, { respond: applied, doses: [dose(1, 'taken')], plans: [{ ...plan, slots: [
    slot(101, '08:00'), slot(102, '12:00', { starts_on: '2026-03-11', added_on: '2026-03-11' })] }] });
  await web.refreshCutover();
  const hasty = planForm({ replaces: id(50), start: TODAY, times: [['08:00'], ['12:00']] });
  web.submit(hasty);
  await settled();
  assert.equal(state.posts.length, 0);
  assert.match(hasty.error.textContent, /уже отмечена/);
  web.submit(planForm({ replaces: id(50), start: TODAY, times: [['08:00'], ['12:00', '', '2026-03-11']] }));
  await settled();
  assert.equal(state.posts[0].command.additional_dose, undefined);
});

test('the texts name the way out', async (t) => {
  // The last unit is already decreased by hand: the answer helps, a purchase does not.
  const { web, sheet } = await openedDose(t, { batches: [batch(80, '0')], debits: [byHand(70, '1')] });
  assert.match(sheet.batches.innerHTML, /ответьте на вопрос выше/);
  sheet.answer(web, id(70), 'separate');
  assert.match(sheet.batches.innerHTML, /целую дозу\. Пополните запас/);
  sheet.answer(web, id(70), 'same');
  assert.match(sheet.batches.innerHTML, /name="batch"/);
  const pair = [{ id: 'x', batch_id: 'a' }, { id: 'y', batch_id: 'b' }];
  assert.match(debitProblem(pair, new Map([['x', 'same'], ['y', 'same']]), 'a'), /не отмечайте приём: запас уже уменьшен/);
});

test('a form closed with a hidden tab is explained once the page is back', async (t) => {
  const { web, state, nodes } = workspace(t, { respond: applied });
  await web.refreshCutover();
  for (const [form, expected] of [[{}, 1], [null, 0]]) {
    nodes.set('#sheet-root form', form);
    state.toasts.length = 0;
    web.visibility(true);
    assert.equal(state.sheet, '');
    web.visibility(false);
    await settled();
    assert.equal(state.toasts.filter((text) => /Форма закрыта, пока вкладка была скрыта/.test(text)).length, expected);
  }
});
