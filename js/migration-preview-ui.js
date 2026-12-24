import { MIGRATION_SOURCES, readMigrationSource, previewProfile, createMigrationBackup, totalsByUnit } from './migration-preview.js';
import { escapeHtml as E } from './utils.js';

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

export function createMigrationPreview({ store, openSheet, sheetHead, target, readTarget }) {
  const $ = (id) => document.getElementById(id);
  let source;
  let controller;
  let destination;

  function clearSource() {
    controller?.abort();
    controller = null;
    source = null;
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
    `);
    destination = confirmedCabinet;
    load();
  }

  function change(element) {
    if (element.id === 'migration-source') load();
    else if (element.id === 'migration-profile') {
      if (!revalidate()) return true;
      controller?.abort();
      $('migration-output').replaceChildren();
      $('migration-target-output').replaceChildren();
      $('migration-status').textContent = '';
      $('migration-target').disabled = true;
      $('migration-preview').disabled = $('migration-backup').disabled = element.value === '';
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
        output.innerHTML = localReport(previewProfile(source, index));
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
      else return false;
      return true;
    }
  };
}
