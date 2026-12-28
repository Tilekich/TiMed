import { MIGRATION_SOURCES, readMigrationSource, previewProfile, createMigrationBackup, totalsByUnit } from './migration-preview.js';
import { makeLegacyImportPlan } from './legacy-import.js';
import { buildTransfer, countReminders, describeReminders, suggestGroups, unexplainedDebits } from './schedule-transfer.js';
import { dateKey, escapeHtml as E, monthEnd, uid } from './utils.js';

const show = (value, missing = '—') =>
  (typeof value === 'string' && value !== '') || typeof value === 'number' ? E(value) : missing;
const list = (items) => items.length ? `<ol>${items.map((item) => `<li>${item}</li>`).join('')}</ol>` : '<p>Нет записей.</p>';
const section = (title, rows) => `<details class="sheet__note"><summary>${title} · ${rows.length}</summary>${list(rows)}</details>`;
const totals = (rows) => list(rows.map(({ unit, qty }) => `${E(qty)} ${E(unit)}`));

export const migrationEntry = '<button class="btn btn--ghost" type="button" data-action="migration-open">Резервная копия и сверка</button>';

function localReport(report) {
  const issues = (rows) => rows.map(({ path, message }) => `<code>${E(path)}</code> — ${E(message)}`);
  const invalid = new Set(report.errors.map(({ path }) => path));
  const placeNames = new Map();
  for (const place of report.places) {
    if (typeof place?.id === 'string') {
      placeNames.set(place.id, placeNames.has(place.id) ? null : place.name);
    }
  }
  const { purchases, intakes, confirmedBarcodes, fiscalReceipts } = report.archive;
  return `
    <h3>Локальная сверка</h3>
    <p>Мест: ${report.places.length} · партий: ${report.batches.length} · напоминаний: ${report.reminders.length}
      · ошибок: ${report.errors.length} · замечаний: ${report.notes.length}</p>
    <p>Остатки по единицам (${report.countedBatches} из ${report.batches.length} партий с уникальным ID,
      допустимым количеством и известной единицей):</p>${totals(report.totals)}
    ${section('Ошибки', issues(report.errors))}
    ${section('Замечания', issues(report.notes))}
    ${section('Места', report.places.map((place) => show(place?.name ?? place) + ` [${show(place?.id)}]`))}
    ${section('Отдельные партии', report.batches.map((batch, offset) =>
      `${show(batch?.name)} [${show(batch?.id)}] · ${show(batch?.qty)} ${show(batch?.unit)} ·
       место: ${show(placeNames.get(batch?.placeId))} [${show(batch?.placeId)}] ·
       ${typeof batch?.place === 'string' ? `старое имя места: ${show(batch.place)} · ` : ''}
       срок: ${show(batch?.exp, invalid.has(`meds[${offset + 1}].exp`) ? 'некорректное значение' : 'не указан')} ·
       штрихкод: ${show(batch?.barcode)}`))}
    ${section('Напоминания', report.reminders.map((row) =>
      `${show(row?.id)} · партия ${show(row?.medId ?? row?.med)} · ${show(row?.time)} · доза ${show(row?.dose)}`))}
    <h3>Записи для будущего архива</h3>
    ${section('Покупки', purchases.map((row) =>
      `${show(row?.date)} · ${show(row?.name)} · ${show(row?.qty)} ${show(row?.unit)} [${show(row?.id)}]`))}
    ${section('Отметки приёма', intakes.map((row) =>
      `${show(row?.date)} · ${show(row?.time)} · доза ${show(row?.qty)} [${show(row?.id)}]`))}
    ${section('Привязки штрихкодов', confirmedBarcodes.map((row) => `${show(row?.barcode)} · ${show(row?.name)}`))}
    ${section('Отпечатки чеков', fiscalReceipts.map((_, index) => `Чек №${index + 1}`))}
  `;
}

function serverReport(inventory) {
  return `<h3>Состояние выбранной серверной аптечки</h3>
    <p>Мест: ${inventory.places.length} · позиций: ${inventory.items.length} · партий: ${inventory.meds.length}</p>
    <p>Серверные остатки по единицам:</p>
    ${totals(totalsByUnit(inventory.meds, (row) => `${row.unit} (${row.unitCode})`))}
    <p>Сводки показаны отдельно. Партии и места автоматически не сопоставляются.</p>`;
}

const precisionFields = (report) => report.batches.map((row, offset) => row.exp && !row.expiryPrecision ? `
      <label class="field"><span class="field__label">Точность срока партии №${offset + 1}: ${show(row.name)} · ${show(row.exp)}</span>
        <select data-legacy-precision="${offset}"><option value="">Выберите точность</option><option value="day">День</option>
          ${monthEnd(row.exp.slice(0, 7)) === row.exp ? '<option value="month">Месяц</option>' : ''}
        </select>
      </label>` : '').join('');

function transferOptions(report) {
  if (!report.reminders.length) return '<p class="sheet__note">В этом профиле нет напоминаний для переноса.</p>';
  return `<h3>Перенос расписания</h3>
    <p class="sheet__note">Напоминания этого профиля можно перенести в серверное расписание. Для проверки сервер получит
      те же данные, что и при импорте. Укажите ту же точность сроков. Остатки и локальные записи не изменятся.</p>
    ${precisionFields(report)}
    <label class="sheet__note"><input id="legacy-consent" type="checkbox"> Согласен отправить выбранные данные для серверной проверки</label>
    <button class="btn btn--ghost" type="button" data-action="schedule-move-prepare">Подготовить перенос расписания</button>
    <div id="legacy-prepared"></div>`;
}

const clock = (value) => {
  const at = new Date(value);
  return Number.isNaN(at.getTime()) ? '' : at.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
};

function transferForm({ entries, groups, debits, taken, zone, today }) {
  const past = entries.filter((entry) => entry.status === 'ready').reduce((sum, entry) => sum + entry.past, 0);
  const failed = entries.filter((entry) => entry.status === 'error');
  return `<p>Первый день серверного расписания: ${E(today)} (${E(zone)}).</p>
    ${groups.map((group, index) => `<fieldset class="transfer-group"><legend>${E(group.name)} · ${E(group.dose)} ${E(group.unit)}</legend>
      ${debitNote(group, groups.findIndex((row) => row.entries[0].medId === group.entries[0].medId) === index, debits)}
      ${takenNote(group, taken, today)}
      ${group.entries.map((entry) => `<div class="transfer-row">
        <label><input type="checkbox" data-transfer-id="${E(entry.id)}" checked> ${E(entry.time)}</label>
        ${entry.later ? `<span class="form-hint">Отметок с будущей датой: ${entry.later}. Они не переносятся и останутся локально.
          В эти дни приём можно будет отметить ещё раз, и остаток уменьшится.</span>` : ''}
        ${entry.markedToday ? '<span class="form-hint">Сегодня уже отмечено: второй раз не спишется.</span>' : `
          <label class="field"><span class="field__label">Сегодня в ${E(entry.time)}</span><select data-transfer-today="${E(entry.id)}">
            <option value="">Выберите</option><option value="open">Ещё не принято</option>
            <option value="counted">Принято, остаток уже уменьшен</option>
            <option value="owed">Принято, остаток ещё не уменьшен</option></select></label>`}
      </div>`).join('')}
      ${group.entries.length > 1 ? `<label class="form-hint"><input type="checkbox" data-transfer-split="${index}"> Отдельный план для каждого времени</label>` : ''}
    </fieldset>`).join('')}
    ${failed.length ? section('Перенести нельзя', failed.map((entry) =>
      `${E(entry.name)} · ${E(entry.time)} — ${E(entry.reason)}`)) : ''}
    ${groups.length ? `<p class="sheet__note">«Остаток уже уменьшен» относится и к списанию до импорта, и к ручному списанию
        на сервере после него. Такая доза больше не спишется. Если остаток ещё не уменьшен, после переноса отметьте приём в TiMed.</p>
      <p class="sheet__note">Каждое напоминание переносится один раз. Отметки, которые вы не выберете сейчас, перенести позже нельзя.</p>
      <label class="field"><span class="field__label">Прошлые отметки (${past})</span><select id="transfer-history">
        <option value="">Выберите</option><option value="all">Перенести все доступные отметки</option>
        <option value="transition_day">Только обязательные за сегодня</option></select></label>
      <label class="sheet__note"><input id="transfer-consent" type="checkbox"> Согласен хранить выбранные отметки на сервере,
        пока существует аккаунт. Они хранятся отдельно от закрытого архива и не удаляются вместе с ним.</label>
      <p id="transfer-counts" role="status"></p>
      <button class="btn btn--primary" type="button" data-action="schedule-move-apply">Перенести расписание</button>
      <p id="transfer-error" class="form-error" role="alert"></p>` : ''}`;
}

/** A dose already marked in a server plan of the same medicine may be the one this reminder asks for. */
function takenNote(group, taken, today) {
  const rows = taken.filter((row) => row.med_id === group.entries[0].medId);
  return rows.length ? `<p class="sheet__note">Сегодня в серверном расписании уже принято: ${rows.map((row) =>
    `${E(row.time)}${row.local_day && row.local_day !== today ? ` (${E(row.local_day)})` : ''} — ${E(row.quantity)} ${E(group.unit)}`).join('; ')}. Если напоминание ниже — та же доза, выберите для него
      «Принято, остаток уже уменьшен».</p>` : '';
}

function debitNote(group, first, debits) {
  const { medId } = group.entries[0];
  const rows = debits.filter((debit) => debit.med_id === medId);
  if (!first || !rows.length) return '';
  return `<p class="sheet__note">Сегодня на сервере списано вручную: ${rows.map((row) =>
    `${E(clock(row.occurred_at))} — ${E(row.quantity)} ${E(group.unit)}`).join('; ')}. Если это сегодняшний приём, выберите для него
      «Принято, остаток уже уменьшен», иначе доза может списаться дважды.</p>
    <label class="sheet__note" data-transfer-puzzle="${E(medId)}" hidden><input type="checkbox" data-transfer-separate="${E(medId)}">
      Это списание не связано с приёмами из этого списка</label>`;
}

const countsText = ({ total, moving, declined, moved, errors }) =>
  `Всего напоминаний: ${total}. Переносим: ${moving}, не выбрано: ${declined}, перенесено раньше: ${moved}, с ошибкой: ${errors}.`;

const SENT_KEY = 'timed.schedule.transfer.v1';
const APPLIED_EARLIER = 'Прежний перенос уже выполнен сервером.';
const transferErrors = {
  schedule_unavailable: 'Расписание на сервере выключено. Результат переноса не подтверждён. Проверьте его позже: повтор безопасен.',
  schedule_read_only: 'Расписание доступно только для чтения. Результат переноса не подтверждён. Проверьте его позже: повтор безопасен.',
  command_not_applied: 'Этот перенос не был выполнен и больше не применится. Нажмите «Перенести расписание» ещё раз.',
  legacy_cutover_required: 'Переносить расписание может только браузер, подтвердивший переключение.',
  cutover_plan_changed: 'Профиль или точность сроков не совпадают с импортом. Проверьте выбор.',
  transition_day_changed: 'Начался новый день. Подготовьте перенос заново.',
  already_transferred: 'Часть напоминаний уже перенесена. Подготовьте перенос заново.',
  time_in_use: 'У лекарства уже есть приём на это время в серверном расписании.',
  schedule_limit: 'Больше 50 действующих времён приёма создать нельзя.',
  item_unavailable: 'Лекарство больше не найдено в серверной аптечке.',
  manual_debits_changed: 'После подготовки на сервере появилось новое ручное списание. Ничего не перенесено, проверьте ответы заново.',
  marks_changed: 'После подготовки на сервере изменилась отметка о сегодняшнем приёме. Ничего не перенесено, проверьте ответы заново.',
  unknown_zone: 'Часовой пояс устройства не распознан сервером.',
  invalid_plan: 'Сервер отклонил состав переноса. Подготовьте его заново.'
};

// Only a recorded refusal proves that nothing has moved.
const refused = (error) => error.status === 422 || (error.status === 409 &&
  !['schedule_unavailable', 'schedule_read_only', 'legacy_cutover_required'].includes(error.reason));

const RESOLVE = `<div id="transfer-unresolved"><p class="sheet__note">Результат отправленного ранее переноса не подтверждён.</p>
  <button class="btn btn--ghost" type="button" data-action="schedule-move-resolve">Проверить результат переноса</button></div>`;

function importOptions(report, cutover, schedule, unresolved) {
  if (report.errors.length) return '<p class="sheet__note">Импорт недоступен, пока есть ошибки локальной сверки.</p>';
  if (cutover?.state === 'active' && schedule === 'on') return (unresolved ? RESOLVE : '') + transferOptions(report);
  if (cutover?.state === 'active' || cutover?.state === 'read_only') {
    return `${cutover.state === 'active' && unresolved ? RESOLVE : ''}
      ${schedule === 'read_only' ? '<p class="sheet__note">Расписание доступно только для чтения, перенос временно закрыт.</p>' : ''}
      <p class="sheet__note">Здесь можно просмотреть локальный источник. Его ключи не перезаписываются.</p>`;
  }
  const reviewing = cutover?.state === 'required';
  return `
    <h3>${reviewing ? 'Финальная сверка перед переключением' : 'Импорт в пустую личную аптечку'}</h3>
    <p class="sheet__note">После согласия сервер получит проверяемые поля выбранного профиля. История попадёт
      ${reviewing ? 'в отчёт только в виде счётчиков; данные записи не будут перенесены повторно.' :
        'в закрытый архив; напоминания останутся локально.'}</p>
    ${precisionFields(report)}
    <label class="sheet__note"><input id="legacy-consent" type="checkbox"> Согласен отправить выбранные данные для серверной проверки</label>
    <button class="btn btn--ghost" type="button" data-action="${reviewing ? 'cutover-review' : 'legacy-preview'}">
      ${reviewing ? 'Выполнить построчную сверку' : 'Проверить план импорта'}</button>
    <div id="legacy-prepared"></div>`;
}

function importSummary(summary) {
  const historyCount = Object.values(summary.archive).reduce((count, entries) => count + entries, 0);
  return `<p>Мест: ${E(summary.places)} · партий: ${E(summary.batches)} · начальных движений: ${E(summary.opening_movements)} ·
    записей архива: ${E(historyCount)} · напоминаний останется локально: ${E(summary.reminders_left_local)}</p>
    ${totals(Object.entries(summary.totals).map(([unit, qty]) => ({ unit, qty })))}`;
}

const importErrors = {
  legacy_import_unavailable: 'Импорт недоступен на этом сервере.',
  legacy_import_busy: 'Все операции импорта заняты. Повторите запрос позже.',
  body_read_timeout: 'Передача данных заняла слишком много времени. Повторите запрос.',
  cabinet_not_empty: 'Целевая аптечка уже содержит данные. Импорт в неё недоступен.',
  archive_policy_required: 'Срок хранения архива не настроен. Данные не импортированы.',
  already_imported: 'Импорт для этого аккаунта уже выполнен. Проверьте квитанцию.',
  invalid_plan: 'Сервер отклонил состав плана. Проверьте обязательные данные и их формат.',
  payload_too_large: 'Размер плана превышает ограничение сервера.',
  confirmation_changed: 'Источник, данные или цель изменились. Проверьте план заново.',
  confirmation_expired: 'Подтверждение устарело. Проверьте план заново.',
  import_not_found: 'Квитанция по этой аптечке не найдена.',
  history_not_found: 'Архив удалён, отсутствует или срок хранения истёк.',
  pending_inventory_command: 'Сначала проверьте ранее отправленную команду в разделе «Аптечка».'
};

const cutoverErrors = {
  unmanaged_cutover_origin: 'Это окружение не гарантирует блокировку старых клиентов. Переключение недоступно.',
  cutover_plan_changed: 'Профиль, снимок или выбор точности не совпадает с подтверждённым импортом. Переключение запрещено.',
  cutover_review_changed: 'Аптечка или сеанс изменились, либо сверка устарела. Выполните сверку заново.',
  cutover_already_active: 'Переключение уже подтверждено. Перечитайте состояние аптечки.',
  cutover_pending_command: 'Есть незавершённая команда. Проверьте её состояние.',
  pending_inventory_command: importErrors.pending_inventory_command
};

function finalReport(result, report) {
  const fields = {
    missing: 'запись отсутствует', extra: 'лишние записи', count: 'не совпадает количество',
    name: 'название', item_id: 'позиция', place_id: 'место хранения', display_name: 'название',
    unit: 'единица', item_unit: 'единица позиции', item_name: 'название позиции', local_barcode: 'штрихкод',
    expires_on: 'дата срока', expiry_precision: 'точность срока', expiry_origin: 'происхождение срока',
    opening_count: 'число начальных движений', opening_qty: 'начальный остаток',
    opening_commands: 'идентификатор начальной команды', balance: 'текущий остаток'
  };
  const names = { places: 'Места', batches: 'Партии', items: 'Позиции' };
  return `<h3>Итоговая сверка</h3>${importSummary(result.summary)}
    ${section('Расхождения', result.issues.map(({ entity, index, field }) =>
      `${E(names[entity])}${index === null ? '' : ` №${E(index)}`} — ${E(fields[field] ?? field)}`))}
    ${section('Движения после импорта', result.later.map((row) =>
      `Партия №${E(row.index)} · начальный остаток ${E(row.opening)} · движений ${E(row.count)} ·
       изменение ${E(row.delta)} · текущий остаток ${E(row.balance)}`))}
    ${section('Оставлены локально: напоминания', report.reminders.map((row) => show(row?.id)))}
    <p>Активные чеки и расписание не переключаются. Архив:
      ${result.history_available ? 'доступен владельцу' : 'не создан, удалён или истёк'}.</p>`;
}

export function createMigrationPreview({
  store, tabStore, openSheet, sheetHead, target, readTarget, importTarget, cutoverTarget, prepareCutover, cutoverComplete,
  scheduleTarget, scheduleMoved, fence
}) {
  const $ = (id) => document.getElementById(id);
  let source;
  let controller;
  let destination;
  let report;
  let prepared;
  let reviewed;
  let moving;
  let sent;  // Outlives the sheet: an unanswered transfer must be settled before another one.

  const scopeOf = (current) => JSON.stringify([current.accountId, current.householdId, current.cabinetId]);

  /** The identifier alone is kept for this tab, so a reload does not lose track of the transfer. */
  function remember(current, commandId) {
    sent = commandId ? { scope: scopeOf(current), commandId } : null;
    if (!sent) $('transfer-unresolved')?.remove();
    try {
      tabStore?.setItem(SENT_KEY, sent ? JSON.stringify(sent) : '');
    } catch {
      // The copy in memory still protects this page.
    }
  }

  function unresolved(current) {
    if (!current) return undefined;
    if (sent === undefined) {
      try {
        sent = JSON.parse(tabStore?.getItem(SENT_KEY) || 'null');
      } catch {
        sent = null;
      }
    }
    return sent?.scope === scopeOf(current) ? sent.commandId : undefined;
  }

  /** Returns true if the earlier transfer has applied; otherwise it never will. */
  async function settleSent(current, signal) {
    const commandId = unresolved(current);
    if (!commandId) return false;
    const result = await scheduleTarget(current, signal, 'resolve', { command_id: commandId });
    if (result.command_id !== commandId || !['applied', 'not_applied'].includes(result.status)) {
      throw new Error('Сервер не подтвердил результат прежнего переноса. Повторите проверку.');
    }
    if (!signal.aborted) remember(current, null);
    return result.status === 'applied';
  }

  const options = () => importOptions(report, target()?.cutover, target()?.schedule, unresolved(destination));

  function clearSource() {
    controller?.abort();
    controller = null;
    source = null;
    report = prepared = reviewed = moving = null;
  }

  function clear() {
    clearSource();
    destination = null;
  }

  function load(message = '') {
    clearSource();
    const profile = $('migration-profile');
    const status = $('migration-status');
    const sourceKey = $('migration-source').value;
    profile.replaceChildren(new Option('Выберите профиль', ''));
    $('migration-output').replaceChildren();
    $('migration-target-output').replaceChildren();
    $('legacy-import-options').replaceChildren();
    $('legacy-import-result').replaceChildren();
    $('migration-target').disabled = true;
    try {
      source = readMigrationSource(store, sourceKey);
      for (const row of source.profiles) profile.add(new Option(row.label, row.index));
      status.textContent = message || (source.profiles.length ? '' : 'В этом источнике нет доступных профилей.');
    } catch (error) {
      status.textContent = error.message;
    }
    profile.disabled = !source?.profiles.length;
    $('migration-preview').disabled = $('migration-backup').disabled = true;
  }

  function revalidate() {
    if (!source?.key) return true;
    try {
      if ($('migration-source').value === source.key && store.getItem(source.key) === source.raw) return true;
    } catch {
      // Denied access is treated as an unreadable snapshot.
    }
    load('Источник изменился или стал недоступен. Выберите профиль и запустите сверку заново.');
    return false;
  }

  function open() {
    const confirmedCabinet = target();
    openSheet(`
      ${sheetHead('Резервная копия и сверка', 'Выберите источник и один профиль на этом устройстве')}
      <label class="field"><span class="field__label">Источник</span>
        <select id="migration-source">${MIGRATION_SOURCES.map(({ key, label }) => `<option value="${key}">${label}</option>`).join('')}</select>
      </label>
      <label class="field"><span class="field__label">Профиль</span><select id="migration-profile"></select></label>
      <p class="sheet__note">Файл содержит личные данные о лекарствах и не зашифрован. Храните его в защищённом месте.</p>
      <div class="sheet__actions">
        <button id="migration-backup" class="btn btn--ghost" type="button" data-action="migration-backup">Скачать копию JSON</button>
        <button id="migration-preview" class="btn btn--primary" type="button" data-action="migration-preview">Проверить локальные данные</button>
      </div>
      <p id="migration-status" class="form-hint" role="status"></p>
      <div id="migration-output" class="migration-report"></div>
      ${confirmedCabinet ? `<p class="sheet__note">Цель: личная аптечка «${E(confirmedCabinet.cabinet)}» · аккаунт «${E(confirmedCabinet.account)}».</p>` : ''}
      <button id="migration-target" class="btn btn--ghost" type="button" data-action="migration-target"${confirmedCabinet ? '' : ' hidden'}>
        Подтвердить цель и сверить только чтением
      </button>
      <div id="migration-target-output" class="migration-report"></div>
      <div id="legacy-import-options"></div>
      ${confirmedCabinet ? `<button class="btn btn--ghost" type="button" data-action="legacy-status">Проверить квитанцию импорта</button>` : ''}
      <div id="legacy-import-result" class="migration-report"></div>
    `);
    destination = confirmedCabinet;
    load();
  }

  function change(element) {
    if (element.id === 'migration-source') load();
    else if (element.id === 'migration-profile') {
      if (!revalidate()) return true;
      controller?.abort();
      report = prepared = reviewed = moving = null;
      $('migration-output').replaceChildren();
      $('migration-target-output').replaceChildren();
      $('legacy-import-options').replaceChildren();
      $('legacy-import-result').replaceChildren();
      $('migration-status').textContent = '';
      $('migration-target').disabled = true;
      $('migration-preview').disabled = $('migration-backup').disabled = element.value === '';
    } else if (element.matches('[data-legacy-precision], #legacy-consent')) {
      controller?.abort();
      prepared = reviewed = moving = null;
      $('legacy-prepared').replaceChildren();
      $('migration-status').textContent = 'Проверьте план после изменения выбора.';
    } else if (element.matches('[data-transfer-id], [data-transfer-today], [data-transfer-split], [data-transfer-separate], #transfer-history, #transfer-consent')) {
      if (moving) {
        moving.body = null;
        showCounts();
      }
    } else return false;
    return true;
  }

  function download(blob) {
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = 'timed-profile-backup-v1.json';
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  async function run(action) {
    if (!source || !revalidate() || $('migration-profile').value === '') return;
    controller?.abort();
    controller = new AbortController();
    const signal = controller.signal;
    const index = Number($('migration-profile').value);
    const status = $('migration-status');
    const output = $('migration-output');
    const targetOutput = $('migration-target-output');
    status.textContent = '';
    try {
      if (action === 'migration-preview') {
        output.replaceChildren();
        targetOutput.replaceChildren();
        $('migration-target').disabled = true;
        report = prepared = reviewed = moving = null;
        $('legacy-import-options').replaceChildren();
        $('legacy-import-result').replaceChildren();
        report = previewProfile(source, index);
        output.innerHTML = localReport(report);
        if (destination) $('legacy-import-options').innerHTML = options();
        status.textContent = 'Локальная сверка завершена.';
        $('migration-target').disabled = !destination;
      } else if (action === 'migration-backup') {
        if (!globalThis.crypto?.subtle) throw new Error('Для проверки копии откройте этот источник по HTTPS или на localhost.');
        status.textContent = 'Проверяем читаемость и целостность копии…';
        const blob = await createMigrationBackup(source, index);
        if (signal.aborted || !revalidate()) return;
        download(blob);
        status.textContent = 'Копия проверена и передана браузеру для скачивания.';
      } else {
        if (!destination || !output.hasChildNodes()) return;
        targetOutput.replaceChildren();
        status.textContent = 'Читаем личную серверную аптечку…';
        const inventory = await readTarget(destination, signal);
        if (signal.aborted || !revalidate()) return;
        targetOutput.innerHTML = serverReport(inventory);
        status.textContent = 'Серверная аптечка прочитана. Данные не отправлялись.';
      }
    } catch (error) {
      if (signal.aborted || !revalidate()) return;
      status.textContent = action === 'migration-target'
        ? 'Не удалось прочитать подтверждённую аптечку. Проверьте сессию и повторите.' : error.message;
    }
  }

  function showReceipt(result) {
    $('legacy-import-result').innerHTML = `<h3>Квитанция импорта</h3>
      <p>№ ${E(result.import_id)}. Исходные данные сохранены.</p>${importSummary(result.summary)}
      <button class="btn btn--ghost" type="button" data-action="legacy-history">Открыть закрытый архив</button>
      <button class="btn btn--ghost" type="button" data-action="legacy-delete-history">Удалить архив истории</button>
      <div id="legacy-history-output"></div>`;
  }

  function showHistory(result) {
    const { purchases, intakes, barcodes, fiscal_receipts } = result.history;
    $('legacy-history-output').innerHTML = `<h3>Закрытый архив</h3>
      <p>Доступен до ${show(result.expires_at)}.</p>
      ${section('Покупки', purchases.map((row) => `${show(row.date)} · ${show(row.name)} · ${show(row.qty)} ${show(row.unit)}`))}
      ${section('Приёмы', intakes.map((row) => `${show(row.date)} · ${show(row.time)} · ${show(row.qty)} [${show(row.med_id)}]`))}
      ${section('Привязки', barcodes.map((row) => `${show(row.barcode)} · ${show(row.name)} · ${show(row.unit)}`))}
      ${section('Отпечатки чеков', fiscal_receipts.map((entry) => show(entry)))}`;
  }

  async function runImport(operation) {
    if (!destination) return;
    const requiresSource = operation === 'preview' || operation === 'commit';
    if (requiresSource && (!revalidate() || !report)) return;
    const status = $('migration-status');
    if (operation === 'preview' && !$('legacy-consent')?.checked) {
      status.textContent = 'Подтвердите согласие на отправку выбранных данных.';
      return;
    }
    if (operation === 'commit' && !prepared) return;
    if (operation === 'delete-history' && !window.confirm('Удалить закрытый архив? Остатки и квитанция сохранятся.')) return;
    controller?.abort();
    controller = new AbortController();
    const signal = controller.signal;
    const current = destination;
    const controls = Array.from(document.querySelectorAll('[data-action^="legacy-"]'));
    controls.forEach((button) => { button.disabled = true; });
    status.textContent = 'Проверяем подтверждённую личную аптечку…';
    try {
      if (operation === 'preview') {
        prepared = null;
        $('legacy-prepared').replaceChildren();
        const precisions = new Map(Array.from(document.querySelectorAll('[data-legacy-precision]'),
          (node) => [Number(node.dataset.legacyPrecision), node.value]));
        const plan = await makeLegacyImportPlan(source, Number($('migration-profile').value), report, precisions);
        if (signal.aborted || !revalidate()) return;
        const result = await importTarget(current, signal, 'preview', plan);
        if (signal.aborted || !revalidate()) return;
        if (typeof result.confirmation !== 'string' || typeof result.import_id !== 'string') {
          throw new Error('Сервер не вернул подтверждение плана.');
        }
        prepared = { importId: result.import_id, submission: { plan, confirmation: result.confirmation } };
        $('legacy-prepared').innerHTML = `<h3>Проверенный план</h3>${importSummary(result.summary)}
          ${result.archive_days === null ? '' : `<p>Срок доступности архива: ${E(result.archive_days)} дн.</p>`}
          <button class="btn btn--primary" type="button" data-action="legacy-commit">Подтвердить импорт</button>`;
        status.textContent = 'План проверен. Для записи данных нужно отдельное подтверждение.';
      } else {
        const result = await importTarget(current, signal, operation, operation === 'commit' ? prepared.submission : undefined);
        if (signal.aborted || (requiresSource && !revalidate())) return;
        if (operation === 'delete-history') {
          $('legacy-history-output')?.replaceChildren();
          status.textContent = 'Запрос на удаление архива выполнен.';
        } else if (operation === 'history') {
          showHistory(result);
          status.textContent = 'Закрытый архив прочитан.';
        } else {
          if (result.status !== 'applied' || typeof result.import_id !== 'string' ||
              (operation === 'commit' && result.import_id !== prepared.importId)) {
            throw new Error('Сервер не подтвердил квитанцию импорта.');
          }
          showReceipt(result);
          if (operation === 'commit') {
            prepared = null;
            $('legacy-import-options').innerHTML = destination && report ? options() : '';
          }
          status.textContent = 'Импорт подтверждён сервером. TiMed не переключал выбранный режим.';
        }
      }
    } catch (error) {
      if (signal.aborted || (requiresSource && !revalidate())) return;
      status.textContent = importErrors[error.reason] || (operation === 'commit'
        ? 'Результат не подтверждён. Проверьте квитанцию или повторите то же подтверждение.'
        : error.status ? 'Не удалось выполнить действие. Проверьте сессию.' : error.message);
    } finally {
      // Cancellation on a selector change can leave the status button in the existing sheet.
      if (controller?.signal === signal || signal.aborted) {
        controls.forEach((button) => { if (button.isConnected) button.disabled = false; });
      }
    }
  }

  async function runCutover(operation) {
    if (!destination || !source || !revalidate() || !report) return;
    const status = $('migration-status');
    const state = target()?.cutover;
    if (state?.state !== 'required' || state.origin !== location.origin) {
      status.textContent = cutoverErrors.unmanaged_cutover_origin;
      return;
    }
    if (operation === 'review' && !$('legacy-consent')?.checked) {
      status.textContent = 'Подтвердите согласие на отправку выбранных данных.';
      return;
    }
    if (operation === 'activate' && !reviewed?.review) return;
    controller?.abort();
    controller = new AbortController();
    const signal = controller.signal;
    const current = destination;
    const snapshot = source;
    const buttons = Array.from(document.querySelectorAll('[data-action^="cutover-"]'));
    buttons.forEach((button) => { button.disabled = true; });
    try {
      if (operation === 'review') {
        reviewed = null;
        $('legacy-prepared').replaceChildren();
        const browserId = fence.newBrowser(current, state.import_id);
        const precisions = new Map(Array.from(document.querySelectorAll('[data-legacy-precision]'),
          (node) => [Number(node.dataset.legacyPrecision), node.value]));
        const plan = await makeLegacyImportPlan(snapshot, Number($('migration-profile').value), report, precisions);
        if (signal.aborted || !revalidate()) return;
        const result = await cutoverTarget(current, signal, 'review', { plan, browser_id: browserId });
        if (signal.aborted || !revalidate()) return;
        reviewed = { ...result, browserId };
        $('legacy-prepared').innerHTML = finalReport(result, report) + (result.review
          ? `<button class="btn btn--primary" type="button" data-action="cutover-activate">Переключить на серверную аптечку</button>` : '');
        status.textContent = result.review ? 'Сверка подтверждена. Запись ещё не переключена.' : 'Переключение заблокировано: есть расхождения.';
      } else {
        const { import_id: importId, browserId, review } = reviewed;
        const unchanged = () => store.getItem(snapshot.key) === snapshot.raw;
        const result = await fence.switchTo(current, importId, browserId, {
          unchanged,
          async prepare() {
            const dispatch = await prepareCutover(current, signal);
            if (signal.aborted || !revalidate()) throw new Error('Сверка больше не действительна.');
            return () => dispatch({ review });
          }
        });
        if (signal.aborted || !revalidate()) return;
        if (result.state !== 'active' || result.import_id !== importId) throw new Error('Переключение не подтверждено.');
        await cutoverComplete();
      }
    } catch (error) {
      if (signal.aborted || !revalidate()) return;
      status.textContent = cutoverErrors[error.reason] || (error.status === 0
        ? 'Ответ не получен. Локальная запись остаётся заблокированной; обновите состояние аптечки или повторите подтверждение.'
        : error.message);
    } finally {
      buttons.forEach((button) => { if (button.isConnected) button.disabled = false; });
    }
  }

  const checked = (name) => Array.from(document.querySelectorAll(`[data-transfer-${name}]:checked`));

  const choices = () => ({
    selected: new Set(checked('id').map((row) => row.dataset.transferId)),
    split: new Set(checked('split').map((row) => Number(row.dataset.transferSplit))),
    separate: new Set(checked('separate').map((row) => row.dataset.transferSeparate)),
    answers: new Map(Array.from(document.querySelectorAll('[data-transfer-today]'), (row) => [row.dataset.transferToday, row.value]))
  });

  function showCounts() {
    const { selected, answers } = choices();
    const node = $('transfer-counts');
    if (node) node.textContent = countsText(countReminders(moving.entries, selected));
    const puzzling = new Set(unexplainedDebits(moving.groups, selected, answers, moving.debits).map(({ medId }) => medId));
    for (const row of document.querySelectorAll('[data-transfer-puzzle]')) {
      // Asked only after an answer that leaves the decrease unexplained.
      row.hidden = !puzzling.has(row.dataset.transferPuzzle) || !moving.groups.some((group) => group.entries.some((entry) =>
        entry.medId === row.dataset.transferPuzzle && ['open', 'owed'].includes(answers.get(entry.id))));
    }
  }

  async function runMove(operation, notice = '') {
    if (!destination || !source || !revalidate() || !report) return;
    const status = $('migration-status');
    if (operation === 'prepare' && !$('legacy-consent')?.checked) {
      status.textContent = 'Подтвердите согласие на отправку выбранных данных.';
      return;
    }
    if (operation === 'apply' && !moving) return;
    controller?.abort();
    controller = new AbortController();
    const signal = controller.signal;
    const current = destination;
    const buttons = Array.from(document.querySelectorAll('[data-action^="schedule-move-"]'));
    buttons.forEach((button) => { button.disabled = true; });
    status.textContent = { prepare: 'Проверяем напоминания…', resolve: 'Проверяем результат переноса…' }[operation] || 'Переносим расписание…';
    let again = '';
    try {
      if (operation === 'resolve') {
        const applied = await settleSent(current, signal);
        if (signal.aborted) return;
        moving = null;
        $('legacy-import-options').innerHTML = options();
        status.textContent = applied ? APPLIED_EARLIER : 'Прежний перенос не был выполнен и больше не применится.';
        if (applied) await scheduleMoved().catch(() => {});
      } else if (operation === 'prepare') {
        moving = null;
        $('legacy-prepared').replaceChildren();
        const applied = await settleSent(current, signal);
        if (signal.aborted || !revalidate()) return;
        const precisions = new Map(Array.from(document.querySelectorAll('[data-legacy-precision]'),
          (node) => [Number(node.dataset.legacyPrecision), node.value]));
        const plan = await makeLegacyImportPlan(source, Number($('migration-profile').value), report, precisions);
        if (signal.aborted || !revalidate()) return;
        const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
        // An older server does not send the doses already taken.
        const { transferred, debits, taken_today: taken = [] } = await scheduleTarget(current, signal, 'status', { plan, zone });
        if (signal.aborted || !revalidate()) return;
        const today = dateKey();
        const entries = describeReminders(report, transferred, today);
        moving = { plan, entries, groups: suggestGroups(entries), debits, taken, today, zone, body: null };
        $('legacy-prepared').innerHTML = transferForm(moving);
        showCounts();
        const earlier = applied ? APPLIED_EARLIER : notice;
        status.textContent = moving.groups.length ? `${earlier} Проверьте группы и сегодняшние приёмы.`.trim()
          : `${earlier} ${countsText(countReminders(entries, new Set()))}`.trim();
        if (applied) await scheduleMoved().catch(() => {});
      } else {
        const picked = choices();
        $('transfer-error').textContent = '';
        // An unanswered transfer is repeated with the same body, so it cannot apply twice.
        moving.body ??= buildTransfer({
          ...moving, ...picked, commandId: uid(),
          history: $('transfer-history').value, consent: $('transfer-consent').checked
        });
        // The choice was changed after an unanswered attempt: the old request must not arrive later.
        if (unresolved(current) !== moving.body.command_id && await settleSent(current, signal)) {
          await scheduleMoved().catch(() => {});
          again = APPLIED_EARLIER;
          return;
        }
        if (signal.aborted || !revalidate()) return;
        remember(current, moving.body.command_id);
        const counts = countReminders(moving.entries, picked.selected);
        const owed = moving.entries.filter((entry) => picked.selected.has(entry.id) && !entry.markedToday && picked.answers.get(entry.id) === 'owed');
        const result = await scheduleTarget(current, signal, 'transfer', moving.body);
        if (signal.aborted) return;
        if (result.status !== 'applied' || result.command_id !== moving.body.command_id || result.times !== counts.moving) {
          throw new Error('Сервер не подтвердил перенос. Повторите его или подготовьте заново.');
        }
        remember(current, null);
        moving = null;
        $('legacy-prepared').innerHTML = `<h3>Расписание перенесено</h3><p>${countsText({ ...counts }).replace('Переносим', 'Перенесено')}</p>
          <p>Планов: ${E(result.plans)}. Прошлых отметок из локальной истории: ${E(result.imported_marks)}, указано вами:
            ${E(result.declared_marks)}, оставлено локально: ${E(result.marks_left)}. Остатки не изменились.</p>
          ${owed.length ? `<p class="sheet__note" role="alert">Эти сегодняшние приёмы ещё не вычтены из остатка. Отметьте их на экране «Сегодня»:
            ${owed.map((entry) => `${E(entry.name)}, ${E(entry.time)}`).join('; ')}.</p>` : ''}`;
        status.textContent = 'Перенос подтверждён сервером. Локальные данные не изменены.';
        await scheduleMoved().catch(() => {
          status.textContent = 'Перенос подтверждён сервером, но экран не обновился. Обновите аптечку в профиле.';
        });
      }
    } catch (error) {
      if (signal.aborted || !revalidate()) return;
      const pending = Boolean(unresolved(current));
      if (operation === 'apply' && refused(error)) {
        remember(current, null);
        if (moving) moving.body = null;
        if (['manual_debits_changed', 'marks_changed'].includes(error.reason)) again = transferErrors[error.reason];
      }
      status.textContent = operation !== 'apply' && ['schedule_unavailable', 'schedule_read_only'].includes(error.reason) && !pending
        ? 'Расписание на сервере сейчас не принимает изменения.'
        : transferErrors[error.reason] || (operation === 'apply' && (error.uncertain || error.status === 0)
          ? 'Ответ не получен. Нажмите «Перенести расписание» ещё раз: повтор безопасен.'
          : 'status' in error ? `Не удалось выполнить действие. ${pending ? 'Результат переноса не подтверждён. ' : ''}Проверьте связь и сессию.` : error.message);
      // The form is long: the reason has to be visible next to the button as well.
      if (operation === 'apply' && $('transfer-error')) $('transfer-error').textContent = status.textContent;
    } finally {
      buttons.forEach((button) => { if (button.isConnected) button.disabled = false; });
      if (again && !signal.aborted) void runMove('prepare', again);
    }
  }

  return {
    open, clear, change, revalidate,
    storageChanged(event) {
      const selector = $('migration-source');
      if (event.storageArea === localStorage && selector?.closest('.sheet.is-open') &&
          (event.key === null || event.key === selector.value)) {
        load('Источник изменился. Выберите профиль и запустите сверку заново.');
      }
    },
    action(action) {
      if (action === 'migration-open') open();
      else if (['migration-preview', 'migration-backup', 'migration-target'].includes(action)) void run(action);
      else if (['legacy-preview', 'legacy-commit', 'legacy-status', 'legacy-history', 'legacy-delete-history'].includes(action)) {
        void runImport(action.slice('legacy-'.length));
      } else if (['schedule-move-prepare', 'schedule-move-apply', 'schedule-move-resolve'].includes(action)) {
        void runMove(action.slice('schedule-move-'.length));
      } else if (action === 'cutover-review' || action === 'cutover-activate') void runCutover(action.slice('cutover-'.length));
      else return false;
      return true;
    }
  };
}
