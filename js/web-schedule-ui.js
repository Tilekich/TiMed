import { stockAmount } from './inventory-data.js';
import { dateKey, escapeHtml as E, fmtShortDate, plural, validDate } from './utils.js';
import { expiryLabel } from './expiry-label.js';

export const scheduleMessages = {
  schedule_unavailable: 'Серверное расписание сейчас выключено. Проверьте результат команды без повтора.',
  schedule_read_only: 'Расписание сейчас доступно только для чтения. Проверьте результат команды без повтора.',
  dose_marked_today: 'Сегодняшняя доза этого лекарства уже отмечена. Начните новое время с завтра или подтвердите дополнительный приём.',
  expired_batch: 'Срок этой партии истёк. Подтвердите её использование или выберите другую.',
  batch_archived: 'Отменить отметку нельзя: партия уже в архиве.',
  already_counted: 'Эта доза учтена до переноса. Повторное списание заблокировано.',
  time_in_use: 'У этого лекарства уже есть приём на выбранное время.',
  plan_has_marks: 'После выбранного дня уже есть отметки. Завершите план более поздним днём.',
  invalid_transition: 'Отметка уже изменилась. Список обновлён.',
  schedule_limit: 'Достигнут предел: 50 действующих времён приёма.',
  day_outside_plan: 'Этот день не входит в план.',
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
export function orderBatches(meds, dose) {
  const expired = (row) => Boolean(row.exp) && row.exp < dose.local_day;
  return meds.filter((row) => row.itemId === dose.item_id && enough(row.qty, dose.quantity))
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
      state: mode === 'read_only' ? 'read_only' : 'on', plans,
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

export function createScheduleUI({ api, ui, session, submitCommand, readInto, reload }) {
  const $ = (selector) => document.querySelector(selector);
  const zone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;
  // Doses opened from the history are not part of today's list.
  let known = new Map();
  let week = null;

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

  /** Yesterday's list must not be used to mark doses after midnight. */
  function rollover() {
    if (!dayChanged()) return false;
    ui.closeSheet();
    reload();
    return true;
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
    const batches = orderBatches(session().user.meds, dose);
    const canMark = dose.editable && ['unmarked', 'missed'].includes(dose.state);
    const plan = planOf(dose.plan_id);
    const sameZone = (plan?.zone ?? null) === zone();
    const debited = dose.local_day === plan?.today && positive(plan.debited_today) ? plan.debited_today : '';
    ui.openSheet(`
      ${ui.sheetHead(dose.display_name, `${E(fmtShortDate(dose.local_day))} · ${E(dose.local_time)} · ${amount(dose)}`)}
      <p class="sheet__note" role="status">Состояние: <b>${stateOf(dose)}</b>.
        ${dose.in_plan === false && dose.state === 'unmarked' ? 'Этот день больше не входит в план.' : ''}
        ${dose.origin ? `${ORIGINS[dose.origin]}${dose.marked_at ? ` · ${E(new Date(dose.marked_at).toLocaleString('ru'))}` : ''}.` : ''}
        ${dose.state === 'counted_before' ? 'Доза уже отражена в перенесённом остатке, поэтому списать её ещё раз нельзя.' : ''}
        ${dose.state === 'unmarked' && dose.in_plan !== false ? 'TiMed не считает неотмеченный приём пропущенным.' : ''}</p>
      ${!canMark ? '' : batches.length ? `
        <form id="server-dose-form" data-id="${E(dose.id)}">
          <label class="field"><span class="field__label">Списать из партии</span><select name="batch" id="server-dose-batch">
            ${batches.map((batch) => `<option value="${E(batch.id)}"${batch.expired ? ' data-expired="1"' : ''}>${E(expiryLabel(batch))} · остаток ${E(batch.qty)} ${E(batch.unit)}${batch.expired ? ' · просрочена' : ''}</option>`).join('')}
          </select></label>
          ${sameZone ? `<label class="field"><span class="field__label">Время приёма (необязательно)</span><input type="time" name="taken"></label>` : ''}
          <label class="sheet__note" id="server-dose-expired"${batches[0].expired ? '' : ' hidden'}>
            <input type="checkbox" name="expired"> Срок партии истёк. Подтверждаю, что принято лекарство из неё</label>
          ${debited ? `<label class="sheet__note"><input type="checkbox" name="separate"> Сегодня уже списано вручную:
            ${E(debited)} ${E(unitOf(dose.unit))}. Подтверждаю, что это не та же самая доза. Если та же, сначала верните
            количество в карточке партии и затем подтвердите, иначе запас уменьшится дважды</label>` : ''}
          <div class="form-error" role="alert"></div>
          <button class="btn btn--primary" type="submit">Отметить как принятое</button>
        </form>` : '<p class="sheet__note">Ни в одной партии нет количества на целую дозу. Пополните запас, чтобы отметить приём.</p>'}
      <div class="detail-actions">
        ${dose.editable && dose.state === 'unmarked' ? `<button class="btn btn--ghost" type="button" data-action="schedule-miss" data-id="${E(dose.id)}">Отметить пропуск</button>` : ''}
        ${dose.editable && ['taken', 'missed'].includes(dose.state) ? `<button class="btn btn--ghost" type="button" data-action="schedule-undo" data-id="${E(dose.id)}">Отменить отметку</button>` : ''}
      </div>
      ${dose.version ? '<h3>Изменения</h3><div id="server-dose-events" aria-live="polite"></div>' : ''}`);
    const events = $('#server-dose-events');
    if (events) void readInto(events, ({ profile, signal }) => api.schedule.events(profile, dose.id, signal), ({ items, next_before: older }) => {
      events.innerHTML = `${older ? `<p class="form-hint">Показаны последние изменения: ${items.length}.</p>` : ''}<ol class="form-hint">${items.map((row) =>
        `<li>${E(new Date(row.recorded_at).toLocaleString('ru'))} — ${row.previous ? `${STATES[row.previous]} → ` : ''}${STATES[row.state]}</li>`).join('')}</ol>`;
    });
  }

  function mark(dose, fields, error) {
    void submitCommand({ entity_id: dose.id, slot_id: dose.slot_id, local_day: dose.local_day,
      base_version: dose.version, ...fields }, error);
  }

  function take(form) {
    const dose = doseOf(form.dataset.id);
    const error = form.querySelector('.form-error');
    const { batch, expired, taken, separate } = form.elements;
    if (!dose) {
      ui.closeSheet();
      ui.toast('Список обновлён. Откройте приём ещё раз.');
      return;
    }
    const isExpired = batch.selectedOptions[0]?.dataset.expired === '1';
    if (isExpired && !expired.checked) {
      error.textContent = 'Подтвердите использование просроченной партии или выберите другую.';
      return;
    }
    if (separate && !separate.checked) {
      error.textContent = 'Проверьте ручное списание: одна доза не должна уменьшить запас дважды.';
      return;
    }
    const at = taken?.value ? new Date(`${dose.local_day}T${taken.value}`) : null;
    if (at && at > new Date()) {
      error.textContent = scheduleMessages.invalid_taken_at;
      return;
    }
    mark(dose, { kind: 'intake.take', batch_id: batch.value, confirm_expired: isExpired,
      ...(at ? { taken_at: at.toISOString() } : {}) }, error);
  }

  const timeField = (value = '08:00', lead = null) => `<div class="field-row" data-time-row data-lead="${E(lead ?? '')}">
    <label class="field"><span class="field__label">Время</span><input type="time" name="time" value="${E(value)}" required></label>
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
    const kept = new Set(old ? old.slots.map((slot) => slot.local_time) : []);
    return form.elements.start.value <= (old ? old.today : dateKey()) && takenToday(old ? old.item_id : form.elements.medicine.value) &&
      Array.from(form.querySelectorAll('[name="time"]')).some((node) => !kept.has(node.value));
  }

  function openPlanForm({ itemId = '', replaces = null } = {}) {
    const items = session()?.user.items ?? [];
    if (!writable()) return;
    if (!items.length) {
      ui.toast('Сначала добавьте лекарство в аптечку');
      return;
    }
    const old = replaces && planOf(replaces);
    const chosen = old?.item_id ?? (items.some((item) => item.id === itemId) ? itemId : items[0].id);
    const start = old ? [shift(lastDay(old), 1), old.starts_on].sort().at(-1) : firstDay(chosen);
    const end = old?.ends_on && old.ends_on >= start ? old.ends_on : '';
    const times = old ? old.slots.filter((slot) => !slot.ends_on || slot.ends_on >= start)
      .map((slot) => [slot.local_time, slot.remind_before_min]) : [];
    const shared = old?.visibility === 'family';
    ui.openSheet(`
      ${ui.sheetHead(old ? 'Новая доза' : 'Новый план', old ? `Новая доза действует с ${E(fmtShortDate(start))}` : 'Лекарство, доза и время')}
      <form id="server-plan-form" data-replaces="${E(old?.id ?? '')}">
        <label class="field"><span class="field__label">Лекарство</span><select name="medicine"${old ? ' disabled' : ''}>
          ${items.map((item) => `<option value="${E(item.id)}"${item.id === chosen ? ' selected' : ''}>${E(item.display_name)} · ${E(item.balance)} ${E(unitOf(item.unit))}</option>`).join('')}
        </select></label>
        <label class="field"><span class="field__label">Доза на один приём</span><input name="dose" inputmode="decimal" value="${E(old?.dose ?? '1')}" required></label>
        <div id="server-plan-times">${(times.length ? times : [['08:00']]).map(([time, lead]) => timeField(time, lead)).join('')}</div>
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
    note.hidden = form.id === 'server-plan-form' ? !planNeedsExtra(form) : !slotNeedsExtra(form);
    if (note.hidden) form.elements.extra.checked = false;
  }

  function savePlan(form) {
    const { medicine, dose, start, end, extra } = form.elements;
    const error = form.querySelector('.form-error');
    const old = form.dataset.replaces && planOf(form.dataset.replaces);
    if (form.dataset.replaces && !old) return;
    const rows = Array.from(form.querySelectorAll('[name="time"]'), (node) => [node.value, node.closest('[data-time-row]').dataset.lead]);
    const times = rows.map(([time]) => time);
    try {
      if (!times.length || times.some((time) => !/^([01]\d|2[0-3]):[0-5]\d$/.test(time))) throw new Error('Укажите время приёма.');
      if (new Set(times).size !== times.length) throw new Error('Время приёма повторяется.');
      if (!validDate(start.value) || (end.value && end.value < start.value)) throw new Error('Проверьте первый и последний день.');
      const additional = planNeedsExtra(form);
      if (additional && !extra.checked) throw new Error(EXTRA);
      void submitCommand({
        kind: 'plan.create', entity_id: api.newId(), item_id: old ? old.item_id : medicine.value, dose: stockAmount(dose.value, true),
        starts_on: start.value, ends_on: end.value || null, zone: form.elements.zone?.value ?? old?.zone ?? zone(),
        visibility: old ? old.visibility : 'private',
        slots: rows.map(([time, lead]) => ({ id: api.newId(), local_time: time, ...(lead ? { remind_before_min: Number(lead) } : {}) })),
        ...(additional ? { additional_dose: true } : {}),
        ...(old ? { replaces: { plan_id: old.id, base_version: old.version } } : {})
      }, error);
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

  function openPlan(id) {
    const plan = planOf(id);
    if (!plan) return;
    const shared = plan.visibility === 'family';
    const slots = plan.slots.filter((slot) => !slot.ends_on || slot.ends_on >= plan.today);
    const start = slotStart(plan);
    ui.openSheet(`
      ${ui.sheetHead(plan.display_name, `${E(plan.dose)} ${E(unitOf(plan.unit))} · с ${E(fmtShortDate(plan.starts_on))}${plan.ends_on ? ` по ${E(fmtShortDate(plan.ends_on))}` : ''}`)}
      <div class="rem-list">${slots.map((slot) => `<span class="rem">${E(slot.local_time)}${slot.ends_on && slot.ends_on !== plan.ends_on ? ` · до ${E(fmtShortDate(slot.ends_on))}` : plan.editable && slots.length > 1 ? `
        <button type="button" data-action="schedule-slot-end" data-id="${E(slot.id)}" data-plan="${E(plan.id)}" aria-label="Убрать время ${E(slot.local_time)}">${ui.icon('x')}</button>` : ''}</span>`).join('')}</div>
      <p class="form-hint">Часовой пояс плана: ${E(plan.zone)}. ${shared ? 'План виден участникам аптечки.' : 'План виден только вам.'}</p>
      ${plan.editable ? `
        <form id="server-slot-form" data-plan="${E(plan.id)}" class="rem-add">
          <label class="field"><span class="field__label">Добавить время</span><input type="time" name="time" required></label>
          <label class="field"><span class="field__label">Первый день</span><input type="date" name="start" value="${E(start)}" min="${E(plan.starts_on)}" required></label>
          ${start > plan.today && takenToday(plan.item_id) ? `<p class="form-hint">Сегодняшняя доза уже отмечена, поэтому новое время предложено с завтра.</p>` : ''}
          ${extraField('server-slot-extra', !(start <= plan.today && takenToday(plan.item_id)))}
          <button class="btn btn--primary btn--sm" type="submit">${ui.icon('plus')} Добавить</button>
          <div class="form-error" role="alert"></div>
        </form>
        <div class="detail-actions">
          <button class="btn btn--ghost" type="button" data-action="schedule-dose-change" data-id="${E(plan.id)}">Изменить дозу</button>
          <button class="btn btn--ghost" type="button" data-action="${shared ? 'schedule-hide' : 'schedule-share'}" data-id="${E(plan.id)}">${shared ? 'Сделать приватным' : 'Показать участникам'}</button>
          <button class="btn btn--coral" type="button" data-action="schedule-end" data-id="${E(plan.id)}">Завершить план</button>
        </div>` : ''}`);
  }

  function confirmSheet(title, text, action, id, label, back = id) {
    ui.openSheet(`${ui.sheetHead(title)}${text}
      <div class="detail-actions"><button class="btn btn--primary" type="button" data-action="${action}" data-id="${E(id)}" data-plan="${E(back)}">${label}</button>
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

  const actions = {
    'schedule-dose': ({ id }) => openDose(id),
    'schedule-miss': ({ id }) => { const dose = doseOf(id); if (dose) mark(dose, { kind: 'intake.miss' }); },
    'schedule-undo': ({ id }) => {
      const dose = doseOf(id);
      if (dose) void submitCommand({ kind: 'intake.undo', entity_id: dose.id, base_version: dose.version });
    },
    'schedule-new': ({ item }) => openPlanForm({ itemId: item }),
    'schedule-plans': openPlans,
    'schedule-plan': ({ id }) => openPlan(id),
    'schedule-dose-change': ({ id }) => openPlanForm({ replaces: id }),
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
    'schedule-slot-end': ({ id, plan: planId }) => {
      const plan = planOf(planId);
      const slot = plan?.slots.find((row) => row.id === id);
      if (!slot) return;
      const done = schedule().doses.some((dose) => dose.slot_id === id && ['taken', 'counted_before'].includes(dose.state));
      const added = done && schedule().doses.find((dose) => dose.item_id === plan.item_id && dose.slot_id !== id && dose.state === 'unmarked' &&
        plan.slots.some((row) => row.id === dose.slot_id && row.starts_on === plan.today));
      confirmSheet(`Убрать время ${E(slot.local_time)}`, `<p class="sheet__note">${untouched(plan, slot)
        ? 'По этому времени нет отметок, поэтому оно будет удалено.' : `Последний день: ${E(fmtShortDate(lastDay(plan, slot)))}. История приёмов сохранится.`}</p>
        ${added ? `<p class="sheet__note" role="alert">Сегодня остаётся неотмеченный приём в ${E(added.local_time)}, хотя доза уже принята в ${E(slot.local_time)}.
          Если вы только перенесли время, не принимайте лекарство второй раз: уберите ${E(added.local_time)} и добавьте его с завтра.</p>` : ''}`,
      'schedule-slot-end-confirm', id, 'Убрать время', plan.id);
    },
    'schedule-slot-end-confirm': ({ id, plan: planId }) => {
      const plan = planOf(planId);
      const slot = plan?.slots.find((row) => row.id === id);
      if (slot) void submitCommand({ kind: 'slot.end', entity_id: id, base_version: slot.version, last_day: lastDay(plan, slot) });
    },
    'schedule-end': ({ id }) => {
      const plan = planOf(id);
      if (plan) confirmSheet('Завершить план', `<p class="sheet__note">${untouched(plan)
        ? 'По этому плану нет отметок, поэтому он будет удалён.' : `Последний день: ${E(fmtShortDate(lastDay(plan)))}. История приёмов сохранится.`}
        Остаток не изменится.</p>`, 'schedule-end-confirm', id, 'Завершить план');
    },
    'schedule-end-confirm': ({ id }) => {
      const plan = planOf(id);
      if (plan) void submitCommand({ kind: 'plan.end', entity_id: id, base_version: plan.version, last_day: lastDay(plan) });
    },
    'schedule-share': ({ id }) => confirmSheet('Показать план участникам', `<p class="sheet__note">Участники этой аптечки увидят
      план, дозу и всю историю приёмов, включая прошлую. Скрыть план можно, но увиденное останется известным.
      Личные лекарства лучше хранить в личной аптечке.</p>`, 'schedule-share-confirm', id, 'Показать план и историю'),
    'schedule-share-confirm': ({ id }) => share(id, 'family'),
    'schedule-hide': ({ id }) => share(id, 'private'),
    'schedule-history': () => openHistory(),
    'schedule-history-earlier': () => openHistory(shift(week, -7)),
    'schedule-history-later': () => openHistory(shift(week, 7))
  };

  function share(id, visibility) {
    const plan = planOf(id);
    if (plan) void submitCommand({ kind: 'plan.share', entity_id: id, base_version: plan.version, visibility });
  }

  function addTime(form) {
    const plan = planOf(form.dataset.plan);
    if (!plan) return;
    const { time, start, extra } = form.elements;
    const error = form.querySelector('.form-error');
    const additional = slotNeedsExtra(form);
    if (!validDate(start.value) || start.value < plan.starts_on) error.textContent = 'Проверьте первый день.';
    else if (additional && !extra.checked) error.textContent = EXTRA;
    else void submitCommand({ kind: 'slot.add', entity_id: api.newId(), plan_id: plan.id, local_time: time.value,
      starts_on: start.value, ...(additional ? { additional_dose: true } : {}) }, error);
  }

  const READING = new Set(['schedule-dose', 'schedule-plans', 'schedule-plan', 'schedule-history', 'schedule-history-earlier', 'schedule-history-later']);

  return {
    renderToday, writable, rollover,
    get state() { return schedule()?.state; },
    get visible() { return ['on', 'read_only', 'error'].includes(schedule()?.state); },
    clear() { known = new Map(); week = null; },
    action(name, data, element) {
      if (!Object.hasOwn(actions, name)) return false;
      if (rollover()) ui.toast('Начался новый день. Расписание обновлено.');
      else if (READING.has(name) ? enabled() : writable()) actions[name](data, element);
      return true;
    },
    submit(form) {
      const handler = { 'server-dose-form': take, 'server-plan-form': savePlan, 'server-slot-form': addTime }[form.id];
      if (!handler) return false;
      if (rollover()) ui.toast('Начался новый день. Проверьте расписание и повторите.');
      else if (writable()) handler(form);
      return true;
    },
    change(element) {
      if (element.id === 'server-history-day') {
        if (enabled() && validDate(element.value)) openHistory(element.value);
        return true;
      }
      const form = element.closest?.('#server-plan-form, #server-slot-form');
      if (form) {
        if (element.name === 'medicine') form.elements.start.value = firstDay(element.value);
        showExtra(form);
        return true;
      }
      if (element.id !== 'server-dose-batch') return false;
      $('#server-dose-expired').hidden = element.selectedOptions[0]?.dataset.expired !== '1';
      return true;
    }
  };
}
