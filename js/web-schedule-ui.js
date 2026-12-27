import { stockAmount } from './inventory-data.js';
import { countedAmount, debitProblem, MAX_ANSWERS, spareAfter } from './manual-debits.js';
import { dateKey, escapeHtml as E, fmtShortDate, plural, validDate } from './utils.js';
import { expiryLabel } from './expiry-label.js';

export const scheduleMessages = {
  schedule_unavailable: 'Серверное расписание сейчас выключено. Проверьте результат команды без повтора.',
  schedule_read_only: 'Расписание сейчас доступно только для чтения. Проверьте результат команды без повтора.',
  dose_marked_today: 'Сегодняшняя доза этого лекарства уже отмечена. Начните новое время с завтра или подтвердите дополнительный приём.',
  manual_debits_changed: 'Ручные списания изменились, отметка не сохранена. Ответьте по каждому списанию ниже.',
  manual_debits_limit: `Ручных списаний больше ${MAX_ANSWERS}, ответить по каждому нельзя. Отметка не сохранена.`,
  debit_not_countable: 'Это списание нельзя связать с приёмом. Если это та же доза, не отмечайте приём: запас уже уменьшен.',
  partial_count_unconfirmed: 'Списано не ровно на дозу. Подтвердите, как разделить количество.',
  expired_batch: 'Срок этой партии истёк. Подтвердите её использование или выберите другую.',
  batch_archived: 'Отменить отметку нельзя: партия уже в архиве.',
  already_counted: 'Эта доза учтена до переноса. Повторное списание заблокировано.',
  time_in_use: 'У этого лекарства уже есть приём на выбранное время.',
  plan_has_marks: 'После выбранного дня уже есть отметки. Завершите план более поздним днём.',
  invalid_transition: 'Отметка уже изменилась. Список обновлён.',
  schedule_limit: 'Достигнут предел: 50 действующих времён приёма.',
  day_outside_plan: 'Этот день не входит в план.',
  slot_days_changed: 'Одно из времён действует в другие дни. Откройте план ещё раз и проверьте их.',
  future_day: 'Будущий приём отметить нельзя.',
  batch_mismatch: 'Эта партия относится к другому лекарству.',
  invalid_taken_at: 'Проверьте время приёма: оно не может быть в будущем.',
  unknown_zone: 'Часовой пояс устройства не распознан сервером.'
};

const STATES = {
  unmarked: 'не отмечено', taken: 'принято', missed: 'пропущено', counted_before: 'учтено до переноса'
};
const ORIGINS = {
  server: 'Отмечено в TiMed', imported: 'Перенесено из локальной истории', declared: 'Указано вами при переносе'
};
const DAY = 86400000;

const scaled = (value) => {
  const [whole, fraction = ''] = String(value).split('.');
  return BigInt(whole + fraction.padEnd(6, '0'));
};
export const enough = (balance, dose) => scaled(balance) >= scaled(dose);
const positive = (value) => /[1-9]/.test(String(value ?? ''));
/** The calendar day of this device in the given zone; empty when the browser does not know the zone. */
function dayIn(zone) {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  } catch {
    return '';
  }
}
const shift = (day, days) => new Date(Date.parse(`${day}T00:00:00Z`) + days * DAY).toISOString().slice(0, 10);

/** The nearest valid expiry goes first; expired batches stay available but last. */
export function orderBatches(meds, dose, counted = []) {
  const expired = (row) => Boolean(row.exp) && row.exp < dose.local_day;
  // Decreases counted as this dose return to their own batch, and only that batch can hold it.
  return meds.filter((row) => row.itemId === dose.item_id && counted.every((debit) => debit.batch_id === row.id) &&
    enough(spareAfter(row.qty, counted), dose.quantity))
    .map((row) => ({ ...row, expired: expired(row) }))
    .sort((a, b) => a.expired - b.expired || (a.exp || '9999').localeCompare(b.exp || '9999') || a.id.localeCompare(b.id));
}

/** Loads the schedule beside the stock: its failure must never hide the cabinet. */
export async function loadSchedule(api, profile, signal) {
  if (!api.schedule) return { state: 'off' };
  try {
    const { items: plans, mode } = await api.schedule.plans(profile, signal);
    const days = plans.map((plan) => plan.today).sort();
    const doses = days.length ? (await api.schedule.intakes(profile, days[0], days.at(-1), signal)).items : [];
    const today = new Map(plans.map((plan) => [plan.id, plan.today]));
    return {
      state: mode === 'read_only' ? 'read_only' : 'on', plans, stale: false,
      doses: doses.filter((dose) => today.get(dose.plan_id) === dose.local_day && (dose.in_plan !== false || dose.state !== 'unmarked')),
      // Compared later with the same clock, so a wrong device time does not look like a new day.
      days: new Map(plans.map((plan) => [plan.zone, dayIn(plan.zone)]))
    };
  } catch (error) {
    if (error.status === 401) throw error;
    // A server released before the schedule existed answers an unknown path with "Not Found".
    return { state: error.status === 404 && ['schedule_unavailable', 'Not Found'].includes(error.reason) ? 'off' : 'error' };
  }
}

/** After a failed update the last answer of the server stays on screen, marked as old. */
export function mergeSchedule(previous, loaded) {
  return loaded.state === 'error' && ['on', 'read_only'].includes(previous?.state) ? { ...previous, stale: true } : loaded;
}

const RETRY_MINUTES = [1, 2, 5, 10];

export function createScheduleUI({ api, ui, session, submitCommand, readInto, reload }) {
  const $ = (selector) => document.querySelector(selector);
  const zone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;
  // Doses opened from the history, or before midnight, are not part of today's list.
  let known = new Map();
  let week = null;
  // The open dose: its decreases made by hand and the day on which it was opened.
  let opened = null;
  let updating = null;
  let failures = 0;
  let nextTry = 0;

  const schedule = () => session()?.schedule;
  const enabled = () => ['on', 'read_only'].includes(schedule()?.state);
  const writable = () => schedule()?.state === 'on';
  const planOf = (id) => schedule()?.plans?.find((plan) => plan.id === id);
  const doseOf = (id) => schedule()?.doses?.find((dose) => dose.id === id) ?? known.get(id);
  const unitOf = (code) => {
    const unit = session()?.user.units.find((row) => row.code === code);
    return code === 'pack' ? 'уп.' : unit?.display_name || code;
  };
  const amount = (dose) => `${E(dose.quantity)} ${E(unitOf(dose.unit))}`;
  const stateOf = (dose) => dose.in_plan === false && dose.state === 'unmarked' ? 'отметка отменена' : STATES[dose.state];
  // A dose already in the ledger or the imported balance: a new time today would ask for it again.
  const takenToday = (itemId) => schedule().doses.some((dose) => dose.own !== false && dose.item_id === itemId &&
    ['taken', 'counted_before'].includes(dose.state));
  const EXTRA = 'Сегодняшняя доза этого лекарства уже отмечена. Начните с завтра или подтвердите дополнительный приём.';
  const extraField = (id, hidden) => `<label class="sheet__note" id="${id}"${hidden ? ' hidden' : ''}><input type="checkbox" name="extra">
    Сегодняшняя доза уже отмечена. Подтверждаю, что нужен ещё один приём сегодня</label>`;

  function dayChanged() {
    return enabled() && [...schedule().days].some(([zoneName, day]) => day !== dayIn(zoneName));
  }
  const outdated = () => enabled() && (schedule().stale || dayChanged());
  /** The clock of the device is ahead of the server or behind it: its midnight says nothing about the day of the server. */
  const lagging = () => enabled() && schedule().plans.some((plan) => dayIn(plan.zone) && dayIn(plan.zone) !== plan.today);
  const shownDay = () => schedule()?.plans?.map((plan) => plan.today).sort().at(-1) ?? '';
  // Once a plan has ended its day is unknown: another plan may live in another zone, and the clock of this device may be wrong.
  const dayOf = (dose) => planOf(dose.plan_id)?.today ?? null;
  const OFFLINE = 'Нет связи с сервером. Введённое сохранено на экране, изменения не отправлены. Повторите позже.';

  /** Asks the server for the current day. Open sheets are never touched: only their owner may close them. */
  function update() {
    updating ??= (async () => {
      try {
        const done = await reload() && !outdated();
        const settled = done && !lagging();
        failures = settled ? 0 : failures + 1;
        nextTry = settled ? 0 : Date.now() + RETRY_MINUTES[Math.min(failures, RETRY_MINUTES.length) - 1] * 60000;
        return done;
      } finally {
        updating = null;
      }
    })();
    return updating;
  }

  /** Runs in the background, so it stays quiet: the page itself shows which day it holds. */
  async function rollover({ now = false } = {}) {
    if (!(outdated() || lagging()) || updating || (!now && Date.now() < nextTry)) return false;
    const before = shownDay();
    const done = await update();
    if (done && before && shownDay() !== before) ui.toast('Начался новый день. Расписание обновлено.');
    return done;
  }

  function doseCard(dose, index, next = false) {
    const done = dose.state === 'taken' || dose.state === 'counted_before';
    const flag = dose.state === 'unmarked' ? (next ? 'далее' : '') : dose.state === 'counted_before' ? 'учтено' : STATES[dose.state];
    return `<button class="dose${done ? ' is-done' : ''}${next ? ' is-next' : ''}${dose.state === 'missed' ? ' is-missed' : ''}"
        type="button" data-action="schedule-dose" data-id="${E(dose.id)}" style="--i:${index}"
        aria-label="${E(`${dose.local_time}, ${dose.display_name}, ${dose.quantity} ${unitOf(dose.unit)}, ${stateOf(dose)}`)}">
      <span class="dose__time">${E(dose.local_time)}${flag ? `<span class="dose__flag">${flag}</span>` : ''}</span>
      <span class="dose__body"><span class="dose__title"><span>${E(dose.display_name)}</span></span>
        <span class="dose__meta">${amount(dose)} · ${dose.origin && dose.origin !== 'server' ? ORIGINS[dose.origin].toLowerCase() : stateOf(dose)}</span></span>
      <span class="dose__check">${done ? ui.icon('check') : ''}</span>
    </button>`;
  }

  function renderToday() {
    const current = schedule();
    const head = (sub) => `<header class="page-head"><p class="page-head__eyebrow">TiMed</p><h1>Сегодня</h1>
      <p class="page-head__sub">${sub}</p></header>`;
    if (current.state === 'error') {
      return `${head('Серверная аптечка')}<div class="empty in"><span class="empty__leaf">${ui.icon('calendar')}</span>
        <h3>Расписание не загрузилось</h3><p>Запасы доступны. Отметки не изменены.</p>
        <button class="btn btn--primary" type="button" data-action="server-refresh">Повторить</button></div>`;
    }
    const { doses, plans } = current;
    const open = doses.filter((dose) => dose.state === 'unmarked');
    const clock = new Date().toTimeString().slice(0, 5);
    const next = open.find((dose) => dose.local_time >= clock);
    const sub = !doses.length ? 'На сегодня приёмов нет' : open.length
      ? `Не отмечено: ${open.length} из ${doses.length}` : 'Все приёмы на сегодня отмечены';
    const add = writable() ? '<button class="section__link" type="button" data-action="schedule-new">+ План</button>' : '';
    return `${head(sub)}
      ${current.stale ? `<div class="sheet__note" role="alert">Нет связи с сервером. Показаны данные за ${E(fmtShortDate(shownDay()))}.
        Отметить приём можно будет после обновления.
        <button class="btn btn--ghost btn--sm" type="button" data-action="schedule-reload">Обновить</button></div>` : ''}
      ${writable() ? '' : `<div class="sheet__note" role="status">Расписание доступно только для чтения. Планы и история сохранены,
        новые отметки и изменения временно отключены.</div>`}
      <section class="section"><div class="section__head"><h2>Расписание на сегодня</h2>
        ${add}</div>
        ${doses.length ? `<div class="doses">${doses.map((dose, index) => doseCard(dose, index + 1, dose === next)).join('')}</div>` : `
          <div class="schedule-empty in"><span class="schedule-empty__icon">${ui.icon('clock')}</span>
            <div><b>${plans.length ? 'Сегодня приёмов нет' : 'Расписание пока пустое'}</b>
              <p>${writable() ? 'Создайте план: лекарство, доза и время приёма.' : 'Создать план можно будет после включения записи.'}</p></div>
            ${writable() ? '<button class="btn btn--ghost btn--sm" type="button" data-action="schedule-new">Создать план</button>' : ''}</div>`}
      </section>
      <div class="menu">
        <button class="menu-item" type="button" data-action="schedule-plans"><span class="menu-item__icon">${ui.icon('calendar')}</span>
          <span class="menu-item__body"><b>Планы приёма</b><small>${plans.length ? `${plans.length} ${plural(plans.length, 'план', 'плана', 'планов')}` : 'Пока нет'}</small></span>${ui.icon('chevron-right')}</button>
        <button class="menu-item" type="button" data-action="schedule-history"><span class="menu-item__icon">${ui.icon('book')}</span>
          <span class="menu-item__body"><b>История приёмов</b><small>${writable() ? 'Можно отметить прошедший день' : 'Только просмотр'}</small></span>${ui.icon('chevron-right')}</button>
      </div>`;
  }

  function openDose(id) {
    const dose = doseOf(id);
    if (!dose) return;
    const canMark = dose.editable && ['unmarked', 'missed'].includes(dose.state);
    const plan = planOf(dose.plan_id);
    const sameZone = (plan?.zone ?? null) === zone();
    known.set(dose.id, dose);
    // `fresh` tells whether the list of decreases is the latest one; answers to an older list are kept but not sent.
    opened = { id: dose.id, version: dose.version, day: dayOf(dose), debits: null, fresh: false, turn: 0, expiredFor: '' };
    ui.openSheet(`
      ${ui.sheetHead(dose.display_name, `${E(fmtShortDate(dose.local_day))} · ${E(dose.local_time)} · ${amount(dose)}`)}
      <p class="sheet__note" role="status">Состояние: <b>${stateOf(dose)}</b>.
        ${dose.in_plan === false && dose.state === 'unmarked' ? 'Этот день больше не входит в план.' : ''}
        ${dose.origin ? `${ORIGINS[dose.origin]}${dose.marked_at ? ` · ${E(new Date(dose.marked_at).toLocaleString('ru'))}` : ''}.` : ''}
        ${dose.state === 'counted_before' ? 'Доза уже отражена в перенесённом остатке, поэтому списать её ещё раз нельзя.' : ''}
        ${dose.state === 'unmarked' && dose.in_plan !== false ? 'TiMed не считает неотмеченный приём пропущенным.' : ''}</p>
      ${canMark ? `
        <form id="server-dose-form" data-id="${E(dose.id)}">
          <div id="server-dose-debits" aria-live="polite"><p class="form-hint">Проверяем ручные списания…</p></div>
          <div id="server-dose-batches"></div>
          ${sameZone ? `<label class="field"><span class="field__label">Время приёма (необязательно)</span><input type="time" name="taken"></label>` : ''}
          <label class="sheet__note" id="server-dose-expired" hidden>
            <input type="checkbox" name="expired"> <span id="server-dose-expired-text"></span></label>
          <label class="sheet__note" id="server-dose-past" hidden><input type="checkbox" name="past">
            Начался новый день. Подтверждаю, что отмечаю приём за ${E(fmtShortDate(dose.local_day))}</label>
          <div class="form-error" role="alert"></div>
          <button class="btn btn--primary" type="submit">Отметить как принятое</button>
        </form>` : ''}
      <div class="detail-actions">
        ${dose.editable && dose.state === 'unmarked' ? `<button class="btn btn--ghost" type="button" data-action="schedule-miss" data-id="${E(dose.id)}">Отметить пропуск</button>` : ''}
        ${dose.editable && ['taken', 'missed'].includes(dose.state) ? `<button class="btn btn--ghost" type="button" data-action="schedule-undo" data-id="${E(dose.id)}">Отменить отметку</button>` : ''}
      </div>
      ${dose.version ? '<h3>Изменения</h3><div id="server-dose-events" aria-live="polite"></div>' : ''}`);
    if (canMark) void loadDebits(dose);
    const events = $('#server-dose-events');
    if (events) void readInto(events, ({ profile, signal }) => api.schedule.events(profile, dose.id, signal), ({ items, next_before: older }) => {
      events.innerHTML = `${older ? `<p class="form-hint">Показаны последние изменения: ${items.length}.</p>` : ''}<ol class="form-hint">${items.map((row) =>
        `<li>${E(new Date(row.recorded_at).toLocaleString('ru'))} — ${row.previous ? `${STATES[row.previous]} → ` : ''}${STATES[row.state]}</li>`).join('')}</ol>`;
    });
  }

  const answersIn = (form) => new Map(Array.from(form?.querySelectorAll?.('[data-debit]') ?? [], (node) => [node.dataset.debit, node.value]));

  /** Reads the decreases that have to be explained; answers already given stay as they are. */
  async function loadDebits(dose, reloaded = false) {
    const origin = session();
    const current = opened;
    if (!origin?.cabinet || !current) return false;
    const turn = ++current.turn;
    current.fresh = false;
    let items = null;
    try {
      items = (await api.schedule.debits(origin.profile, origin.cabinet.id, dose.slot_id, dose.local_day, origin.signal)).items;
    } catch (error) {
      if (error.status === 401 && session() === origin) void reload();
    }
    // A decrease may come from another device: the balances beside the question must include it.
    if (items?.length && !reloaded && session() === origin && opened === current) await reload();
    // A slower answer to an earlier question must not replace a newer list.
    if (session() !== origin || opened !== current || current.turn !== turn) return false;
    if (items) Object.assign(current, { debits: items, fresh: true });
    renderDebits(dose);
    return Boolean(items);
  }

  // The transfer records which doses were counted, but not by which decrease.
  const countedEarlier = (dose) => schedule()?.doses?.some((row) => row.own !== false && row.item_id === dose.item_id &&
    row.local_day === dose.local_day && row.origin === 'declared');

  function renderDebits(dose) {
    const form = $('#server-dose-form');
    const node = $('#server-dose-debits');
    if (!node || !form) return;
    const answers = answersIn(form);
    const debits = opened.debits ?? [];
    const meds = session().user.meds;
    node.innerHTML = (opened.fresh ? '' : `<p class="sheet__note" role="alert">Не удалось проверить ручные списания. Без проверки доза может
        списаться дважды. Ваши ответы сохранены.</p><button class="btn btn--ghost btn--sm" type="button" data-action="schedule-debits">Проверить ещё раз</button>`)
      + (debits.length > MAX_ANSWERS ? `<p class="sheet__note" role="alert">С этого дня накопилось ручных списаний: ${debits.length}. Ответить можно не больше чем
        по ${MAX_ANSWERS}, поэтому отметить этот приём нельзя. Запас не изменён.</p>` : debits.map((row) => {
        const batch = meds.find((med) => med.id === row.batch_id);
        const chosen = answers.get(row.id);
        return `<fieldset class="transfer-group"><legend>${E(new Date(row.occurred_at).toLocaleString('ru', { dateStyle: 'short', timeStyle: 'short' }))} · списано вручную
            ${E(row.quantity)} ${E(unitOf(row.unit))}</legend>
          <p class="form-hint">${E(row.display_name)}${batch ? ` · ${E(expiryLabel(batch))}` : ''}</p>
          <label class="field"><span class="field__label">Это та же доза?</span><select data-debit="${E(row.id)}">
            <option value="">Выберите</option>
            <option value="${row.countable ? 'same' : 'blocked'}"${['same', 'blocked'].includes(chosen) ? ' selected' : ''}>Да, эта доза уже списана</option>
            <option value="separate"${chosen === 'separate' ? ' selected' : ''}>Нет, это другое списание</option></select></label>
          ${row.countable ? '' : `<p class="form-hint">Связать это списание с приёмом TiMed пока не может. Если это та же доза, не отмечайте
            приём: запас уже уменьшен.</p>`}</fieldset>`;
      }).join('')) + (debits.length && countedEarlier(dose) ? `<p class="form-hint">Одно списание — это один приём. Если вы уже учли его
        при переносе расписания, выберите «Нет, это другое списание».</p>` : '') + (debits.length ? `<label class="sheet__note" id="server-dose-partial" hidden><input type="checkbox" name="partial">
        <span id="server-dose-partial-text"></span></label>` : '');
    renderBatches(dose);
  }

  /** Counting a decrease returns it first, so even an emptied batch can hold the dose. */
  function renderBatches(dose) {
    const form = $('#server-dose-form');
    const node = $('#server-dose-batches');
    if (!node || !form) return;
    if (opened.debits?.length > MAX_ANSWERS) {
      node.innerHTML = '';
      $('#server-dose-expired').hidden = true;
      return;
    }
    const answers = answersIn(form);
    const same = (opened.debits ?? []).filter((row) => answers.get(row.id) === 'same');
    const previous = form.elements.batch?.value;
    const batches = orderBatches(session().user.meds, dose, same);
    const chosen = batches.find((batch) => batch.id === (same[0]?.batch_id ?? previous)) ?? batches[0];
    const unanswered = (opened.debits ?? []).some((row) => row.countable && !answers.get(row.id));
    node.innerHTML = batches.length ? `<label class="field"><span class="field__label">Списать из партии</span><select name="batch" id="server-dose-batch">
        ${batches.map((batch) => `<option value="${E(batch.id)}"${batch.expired ? ' data-expired="1"' : ''}${batch === chosen ? ' selected' : ''} data-exp="${E(batch.exp || '')}">${E(expiryLabel(batch))} · остаток ${E(batch.qty)} ${E(batch.unit)}${batch.expired ? ' · просрочена' : ''}</option>`).join('')}
      </select></label>` : `<p class="sheet__note">Ни в одной партии нет количества на целую дозу. ${unanswered
        ? 'Если доза уже списана вручную, ответьте на вопрос выше. Иначе пополните запас.' : 'Пополните запас, чтобы отметить приём.'}</p>`;
    showExpired(form, chosen?.expired ? chosen : null);
    const partial = $('#server-dose-partial');
    if (!partial) return;
    const text = countedAmount(same, dose.quantity, unitOf(dose.unit));
    if (partial.hidden !== !text || $('#server-dose-partial-text').textContent !== text) form.elements.partial.checked = false;
    partial.hidden = !text;
    $('#server-dose-partial-text').textContent = text;
  }

  /** Consent is given for one batch with one expiry, whoever has selected another one: the user, an answer or an update. */
  function showExpired(form, batch) {
    const key = batch ? `${batch.id}|${batch.exp}` : '';
    if (opened.expiredFor !== key) form.elements.expired.checked = false;
    opened.expiredFor = key;
    $('#server-dose-expired').hidden = !batch;
    if (batch) $('#server-dose-expired-text').textContent = `Срок этой партии истёк (${expiryLabel(batch)}). Подтверждаю, что принято лекарство из неё`;
  }

  // A background update must not turn an answer about the state on screen into one about a newer state.
  const seenVersion = (dose) => opened?.id === dose.id ? opened.version : dose.version;

  function mark(dose, fields, error, refused) {
    void submitCommand({ entity_id: dose.id, slot_id: dose.slot_id, local_day: dose.local_day,
      base_version: seenVersion(dose), ...fields }, error, false, refused);
  }

  /** A dose opened before midnight belongs to the previous day, and only the user can confirm that this is meant. */
  function dayPassed(dose) {
    return opened?.id === dose.id && opened.day !== dayOf(dose);
  }

  function take(form) {
    const dose = doseOf(form.dataset.id);
    const error = form.querySelector('.form-error');
    const { batch, expired, taken, past, partial } = form.elements;
    if (!dose) {
      ui.closeSheet();
      ui.toast('Список обновлён. Откройте приём ещё раз.');
      return;
    }
    if (dayPassed(dose) && !past?.checked) {
      $('#server-dose-past').hidden = false;
      error.textContent = `Начался новый день. Подтвердите, что отмечаете приём за ${fmtShortDate(dose.local_day)}.`;
      return;
    }
    const debits = opened?.id === dose.id && opened.fresh ? opened.debits : null;
    if (!debits) {
      error.textContent = 'Дождитесь проверки ручных списаний. Если она не удалась, нажмите «Проверить ещё раз».';
      return;
    }
    if (debits.length > MAX_ANSWERS) {
      error.textContent = scheduleMessages.manual_debits_limit;
      return;
    }
    const answers = answersIn(form);
    const same = debits.filter((row) => answers.get(row.id) === 'same');
    const problem = debitProblem(debits, answers, batch?.value);
    if (problem) {
      error.textContent = problem;
      return;
    }
    if (!batch) {
      error.textContent = 'Нет партии с количеством на целую дозу.';
      return;
    }
    const split = countedAmount(same, dose.quantity, '');
    if (split && !partial?.checked) {
      error.textContent = scheduleMessages.partial_count_unconfirmed;
      return;
    }
    const isExpired = batch.selectedOptions[0]?.dataset.expired === '1';
    if (isExpired && !expired.checked) {
      error.textContent = 'Подтвердите использование просроченной партии или выберите другую.';
      return;
    }
    const at = taken?.value ? new Date(`${dose.local_day}T${taken.value}`) : null;
    if (at && at > new Date()) {
      error.textContent = scheduleMessages.invalid_taken_at;
      return;
    }
    mark(dose, { kind: 'intake.take', batch_id: batch.value, confirm_expired: isExpired,
      ...(isExpired && batch.selectedOptions[0].dataset.exp ? { confirmed_expiry: batch.selectedOptions[0].dataset.exp } : {}),
      manual_debits: debits.map((row) => ({ id: row.id, answer: answers.get(row.id) })), ...(split ? { confirm_partial: true } : {}),
      ...(at ? { taken_at: at.toISOString() } : {}) }, error, () => loadDebits(dose, true));
  }

  /** A time of an existing plan keeps its own first and last day when the dose changes. */
  const timeField = (value = '08:00', lead = null, first = '', last = '') => `<div class="field-row" data-time-row
      data-lead="${E(lead ?? '')}" data-first="${E(first)}" data-last="${E(last)}">
    <label class="field"><span class="field__label">Время${first ? ` с ${E(fmtShortDate(first))}` : ''}${last ? ` до ${E(fmtShortDate(last))}` : ''}</span><input type="time" name="time" value="${E(value)}" required></label>
    <button class="btn btn--ghost btn--sm" type="button" data-action="schedule-time-remove" aria-label="Убрать время">${ui.icon('x')}</button></div>`;

  // Marks, including those moved from the device, keep a plan or time until the day the server allows.
  function lastDay(plan, slot = plan) {
    const yesterday = shift(plan.today, -1);
    return slot.earliest_end > yesterday ? slot.earliest_end : yesterday;
  }
  const untouched = (plan, slot = plan) => slot.earliest_end === null && lastDay(plan, slot) < slot.starts_on;

  const tomorrow = () => shift(dateKey(), 1);
  const firstDay = (itemId) => takenToday(itemId) ? tomorrow() : dateKey();

  /** Only a time that today's taken dose did not have can ask for that dose again. */
  function planNeedsExtra(form) {
    const old = form.dataset.replaces && planOf(form.dataset.replaces);
    const start = form.elements.start.value;
    const chosenZone = form.elements.zone?.value ?? old?.zone;
    // Finished times and those that begin later were not due on the first day either. The same hour in another zone
    // is another moment.
    const kept = new Set(old && old.zone === chosenZone && old.starts_on <= start ? old.slots.filter((slot) => (!slot.added_on || slot.added_on <= start) &&
      (!slot.ends_on || slot.ends_on >= start)).map((slot) => slot.local_time) : []);
    const today = !old ? dateKey() : old.zone === chosenZone ? old.today : dayIn(chosenZone) || old.today;
    return start <= today && takenToday(old ? old.item_id : form.elements.medicine.value) &&
      Array.from(form.querySelectorAll('[name="time"]')).some((node) => !kept.has(node.value) &&
        (node.closest('[data-time-row]').dataset.first || start) <= today);
  }

  /** The first day on which a new dose can replace the old one: marked days keep the dose they were marked with. */
  const doseStart = (plan) => [shift(lastDay(plan), 1), plan.starts_on].sort().at(-1);
  const PLAN_GONE = 'Этот план уже завершён или удалён. Изменения не отправлены.';

  function cannotChangeDose(plan, start) {
    ui.openSheet(`${ui.sheetHead('Изменить дозу нельзя', E(plan.display_name))}
      <p class="sheet__note">${plan.ends_on && plan.ends_on < start
        ? `План заканчивается ${E(fmtShortDate(plan.ends_on))}, а новая доза могла бы действовать только с ${E(fmtShortDate(start))}: более ранние дни уже отмечены.`
        : `С ${E(fmtShortDate(start))} в этом плане не остаётся времён приёма.`}
        Прежний план не изменён. Если приём нужно продолжить, создайте новый план и укажите время и последний день.</p>
      <div class="detail-actions"><button class="btn btn--ghost" type="button" data-action="schedule-plan" data-id="${E(plan.id)}">Назад</button></div>`);
  }

  function openPlanForm({ itemId = '', replaces = null } = {}) {
    const items = session()?.user.items ?? [];
    if (!writable()) return;
    if (!items.length) {
      ui.toast('Сначала добавьте лекарство в аптечку');
      return;
    }
    // A plan is replaced only from its card, which has just checked that it still exists.
    const old = replaces && planOf(replaces);
    const chosen = old?.item_id ?? (items.some((item) => item.id === itemId) ? itemId : items[0].id);
    const start = old ? doseStart(old) : firstDay(chosen);
    const end = old?.ends_on ?? '';
    const times = old ? old.slots.filter((slot) => !slot.ends_on || slot.ends_on >= start)
      .map((slot) => [slot.local_time, slot.remind_before_min, slot.added_on > start ? slot.added_on : '',
        slot.ends_on && slot.ends_on !== old.ends_on ? slot.ends_on : '']) : [['08:00']];
    // Nothing is left to change: an invented time or a missing last day would prolong a finished course.
    if (old && (!times.length || (end && end < start))) {
      cannotChangeDose(old, start);
      return;
    }
    const shared = old?.visibility === 'family';
    ui.openSheet(`
      ${ui.sheetHead(old ? 'Новая доза' : 'Новый план', old ? `Новая доза действует с <span id="server-plan-from">${E(fmtShortDate(start))}</span>` : 'Лекарство, доза и время')}
      <form id="server-plan-form" data-replaces="${E(old?.id ?? '')}" data-version="${E(old?.version ?? '')}" data-today="${E(old?.today ?? dateKey())}">
        <label class="field"><span class="field__label">Лекарство</span><select name="medicine"${old ? ' disabled' : ''}>
          ${items.map((item) => `<option value="${E(item.id)}"${item.id === chosen ? ' selected' : ''}>${E(item.display_name)} · ${E(item.balance)} ${E(unitOf(item.unit))}</option>`).join('')}
        </select></label>
        <label class="field"><span class="field__label">Доза на один приём</span><input name="dose" inputmode="decimal" value="${E(old?.dose ?? '1')}" required></label>
        <div id="server-plan-times">${times.map((row) => timeField(...row)).join('')}</div>
        <button class="btn btn--ghost btn--sm" type="button" data-action="schedule-time-add">${ui.icon('plus')} Ещё время</button>
        <div class="field-row"><label class="field"><span class="field__label">Первый день</span><input type="date" name="start" value="${E(start)}"${old ? ' readonly' : ''} required></label>
          <label class="field"><span class="field__label">Последний день (необязательно)</span><input type="date" name="end" value="${E(end)}"></label></div>
        ${extraField('server-plan-extra', true)}
        <p class="sheet__note">${shared ? 'План виден участникам аптечки, новая доза тоже будет им видна.' : 'План виден только вам.'} Остаток партии общий для всех участников аптечки: по его изменению
          можно догадаться о приёме. Личные лекарства храните в личной аптечке.</p>
        ${old && old.zone !== zone() ? `<label class="field"><span class="field__label">Часовой пояс плана</span><select name="zone">
          <option value="${E(old.zone)}" selected>${E(old.zone)} (как сейчас)</option><option value="${E(zone())}">${E(zone())} (это устройство)</option></select></label>
          <p class="form-hint">Уведомления пока не отправляются.</p>`
          : `<p class="form-hint">Часовой пояс: ${E(old?.zone ?? zone())}. Уведомления пока не отправляются.</p>`}
        <div class="form-error" role="alert"></div>
        <button class="btn btn--primary" type="submit">${old ? 'Сохранить новую дозу' : 'Создать план'}</button>
      </form>`);
    showExtra($('#server-plan-form'));
  }

  function showExtra(form) {
    const note = form?.querySelector?.('#server-plan-extra, #server-slot-extra');
    if (!note) return;
    note.hidden = !needsExtra(form);
    if (note.hidden) form.elements.extra.checked = false;
  }

  // The server may know of a dose that this page has not seen: then it asks for the same confirmation.
  const needsExtra = (form) => form.dataset.extra === '1' || (form.id === 'server-plan-form' ? planNeedsExtra(form) : slotNeedsExtra(form));

  function askExtra(form) {
    return (reason) => {
      if (reason !== 'dose_marked_today') return;
      form.dataset.extra = '1';
      showExtra(form);
    };
  }

  /** The first day was chosen before midnight, so it has to be looked at once more. */
  function firstDayPassed(form, today, replaced = null) {
    if (!form.dataset.today || form.dataset.today === today) return '';
    const chosen = form.elements.start.value;
    const before = form.dataset.today;
    form.dataset.today = today;
    if (replaced) {
      // This day is not the user's choice and cannot be edited, so it moves by itself.
      const start = doseStart(replaced);
      if (start === chosen) return '';
      form.elements.start.value = start;
      const from = $('#server-plan-from');
      if (from) from.textContent = fmtShortDate(start);
      return `Начался новый день: ${fmtShortDate(today)}. Новая доза будет действовать с ${fmtShortDate(start)}. Если всё верно, отправьте форму ещё раз.`;
    }
    return chosen <= before ? `Начался новый день: ${fmtShortDate(today)}. Проверьте первый день и отправьте форму ещё раз.` : '';
  }

  function savePlan(form) {
    const { medicine, dose, start, end, extra } = form.elements;
    const error = form.querySelector('.form-error');
    const old = form.dataset.replaces && planOf(form.dataset.replaces);
    if (form.dataset.replaces && !old) {
      error.textContent = PLAN_GONE;
      return;
    }
    const passed = firstDayPassed(form, old ? old.today : dateKey(), old);
    if (passed) {
      error.textContent = passed;
      showExtra(form);
      return;
    }
    const rows = Array.from(form.querySelectorAll('[name="time"]'), (node) => [node.value, node.closest('[data-time-row]').dataset]);
    const times = rows.map(([time]) => time);
    try {
      if (!times.length || times.some((time) => !/^([01]\d|2[0-3]):[0-5]\d$/.test(time))) throw new Error('Укажите время приёма.');
      if (!validDate(start.value) || (end.value && end.value < start.value)) throw new Error('Проверьте первый и последний день.');
      const slots = rows.map(([time, { lead, first, last }]) => {
        const starts = first > start.value ? first : '';
        const ends = last && (!end.value || last < end.value) ? last : '';
        if ((starts && end.value && starts > end.value) || (ends && ends < (starts || start.value))) {
          throw new Error(`Время ${time} не попадает в дни плана. Уберите его или измените последний день.`);
        }
        // Days that differ from those of the old plan are named, so the server can tell a decision from an oversight.
        const before = old ? old.slots.filter((slot) => slot.local_time === time) : [];
        const goesOn = before.some((slot) => (!slot.added_on || slot.added_on <= start.value) && (!slot.ends_on || (ends && ends <= slot.ends_on)));
        const named = starts || (before.length && !goesOn ? start.value : '');
        return { id: api.newId(), local_time: time, ...(lead ? { remind_before_min: Number(lead) } : {}),
          ...(named ? { starts_on: named } : {}), ...(ends ? { ends_on: ends } : {}) };
      });
      // The same time may end and come back later, but not be due twice on one day.
      const twice = slots.find((slot, index) => slots.slice(index + 1).some((other) => other.local_time === slot.local_time &&
        (slot.starts_on ?? '') <= (other.ends_on ?? '9999') && (other.starts_on ?? '') <= (slot.ends_on ?? '9999')));
      if (twice) throw new Error(`Время приёма ${twice.local_time} повторяется в одни и те же дни. Уберите лишнее.`);
      const additional = needsExtra(form);
      if (additional && !extra.checked) throw new Error(EXTRA);
      void submitCommand({
        kind: 'plan.create', entity_id: api.newId(), item_id: old ? old.item_id : medicine.value, dose: stockAmount(dose.value, true),
        starts_on: start.value, ends_on: end.value || null, zone: form.elements.zone?.value ?? old?.zone ?? zone(),
        visibility: old ? old.visibility : 'private',
        slots,
        ...(additional ? { additional_dose: true } : {}),
        ...(old ? { replaces: { plan_id: old.id, base_version: Number(form.dataset.version) || old.version } } : {})
      }, error, false, askExtra(form));
    } catch (issue) {
      error.textContent = issue.message;
    }
  }

  function openPlans() {
    const plans = schedule()?.plans ?? [];
    ui.openSheet(`${ui.sheetHead('Планы приёма')}
      ${plans.map((plan) => `<button class="choice-card" type="button" data-action="schedule-plan" data-id="${E(plan.id)}">
        <span class="choice-card__body"><b>${E(plan.display_name)}</b>
          <small>${E(plan.dose)} ${E(unitOf(plan.unit))} · ${E(plan.slots.filter((slot) => !slot.ends_on || slot.ends_on >= plan.today).map((slot) => slot.local_time).join(', ') || 'без времени')}${plan.own ? '' : ' · план другого участника'}</small></span>
        ${ui.icon('chevron-right')}</button>`).join('') || '<p class="form-hint">Действующих планов нет.</p>'}
      ${writable() ? '<button class="btn btn--primary" type="button" data-action="schedule-new">Создать план</button>' : ''}`);
  }

  function slotStart(plan) {
    const today = [plan.starts_on, plan.today].sort().at(-1);
    const next = shift(plan.today, 1);
    return today <= plan.today && takenToday(plan.item_id) && (!plan.ends_on || next <= plan.ends_on) ? next : today;
  }

  function slotNeedsExtra(form) {
    const plan = planOf(form.dataset.plan);
    return Boolean(plan) && form.elements.start.value <= plan.today && takenToday(plan.item_id);
  }

  const currentSlots = (plan) => plan.slots.filter((slot) => !slot.ends_on || slot.ends_on >= plan.today);
  const slotLabel = (plan, slot) => `${slot.local_time}${slot.added_on > plan.today ? ` с ${fmtShortDate(slot.added_on)}` : ''}${
    slot.ends_on && slot.ends_on !== plan.ends_on ? ` · до ${fmtShortDate(slot.ends_on)}` : ''}`;

  function openPlan(plan) {
    const shared = plan.visibility === 'family';
    const slots = currentSlots(plan);
    const start = slotStart(plan);
    // Every button carries what the card shows, so a change behind the card is noticed before the button acts.
    const seen = (slot) => `data-day="${E(plan.today)}" data-seen="${E(seenState(plan, slot))}"`;
    ui.openSheet(`
      ${ui.sheetHead(plan.display_name, `${E(plan.dose)} ${E(unitOf(plan.unit))} · с ${E(fmtShortDate(plan.starts_on))}${plan.ends_on ? ` по ${E(fmtShortDate(plan.ends_on))}` : ''}`)}
      <div class="rem-list">${slots.map((slot) => `<span class="rem">${E(slotLabel(plan, slot))}${!(slot.ends_on && slot.ends_on !== plan.ends_on) && plan.editable && slots.length > 1 ? `
        <button type="button" data-action="schedule-slot-end" data-id="${E(slot.id)}" data-plan="${E(plan.id)}" ${seen(slot)} aria-label="Убрать время ${E(slot.local_time)}">${ui.icon('x')}</button>` : ''}</span>`).join('')}</div>
      <p class="form-hint">Часовой пояс плана: ${E(plan.zone)}. ${shared ? 'План виден участникам аптечки.' : 'План виден только вам.'}</p>
      ${plan.editable ? `
        <form id="server-slot-form" data-plan="${E(plan.id)}" data-version="${E(plan.version)}" data-today="${E(plan.today)}" class="rem-add">
          <label class="field"><span class="field__label">Добавить время</span><input type="time" name="time" required></label>
          <label class="field"><span class="field__label">Первый день</span><input type="date" name="start" value="${E(start)}" min="${E(plan.starts_on)}" required></label>
          ${start > plan.today && takenToday(plan.item_id) ? `<p class="form-hint">Сегодняшняя доза уже отмечена, поэтому новое время предложено с завтра.</p>` : ''}
          ${extraField('server-slot-extra', !(start <= plan.today && takenToday(plan.item_id)))}
          <button class="btn btn--primary btn--sm" type="submit">${ui.icon('plus')} Добавить</button>
          <div class="form-error" role="alert"></div>
        </form>
        <div class="detail-actions">
          <button class="btn btn--ghost" type="button" data-action="schedule-dose-change" data-id="${E(plan.id)}" ${seen()}>Изменить дозу</button>
          <button class="btn btn--ghost" type="button" data-action="${shared ? 'schedule-hide' : 'schedule-share'}" data-id="${E(plan.id)}" ${seen()}>${shared ? 'Сделать приватным' : 'Показать участникам'}</button>
          <button class="btn btn--coral" type="button" data-action="schedule-end" data-id="${E(plan.id)}" ${seen()}>Завершить план</button>
        </div>` : ''}`);
  }

  /** What a question about a plan was based on. An answer to an older question is not an answer to the new one. */
  const seenState = (plan, slot = plan) => [plan.version, plan.today, lastDay(plan, slot), untouched(plan, slot)].join('|');

  function confirmSheet(title, text, action, id, label, back = id) {
    const plan = planOf(back);
    ui.openSheet(`${ui.sheetHead(title)}${text}
      <div class="detail-actions"><button class="btn btn--primary" type="button" data-action="${action}" data-id="${E(id)}" data-plan="${E(back)}" data-day="${E(plan.today)}"
        data-seen="${E(seenState(plan, plan.slots.find((slot) => slot.id === id)))}">${label}</button>
        <button class="btn btn--ghost" type="button" data-action="schedule-plan" data-id="${E(back)}">Назад</button></div>`);
  }

  function openHistory(last) {
    const newest = schedule()?.plans.map((plan) => plan.today).sort().at(-1) ?? dateKey();
    week = last && last < newest ? last : newest;
    const first = shift(week, -6);
    ui.openSheet(`${ui.sheetHead('История приёмов', `${E(fmtShortDate(first))} — ${E(fmtShortDate(week))}`)}
      <label class="field"><span class="field__label">Показать неделю до даты</span>
        <input type="date" id="server-history-day" value="${E(week)}" max="${E(newest)}"></label>
      <div id="server-schedule-history" aria-live="polite"></div>
      <div class="detail-actions"><button class="btn btn--ghost" type="button" data-action="schedule-history-earlier">Раньше</button>
        ${week < newest ? '<button class="btn btn--ghost" type="button" data-action="schedule-history-later">Позже</button>' : ''}</div>`);
    const result = $('#server-schedule-history');
    void readInto(result, async ({ profile, signal }) => {
      const page = await api.schedule.intakes(profile, first, week, signal);
      await api.verifyProfile(profile, signal);
      return page;
    }, ({ items }) => {
      known = new Map(items.map((dose) => [dose.id, dose]));
      const days = [...new Set(items.map((dose) => dose.local_day))].sort().reverse();
      result.innerHTML = days.map((day) => `<h3>${E(fmtShortDate(day))}</h3><div class="doses">${items
        .filter((dose) => dose.local_day === day).map((dose, index) => doseCard(dose, index)).join('')}</div>`).join('')
        || '<p class="form-hint">За эти дни приёмов нет.</p>';
    });
  }

  /** The screen was drawn before midnight or before a change on another device: show it again instead of acting. */
  function outdatedQuestion({ day, seen }, plan, slot, again) {
    const passed = day && day !== plan.today;
    if (!passed && (!seen || seen === seenState(plan, slot))) return false;
    again();
    ui.toast(passed ? 'Начался новый день. Проверьте дату и подтвердите ещё раз.'
      : 'План изменился. Проверьте данные и подтвердите ещё раз.');
    return true;
  }

  /** Runs with the current plan, or says that it is gone. */
  function withPlan(id, act) {
    const plan = planOf(id);
    if (plan) act(plan);
    else ui.toast(PLAN_GONE);
  }

  /** The buttons of a dose opened before midnight act only after its date was shown again. */
  function withDose(id, act) {
    const dose = doseOf(id);
    if (!dose) return;
    if (dayPassed(dose)) {
      openDose(id);
      ui.toast(`Начался новый день. Это приём за ${fmtShortDate(dose.local_day)}. Нажмите ещё раз, если всё верно.`);
    } else act(dose);
  }

  function undo(dose, returned = false) {
    void submitCommand({ kind: 'intake.undo', entity_id: dose.id, base_version: seenVersion(dose),
      ...(returned ? { medicine_returned: true } : {}) });
  }

  /** The stock was decreased by hand before the dose was marked, so only the user knows where the medicine is. */
  function askUndo(dose) {
    ui.openSheet(`${ui.sheetHead('Отменить отметку', `${E(dose.display_name)} · ${E(fmtShortDate(dose.local_day))} · ${E(dose.local_time)}`)}
      <p class="sheet__note">Эта доза засчитана вместо ручного списания (${E(dose.replaced_debit)} ${E(unitOf(dose.unit))}).
        Отмена отметки сама по себе не возвращает лекарство в аптечку. Где оно сейчас?</p>
      <div class="detail-actions">
        <button class="btn btn--primary" type="button" data-action="schedule-undo-keep" data-id="${E(dose.id)}">Лекарства нет: вернуть ручное списание</button>
        <button class="btn btn--ghost" type="button" data-action="schedule-undo-returned" data-id="${E(dose.id)}">Лекарство в аптечке: увеличить остаток</button>
        <button class="btn btn--ghost" type="button" data-action="schedule-dose" data-id="${E(dose.id)}">Назад</button></div>`);
  }

  /** The buttons of a card act only on the plan that the card shows. */
  const fromCard = (data, act) => withPlan(data.id, (plan) => { if (!outdatedQuestion(data, plan, plan, () => openPlan(plan))) act(plan); });
  const timesNote = (plan) => `<p class="sheet__note">Времена приёма в плане: ${E(currentSlots(plan).map((slot) => slotLabel(plan, slot)).join(', ') || 'нет')}.</p>`;

  function askSlotEnd(plan, slot) {
    const done = schedule().doses.some((dose) => dose.slot_id === slot.id && ['taken', 'counted_before'].includes(dose.state));
    const added = done && schedule().doses.find((dose) => dose.item_id === plan.item_id && dose.slot_id !== slot.id && dose.state === 'unmarked' &&
      plan.slots.some((row) => row.id === dose.slot_id && row.added_on === plan.today));
    confirmSheet(`Убрать время ${E(slot.local_time)}`, `<p class="sheet__note">${untouched(plan, slot)
      ? 'По этому времени нет отметок, поэтому оно будет удалено.' : `Последний день: ${E(fmtShortDate(lastDay(plan, slot)))}. История приёмов сохранится.`}</p>
      ${timesNote(plan)}
      ${added ? `<p class="sheet__note" role="alert">Время ${E(added.local_time)} действует с сегодняшнего дня и ещё не отмечено, а доза в ${E(slot.local_time)} уже принята.
        Вы перенесли время? Тогда не принимайте лекарство второй раз: уберите ${E(added.local_time)} и добавьте его с завтра.
        Если это отдельный приём, ничего менять не нужно.</p>` : ''}`,
    'schedule-slot-end-confirm', slot.id, 'Убрать время', plan.id);
  }

  function askEnd(plan) {
    confirmSheet('Завершить план', `<p class="sheet__note">${untouched(plan)
      ? 'По этому плану нет отметок, поэтому он будет удалён.' : `Последний день: ${E(fmtShortDate(lastDay(plan)))}. История приёмов сохранится.`}
      Остаток не изменится.</p>${timesNote(plan)}`, 'schedule-end-confirm', plan.id, 'Завершить план');
  }

  function askShare(plan) {
    confirmSheet('Показать план участникам', `<p class="sheet__note">Участники этой аптечки увидят
      план, дозу и всю историю приёмов, включая прошлую. Скрыть план можно, но увиденное останется известным.
      Личные лекарства лучше хранить в личной аптечке.</p>${timesNote(plan)}`, 'schedule-share-confirm', plan.id, 'Показать план и историю');
  }

  const actions = {
    'schedule-dose': ({ id }) => openDose(id),
    'schedule-reload': () => ui.toast('Расписание актуально.'),
    'schedule-debits': () => { const dose = opened && doseOf(opened.id); if (dose) void loadDebits(dose); },
    'schedule-miss': ({ id }) => withDose(id, (dose) => mark(dose, { kind: 'intake.miss' })),
    'schedule-undo': ({ id }) => withDose(id, (dose) => positive(dose.replaced_debit) ? askUndo(dose) : undo(dose)),
    'schedule-undo-keep': ({ id }) => withDose(id, (dose) => undo(dose)),
    'schedule-undo-returned': ({ id }) => withDose(id, (dose) => undo(dose, true)),
    'schedule-new': ({ item }) => openPlanForm({ itemId: item }),
    'schedule-plans': openPlans,
    'schedule-plan': ({ id }) => withPlan(id, openPlan),
    'schedule-dose-change': (data) => fromCard(data, (plan) => openPlanForm({ replaces: plan.id })),
    'schedule-time-add': () => {
      const box = $('#server-plan-times');
      if (box.children.length < 24) box.insertAdjacentHTML('beforeend', timeField('20:00'));
      showExtra(box.closest('form'));
    },
    'schedule-time-remove': (_data, element) => {
      const row = element.closest('[data-time-row]');
      const form = row.closest('form');
      if (row.parentElement.children.length > 1) row.remove();
      showExtra(form);
    },
    'schedule-slot-end': (data) => withPlan(data.plan, (plan) => {
      const slot = plan.slots.find((row) => row.id === data.id);
      if (!slot) ui.toast('Этого времени в плане уже нет.');
      else if (!outdatedQuestion(data, plan, slot, () => openPlan(plan))) askSlotEnd(plan, slot);
    }),
    'schedule-slot-end-confirm': (data) => withPlan(data.plan, (plan) => {
      const slot = plan.slots.find((row) => row.id === data.id);
      if (!slot) {
        ui.toast('Этого времени в плане уже нет.');
        return;
      }
      if (outdatedQuestion(data, plan, slot, () => askSlotEnd(plan, slot))) return;
      void submitCommand({ kind: 'slot.end', entity_id: slot.id, base_version: slot.version, plan_version: plan.version, last_day: lastDay(plan, slot) });
    }),
    'schedule-end': (data) => fromCard(data, askEnd),
    'schedule-end-confirm': (data) => withPlan(data.id, (plan) => {
      if (outdatedQuestion(data, plan, plan, () => askEnd(plan))) return;
      void submitCommand({ kind: 'plan.end', entity_id: plan.id, base_version: plan.version, last_day: lastDay(plan) });
    }),
    'schedule-share': (data) => fromCard(data, askShare),
    'schedule-share-confirm': (data) => withPlan(data.id, (plan) => {
      if (!outdatedQuestion(data, plan, plan, () => askShare(plan))) share(plan, 'family');
    }),
    'schedule-hide': (data) => fromCard(data, (plan) => share(plan, 'private')),
    'schedule-history': () => openHistory(),
    'schedule-history-earlier': () => openHistory(shift(week, -7)),
    'schedule-history-later': () => openHistory(shift(week, 7))
  };

  function share(plan, visibility) {
    void submitCommand({ kind: 'plan.share', entity_id: plan.id, base_version: plan.version, visibility });
  }

  function addTime(form) {
    const plan = planOf(form.dataset.plan);
    const { time, start, extra } = form.elements;
    const error = form.querySelector('.form-error');
    if (!plan) {
      error.textContent = PLAN_GONE;
      return;
    }
    if (form.dataset.version && Number(form.dataset.version) !== plan.version) {
      // The new time was chosen beside other times: show the current ones and keep what was typed.
      openPlan(plan);
      const again = $('#server-slot-form');
      if (!again) return;
      again.elements.time.value = time.value;
      if (start.value >= plan.today) again.elements.start.value = start.value;
      showExtra(again);
      again.querySelector('.form-error').textContent = 'План изменился. Проверьте времена и отправьте ещё раз.';
      return;
    }
    const passed = firstDayPassed(form, plan.today);
    const additional = needsExtra(form);
    if (passed) {
      error.textContent = passed;
      showExtra(form);
    } else if (!validDate(start.value) || start.value < plan.starts_on) error.textContent = 'Проверьте первый день.';
    else if (additional && !extra.checked) error.textContent = EXTRA;
    else void submitCommand({ kind: 'slot.add', entity_id: api.newId(), plan_id: plan.id, local_time: time.value,
      starts_on: start.value, ...(form.dataset.version ? { plan_version: plan.version } : {}),
      ...(additional ? { additional_dose: true } : {}) }, error, false, askExtra(form));
  }

  const READING = new Set(['schedule-reload', 'schedule-dose', 'schedule-plans', 'schedule-plan', 'schedule-history', 'schedule-history-earlier', 'schedule-history-later']);

  // These only change the form that is open, so they work at midnight and without a connection.
  const EDITING = new Set(['schedule-time-add', 'schedule-time-remove', 'schedule-debits']);

  /** What this user has already taken today: a second decrease by hand may be the same dose. */
  function takenNote(itemId) {
    const taken = enabled() ? schedule().doses.filter((dose) => dose.own !== false && dose.item_id === itemId && dose.state === 'taken') : [];
    return taken.length ? `Сегодня уже списан ваш приём: ${taken.map((dose) => `${dose.local_time} — ${dose.quantity} ${unitOf(dose.unit)}`).join(', ')}.
      Списывайте вручную, только если это другой расход.` : '';
  }

  return {
    renderToday, writable, rollover, takenNote,
    get state() { return schedule()?.state; },
    get visible() { return ['on', 'read_only', 'error'].includes(schedule()?.state); },
    clear() { known = new Map(); week = opened = updating = null; failures = nextTry = 0; },
    action(name, data, element) {
      if (!Object.hasOwn(actions, name)) return false;
      const run = () => { if (READING.has(name) ? enabled() : writable()) actions[name](data, element); };
      if (EDITING.has(name) || !outdated()) run();
      else void update().then((done) => {
        if (!done) {
          // Reading what is already here is harmless; a change needs the current day of the server.
          if (READING.has(name) && name !== 'schedule-reload') run();
          else ui.toast('Нет связи с сервером. Изменения не отправлены, повторите позже.');
          // These show the date again before anything is sent.
        } else if (READING.has(name) || data.day || (opened && data.id === opened.id)) run();
        else ui.toast('Расписание обновлено. Проверьте день и повторите действие.');
      });
      return true;
    },
    submit(form) {
      const handler = { 'server-dose-form': take, 'server-plan-form': savePlan, 'server-slot-form': addTime }[form.id];
      if (!handler) return false;
      const error = form.querySelector('.form-error');
      const run = () => {
        if (writable()) handler(form);
        else error.textContent = enabled() ? scheduleMessages.schedule_read_only
          : 'Серверное расписание выключено. Изменения не отправлены.';
      };
      if (!outdated()) run();
      else void update().then((done) => {
        if (form.isConnected === false) return;
        if (done || !enabled()) run();
        else error.textContent = OFFLINE;
      });
      return true;
    },
    change(element) {
      if (element.id === 'server-history-day') {
        if (enabled() && validDate(element.value)) openHistory(element.value);
        return true;
      }
      if (element.dataset?.debit) {
        const dose = opened && doseOf(opened.id);
        if (dose) renderBatches(dose);
        return true;
      }
      const form = element.closest?.('#server-plan-form, #server-slot-form');
      if (form) {
        if (element.name === 'medicine') {
          delete form.dataset.extra;
          form.elements.start.value = firstDay(element.value);
        }
        showExtra(form);
        return true;
      }
      if (element.id !== 'server-dose-batch') return false;
      // The batch may have been corrected since the list was drawn, so what the list shows is what counts.
      const option = element.selectedOptions[0];
      const med = session()?.user.meds.find((row) => row.id === option?.value);
      if (opened) showExpired($('#server-dose-form'), option?.dataset.expired === '1' ? { ...med, id: option.value, exp: option.dataset.exp } : null);
      return true;
    }
  };
}
