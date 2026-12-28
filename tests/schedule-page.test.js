import assert from 'node:assert/strict';
import test from 'node:test';
import { createServerAdapter } from '../js/inventory-data.js';
import { createWebInventory } from '../js/web-inventory-ui.js';
import { escapeHtml } from '../js/utils.js';
import { createDocument } from './mini-dom.js';

// What the user decides must match what is on the screen. Only visible elements are pressed here.

process.env.TZ = 'Asia/Bishkek';

const id = (suffix) => `00000000-0000-4000-8000-${String(suffix).padStart(12, '0')}`;
const json = (value, status = 200) => {
  const response = new Response(JSON.stringify(value), { status });
  const read = response.json.bind(response);
  response.json = () => tracked(read);
  return response;
};
const TODAY = '2026-03-10';
const NEXT = '2026-03-11';
const NOON = '2026-03-10T06:00:00Z';
const MIDNIGHT = '2026-03-10T18:05:00Z';  // 00:05 of the next day in Bishkek, 19:05 of the same day in Berlin.

const slot = (suffix, time, extra = {}) => ({ id: id(suffix), local_time: time, remind_before_min: null, starts_on: '2026-03-01',
  ends_on: null, added_on: null, earliest_end: null, version: 1, ...extra });
const plan = (extra = {}) => ({ id: id(50), item_id: id(60), display_name: 'Synthetic stock', unit: 'pack', dose: '1',
  starts_on: '2026-03-01', ends_on: null, earliest_end: null, zone: 'Asia/Bishkek', today: TODAY, visibility: 'private', own: true,
  editable: true, version: 4, debited_today: '0', slots: [slot(101, '08:00'), slot(102, '20:00')], ...extra });
const berlin = (extra = {}) => plan({ id: id(51), item_id: id(61), display_name: 'Other stock', zone: 'Europe/Berlin',
  slots: [slot(111, '09:00')], ...extra });
const dose = (suffix, extra = {}) => ({ id: id(suffix), slot_id: id(suffix + 100), plan_id: id(50), item_id: id(60),
  display_name: 'Synthetic stock', unit: 'pack', quantity: '1', local_day: TODAY, local_time: '08:00', due_at: `${TODAY}T02:00:00Z`,
  state: 'unmarked', origin: null, marked_at: null, batch_id: null, replaced_debit: null, version: 0, in_plan: true, own: true,
  editable: true, ...extra });
const batch = (suffix, balance, extra = {}) => ({ id: id(suffix), item_id: id(60), place_id: id(7), balance, version: 1, expiry: null, ...extra });
const expiredOn = (value) => ({ expires_on: value, expiry_precision: 'day' });
const debit = (suffix, extra = {}) => ({ id: id(suffix), batch_id: id(80), display_name: 'Synthetic stock', unit: 'pack', quantity: '1',
  occurred_at: `${TODAY}T05:00:00Z`, countable: true, ...extra });

const applied = (body) => json({ command_id: body.command_id, entity_id: body.entity_id, status: 'applied' });
const refused = (body, reason) => json({ command_id: body.command_id, entity_id: body.entity_id, status: 'conflict', reason }, 409);

/** The work counted here is every request to the scripted server, every reading of its body and every digest. */
let running = 0;
let started = 0;
async function tracked(work) {
  running++;
  started++;
  try { return await work(); } finally { running--; }
}
const hash = crypto.subtle.digest.bind(crypto.subtle);
crypto.subtle.digest = (...input) => tracked(() => hash(...input));

async function settled() {
  const limit = performance.now() + 20000;
  for (let quiet = 0; quiet < 5;) {
    assert.ok(performance.now() < limit, 'a request has never been answered');
    const before = started;
    await new Promise((resolve) => setImmediate(resolve));
    quiet = running || started !== before ? 0 : quiet + 1;
  }
}

async function page(t, options = {}) {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(NOON) });
  const original = { document: globalThis.document, channel: globalThis.BroadcastChannel, listen: globalThis.addEventListener };
  t.after(() => { Object.assign(globalThis, { document: original.document, BroadcastChannel: original.channel, addEventListener: original.listen }); });
  const body = createDocument('<main id="view"></main><div id="auth"></div><div id="sheet"></div>');
  const sheet = body.querySelector('#sheet');
  globalThis.document = body;
  globalThis.BroadcastChannel = undefined;
  globalThis.addEventListener = undefined;
  const state = { plans: [plan()], doses: [dose(1)], batches: [batch(80, '5'), batch(81, '9')], debits: [], history: null, posts: [],
    toasts: [], offline: false, respond: applied, wait: null, ...options };
  const pending = new Map();
  const store = { get: async (key) => pending.get(key) ?? null,
    async reserve(key, value) { if (pending.has(key)) return false; pending.set(key, value); return true; },
    async settle(key, command) { if (pending.get(key)?.command_id === command) pending.delete(key); } };
  let serial = 900;
  const api = createServerAdapter({ store, uuid: () => id(serial++), fetcher: (url, { method, body: content }) => tracked(async () => {
    const { pathname, searchParams } = new URL(url, 'https://timed.test');
    if (state.offline) throw new Error('offline');
    const end = (name) => pathname.endsWith(name);
    if (method === 'POST') {
      const command = JSON.parse(content);
      state.posts.push(command);
      return state.respond(command, state);
    }
    if (url === '/v1/me') return json({ id: id(1), personal_household_id: id(2), display_name: 'Synthetic Alice' });
    if (end('/plans')) return json({ mode: 'on', items: state.plans });
    if (end('/intakes')) return json({ items: searchParams.get('from') === searchParams.get('to') || !state.history ? state.doses : state.history });
    if (end('/manual-debits')) {
      const items = state.debits;
      await state.wait?.();
      return items ? json({ items }) : json({ detail: 'down' }, 503);
    }
    if (end('/events')) return json({ items: [], next_before: null });
    if (end('/batches')) return json({ items: state.batches });
    if (end('/places')) return json({ items: [{ id: id(7), name: 'Synthetic shelf', version: 1 }] });
    if (end('/items')) return json({ items: [60, 61].map((suffix) => ({ id: id(suffix), display_name: `Synthetic ${suffix}`, unit: 'pack', balance: '14', version: 1 })) });
    if (end('/inventory-units')) return json([]);
    if (end('/cabinets')) return json({ items: [{ id: id(6), name: 'Synthetic cabinet' }] });
    return json({ items: [] });
  }) });
  const render = () => { body.querySelector('#view').innerHTML = web.renderSchedule(); };
  const web = createWebInventory({ api, store: { getItem: () => 'server', setItem() {} }, ui: {
    show: render, render, clear() { sheet.innerHTML = ''; }, openSheet(html) { sheet.innerHTML = html; }, closeSheet() { sheet.innerHTML = ''; },
    sheetHead: (title, sub = '') => `<h2>${escapeHtml(title)}</h2><p>${sub}</p>`, icon: () => '', toast: (text) => { state.toasts.push(text); },
    hidePrivate() {}, inert() {}
  } });
  const find = (selector, text = '') => body.querySelectorAll(selector).filter((node) => node.isVisible && !node.disabled && node.textContent.includes(text))[0];
  const need = (selector, text) => {
    const node = find(selector, text);
    assert.ok(node, `${selector} ${text ?? ''} is not on the screen: ${sheet.visibleText}`);
    return node;
  };
  const screen = {
    state, web, find, sheet, text: () => sheet.visibleText, error: () => sheet.querySelector('.form-error')?.textContent ?? '',
    async press(text, selector = 'button') {
      const button = need(selector, text);
      if (button.attributes.get('type') === 'submit') web.submit(button.closest('form'));
      else web.action(button.dataset.action, { ...button.dataset }, button);
      await settled();
    },
    async choose(selector, value) {
      const node = need(selector);
      assert.ok(node.options.some((option) => option.value === value), `no option ${value}: ${node.textContent}`);
      node.value = value;
      web.change(node);
      await settled();
    },
    async check(name, on = true) { const node = need(`input[name="${name}"]`); node.checked = on; web.change(node); await settled(); },
    async fill(name, value) { const node = need(`input[name="${name}"]`); node.value = value; web.change(node); await settled(); },
    checked: (name) => sheet.querySelector(`input[name="${name}"]`).checked,
    async refresh(change = {}) { Object.assign(state, change); await web.refreshSchedule(); await settled(); },
    async midnight(change) { t.mock.timers.setTime(new Date(MIDNIGHT).getTime()); Object.assign(state, change); web.freshen(); await settled(); },
    open: (suffix) => screen.press('', `[data-action="schedule-dose"][data-id="${id(suffix)}"]`),
    async openPlan(name = 'Synthetic stock') { await screen.press('Планы приёма'); await screen.press(name, '#sheet button'); }
  };
  await web.refreshCutover();
  await settled();
  return screen;
}
const MARK = 'Отметить как принятое';

// The day of an open dose

for (const [name, others] of [['another plan goes on in another zone', [berlin()]], ['no plan is left', []]]) {
  test(`a dose of a finished course asks for its day once ${name}`, async (t) => {
    const last = plan({ ends_on: TODAY });
    const screen = await page(t, { plans: [last, ...others] });
    await screen.open(1);
    await screen.midnight({ plans: others, doses: [] });
    await screen.press(MARK);
    assert.deepEqual(screen.state.posts, [], 'yesterday is never assumed');
    assert.match(screen.text(), /Подтверждаю, что отмечаю приём за 10/);
    await screen.check('past');
    await screen.press(MARK);
    assert.deepEqual(screen.state.posts.map((row) => [row.kind, row.local_day]), [['intake.take', TODAY]]);
  });

  for (const [button, kind, start] of [['Отметить пропуск', 'intake.miss', {}],
    ['Отменить отметку', 'intake.undo', { state: 'taken', origin: 'server', version: 1, batch_id: id(80) }]]) {
    test(`"${button}" for a finished course shows the day again once ${name}`, async (t) => {
      const screen = await page(t, { plans: [plan({ ends_on: TODAY }), ...others], doses: [dose(1, start)] });
      await screen.open(1);
      await screen.midnight({ plans: others, doses: [] });
      await screen.press(button);
      assert.deepEqual(screen.state.posts, []);
      assert.match(screen.state.toasts.join(), /Начался новый день. Это приём за 10/);
      await screen.press(button);
      assert.deepEqual(screen.state.posts.map((row) => row.kind), [kind]);
    });
  }
}

test('a dose opened offline before midnight keeps its day when the connection returns', async (t) => {
  const screen = await page(t, { plans: [plan({ ends_on: TODAY }), berlin()] });
  await screen.open(1);
  await screen.midnight({ offline: true });
  await screen.press(MARK);
  assert.match(screen.error(), /Нет связи/);
  Object.assign(screen.state, { offline: false, plans: [berlin()], doses: [] });
  await screen.press(MARK);
  assert.deepEqual(screen.state.posts, []);
  assert.match(screen.text(), /Подтверждаю, что отмечаю приём за 10/);
});

test('a day chosen in the history of a finished plan needs no second confirmation', async (t) => {
  const old = dose(1, { plan_id: id(59), local_day: '2026-03-08' });
  const screen = await page(t, { plans: [berlin()], doses: [], history: [old] });
  await screen.press('История приёмов');
  await screen.open(1);
  await screen.press(MARK);
  assert.deepEqual(screen.state.posts.map((row) => row.local_day), ['2026-03-08']);
});

// The card of a plan

const added = plan({ version: 5, slots: [slot(101, '08:00'), slot(103, '14:00', { starts_on: NEXT, added_on: NEXT }), slot(102, '20:00')] });

for (const [button, reaches] of [['Завершить план', /Последний день|будет удалён/], ['Показать участникам', /увидят/],
  ['Изменить дозу', /Новая доза/], ['', /Убрать время/]]) {
  test(`${button || 'Removing a time'} from a card that is outdated first shows the current times`, async (t) => {
    const screen = await page(t);
    const press = () => screen.press(button, button ? 'button' : '[data-action="schedule-slot-end"]');
    await screen.openPlan();
    assert.ok(!screen.text().includes('14:00'));
    await screen.refresh({ plans: [added] });
    assert.ok(!screen.text().includes('14:00'), 'an open sheet is not replaced under the finger');
    await press();
    assert.doesNotMatch(screen.text(), reaches);
    assert.match(screen.text(), /08:00.*14:00.*20:00/);
    assert.match(screen.state.toasts.at(-1), /План изменился/);
    await press();
    assert.match(screen.text(), reaches);
    assert.deepEqual(screen.state.posts, []);
  });
}

test('hiding a plan from an outdated card is not sent before the card was shown again', async (t) => {
  const shared = { visibility: 'family' };
  const screen = await page(t, { plans: [plan(shared)] });
  await screen.openPlan();
  await screen.refresh({ plans: [{ ...added, ...shared }] });
  await screen.press('Сделать приватным');
  assert.deepEqual(screen.state.posts, []);
  await screen.press('Сделать приватным');
  assert.deepEqual(screen.state.posts.map((row) => [row.kind, row.base_version]), [['plan.share', 5]]);
});

test('ending a plan names the times that disappear and never uses a version nobody has seen', async (t) => {
  const screen = await page(t);
  await screen.openPlan();
  await screen.press('Завершить план');
  assert.match(screen.text(), /08:00.*20:00/);
  // The change arrives after the question instead of before it.
  await screen.refresh({ plans: [added] });
  await screen.press('Завершить план');
  assert.deepEqual(screen.state.posts, []);
  assert.match(screen.text(), /08:00.*14:00.*20:00/);
  await screen.press('Завершить план');
  assert.deepEqual(screen.state.posts.map((row) => [row.kind, row.base_version]), [['plan.end', 5]]);
});

test('removing a time names the plan it was chosen from, so two devices cannot each remove another one', async (t) => {
  const screen = await page(t);
  await screen.openPlan();
  await screen.press('', '[data-action="schedule-slot-end"]');
  assert.match(screen.text(), /Времена приёма в плане: 08:00, 20:00/);
  await screen.press('Убрать время');
  assert.deepEqual(screen.state.posts.map((row) => [row.kind, row.entity_id, row.base_version, row.plan_version]), [['slot.end', id(101), 1, 4]]);
});

test('a time typed into an outdated card is kept and sent only for the plan that is shown', async (t) => {
  const screen = await page(t);
  await screen.openPlan();
  await screen.fill('time', '14:30');
  await screen.fill('start', NEXT);
  await screen.refresh({ plans: [added] });
  await screen.press('Добавить');
  assert.deepEqual(screen.state.posts, []);
  assert.match(screen.text(), /14:00/);
  assert.match(screen.error(), /План изменился/);
  await screen.press('Добавить');
  assert.deepEqual(screen.state.posts.map((row) => [row.kind, row.local_time, row.starts_on, row.plan_version]), [['slot.add', '14:30', NEXT, 5]]);
});

// Consent belongs to the batch it was given for

const TWO_EXPIRED = [batch(80, '5', expiredOn('2026-03-01')), batch(81, '5', expiredOn('2026-02-01'))];

test('consent to an expired batch does not move to another one', async (t) => {
  const screen = await page(t, { batches: TWO_EXPIRED, debits: [debit(70, { batch_id: id(80) })] });
  await screen.open(1);
  assert.equal(screen.find('[name="batch"]').value, id(81), 'the older batch is offered first');
  await screen.check('expired');
  // The answer "the same dose" selects the batch of that decrease by itself.
  await screen.choose('[data-debit]', 'same');
  assert.equal(screen.find('[name="batch"]').value, id(80));
  await screen.press(MARK);
  assert.deepEqual(screen.state.posts, []);
  assert.match(screen.error(), /просроченн/);
  await screen.check('expired');
  await screen.press(MARK);
  assert.deepEqual(screen.state.posts.map((row) => [row.batch_id, row.confirm_expired, row.confirmed_expiry]), [[id(80), true, '2026-03-01']]);
});

test('choosing another expired batch by hand withdraws the consent', async (t) => {
  const screen = await page(t, { batches: TWO_EXPIRED });
  await screen.open(1);
  await screen.check('expired');
  await screen.choose('[name="batch"]', id(80));
  assert.equal(screen.checked('expired'), false);
  await screen.press(MARK);
  assert.deepEqual(screen.state.posts, []);
});

test('an expiry corrected on another device needs a new consent', async (t) => {
  const screen = await page(t, { batches: [TWO_EXPIRED[1]], respond(body, state) {
    state.batches = [batch(81, '5', { version: 2, ...expiredOn('2025-02-01') })];
    return state.posts.length > 1 ? applied(body) : refused(body, 'expired_batch');
  } });
  await screen.open(1);
  await screen.check('expired');
  await screen.press(MARK);
  assert.equal(screen.state.posts.length, 1);
  assert.match(screen.text(), /2025/, 'the form stays open and shows the new date');
  assert.equal(screen.checked('expired'), false);
  await screen.press(MARK);
  assert.equal(screen.state.posts.length, 1);
  await screen.check('expired');
  await screen.press(MARK);
  assert.equal(screen.state.posts[1].confirmed_expiry, '2025-02-01');
});

test('consent to an extra dose does not move to another medicine', async (t) => {
  const taken = { state: 'taken', origin: 'server', version: 1 };
  const screen = await page(t, { plans: [plan(), berlin()],
    doses: [dose(1, taken), dose(11, { ...taken, plan_id: id(51), item_id: id(61) })] });
  await screen.press('+ План');
  await screen.fill('start', TODAY);
  await screen.check('extra');
  await screen.choose('[name="medicine"]', id(61));
  await screen.fill('start', TODAY);
  assert.equal(screen.checked('extra'), false);
});

// Answers and how fresh the questions are

test('after a refusal without a connection the list can be checked again and nothing old is sent', async (t) => {
  let refusing = true;
  const screen = await page(t, { debits: [debit(70)], respond(body, state) {
    if (!refusing) return applied(body);
    refusing = false;
    Object.assign(state, { debits: [debit(70), debit(72)], offline: true });
    return refused(body, 'manual_debits_changed');
  } });
  await screen.open(1);
  await screen.choose('[data-debit]', 'separate');
  await screen.press(MARK);
  assert.equal(screen.find('[data-debit]').value, 'separate', 'the answer stays');
  assert.ok(screen.find('button', 'Проверить ещё раз'), 'a way to check again is visible');
  screen.state.offline = false;
  await screen.press(MARK);
  assert.equal(screen.state.posts.length, 1, 'answers to an outdated list are not sent');
  await screen.press('Проверить ещё раз');
  assert.equal(screen.find(`[data-debit="${id(70)}"]`).value, 'separate');
  assert.equal(screen.find('button', 'Проверить ещё раз'), undefined);
  await screen.press(MARK);
  assert.equal(screen.state.posts.length, 1, 'the new decrease has no answer yet');
  await screen.choose(`[data-debit="${id(72)}"]`, 'separate');
  await screen.press(MARK);
  assert.deepEqual(screen.state.posts[1].manual_debits.map((row) => row.id), [id(70), id(72)]);
});

test('a slow old list never replaces a newer one', async (t) => {
  const waiting = [];
  const screen = await page(t, { debits: null });
  await screen.open(1);
  screen.state.debits = [];
  screen.state.wait = () => new Promise((resolve) => { waiting.push(resolve); });
  screen.web.action('schedule-debits', {});
  await new Promise((resolve) => setImmediate(resolve));
  screen.state.debits = [debit(70)];
  screen.web.action('schedule-debits', {});
  while (waiting.length < 2) await new Promise((resolve) => setImmediate(resolve));
  waiting[1]();
  await new Promise((resolve) => setImmediate(resolve));
  waiting[0]();
  await settled();
  assert.ok(screen.find(`[data-debit="${id(70)}"]`), 'the newest list stays');
});

// Advice never contradicts the ledger

const SECOND = debit(71, { batch_id: id(81) });
for (const [name, debits, choices] of [
  ['two batches', [debit(70), SECOND], [[id(70), 'same'], [id(71), 'same']]],
  ['another item with the same name', [debit(70, { batch_id: id(99), countable: false })], [[id(70), 'blocked']]]
]) test(`a dose already debited from ${name} is neither marked nor moved between batches`, async (t) => {
  const screen = await page(t, { debits });
  await screen.open(1);
  for (const [key, answer] of choices) await screen.choose(`[data-debit="${key}"]`, answer);
  await screen.press(MARK);
  assert.deepEqual(screen.state.posts, []);
  assert.match(screen.error(), /Не отмечайте/i);
  assert.doesNotMatch(screen.text(), /верните|вернуть/i, 'the entries describe what really happened');
});

test('too many decreases are named before the form is filled in', async (t) => {
  const screen = await page(t, { debits: Array.from({ length: 1001 }, (_, index) => debit(2000 + index)) });
  await screen.open(1);
  assert.match(screen.text(), /1001/);
  assert.equal(screen.find('[data-debit]'), undefined);
  await screen.press(MARK);
  assert.deepEqual(screen.state.posts, []);
});

// A new dose

test('keeping a clock time in another zone asks about the dose already taken', async (t) => {
  const taken = dose(1, { plan_id: id(51), item_id: id(60), state: 'taken', origin: 'server', version: 1 });
  const screen = await page(t, { plans: [berlin({ item_id: id(60), earliest_end: TODAY, slots: [slot(111, '20:00', { earliest_end: TODAY })] })],
    doses: [taken] });
  t.mock.timers.setTime(new Date('2026-03-10T20:00:00Z').getTime());
  await screen.openPlan('Other stock');
  await screen.press('Изменить дозу');
  await screen.choose('[name="zone"]', 'Asia/Bishkek');
  await screen.press('Сохранить новую дозу');
  assert.deepEqual(screen.state.posts, []);
  assert.match(screen.text(), /нужен ещё один приём/);
});

test('days of a time that the user has really changed are named in the command', async (t) => {
  const screen = await page(t, { plans: [added] });
  await screen.openPlan();
  await screen.press('Изменить дозу');
  const rows = () => screen.sheet.querySelectorAll('[data-time-row]');
  const later = rows().find((row) => row.dataset.first === NEXT);
  screen.web.action('schedule-time-remove', {}, later.querySelector('button'));
  await screen.press('Ещё время');
  rows().at(-1).querySelector('input').value = '14:00';
  await screen.press('Сохранить новую дозу');
  assert.deepEqual(screen.state.posts[0].slots.map((row) => [row.local_time, row.starts_on]),
    [['08:00', undefined], ['20:00', undefined], ['14:00', TODAY]]);
});
