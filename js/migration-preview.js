import { STORAGE_KEY, BACKUP_KEY, SCHEMA_VERSION } from './storage.js';
import { GUEST_DATA_KEY, stockAmount } from './inventory-data.js';
import { UNITS } from './medications.js';
import { PLACE_BLUEPRINTS, PLACE_TONES } from './places.js';
import { monthEnd, validDate } from './utils.js';

export const MIGRATION_SOURCES = [
  { key: STORAGE_KEY, label: 'Локальные данные TiMed' },
  { key: BACKUP_KEY, label: 'Локальная резервная копия TiMed' },
  { key: GUEST_DATA_KEY, label: 'Отдельная гостевая аптечка' }
];

const FORMAT = 'timed.profile-backup';
const VERSION = 1;
const PLACE_ICONS = new Set([...PLACE_BLUEPRINTS.map(({ icon }) => icon), 'droplet', 'box']);
const FIELDS = {
  places: ['id', 'name', 'icon', 'tone'],
  meds: ['id', 'name', 'qty', 'unit', 'exp', 'expiryPrecision', 'barcode', 'placeId', 'place', 'addedAt'],
  reminders: ['id', 'medId', 'med', 'time', 'dose'],
  purchases: ['id', 'date', 'at', 'medId', 'name', 'qty', 'unit', 'kind'],
  intakes: ['id', 'date', 'at', 'medId', 'remId', 'time', 'qty'],
  confirmedBarcodes: ['barcode', 'name', 'unit', 'source']
};

const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = (value) => typeof value === 'string' && Boolean(value.trim());
const id = (value) => text(value) && value.trim() === value && !/[\x00-\x1f\x7f]/.test(value);
const date = (value) => typeof value === 'string' && validDate(value);
const time = (value) => typeof value === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value);
const instant = (value) => typeof value === 'string' && date(value.slice(0, 10)) &&
  /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.test(value);
const fingerprint = (value) => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);

// JSON.parse keeps only the last copy of a repeated property. Reject the entire
// document in that case so the earlier value can never silently disappear.
function strictJSON(raw, { source = false } = {}) {
  const parsed = JSON.parse(raw);
  const stack = [];
  const parts = [];
  let cursor = 0;
  let preserveNumber = false;
  const tokens = /"(?:[^"\\]|\\.)*"(\s*:)?|[{},\[\]]|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/gs;
  for (const { 0: token, 1: keySuffix, 2: number, index } of raw.matchAll(tokens)) {
    if (token === '{') stack.push(new Set());
    else if (token === '[') stack.push(null);
    else if (token === '}' || token === ']') stack.pop();
    else if (keySuffix) {
      const keys = stack.at(-1);
      const key = JSON.parse(token.slice(0, -keySuffix.length));
      if (keys.has(key)) throw new SyntaxError('Repeated JSON property');
      keys.add(key);
      preserveNumber = source && (key === 'qty' || key === 'dose' || (key === 'version' && stack.length === 1));
      continue;
    } else if (number && String(Number(number)) !== number) {
      if (!source) throw new SyntaxError('Noncanonical number in backup');
      if (preserveNumber) {
        // Preserve the spelling for validation without rounding.
        parts.push(raw.slice(cursor, index), JSON.stringify(number));
        cursor = index + number.length;
      }
    }
    preserveNumber = false;
  }
  return parts.length ? JSON.parse(parts.join('') + raw.slice(cursor)) : parsed;
}

export function readMigrationSource(store, key) {
  if (!MIGRATION_SOURCES.some((source) => source.key === key)) throw new Error('Неизвестный источник.');
  const raw = store.getItem(key);
  if (raw === null) return { key, raw, profiles: [] };
  let data;
  try {
    data = strictJSON(raw, { source: true });
  } catch {
    throw new Error('Не удалось прочитать JSON источника: повреждённые данные или повторяющиеся ключи.');
  }
  if (!object(data) || !Array.isArray(data.users) ||
      (Object.hasOwn(data, 'version') && (!Number.isInteger(data.version) || data.version < 1 || data.version > SCHEMA_VERSION))) {
    throw new Error('Неизвестная версия или структура источника.');
  }
  const profiles = data.users.map((user, index) => ({
    index, user,
    label: `№${index + 1} · ${user?.guest === true ? 'Гость · ' : ''}${text(user?.name) ? user.name : 'Без имени'}`
  })).filter(({ user }) => key !== GUEST_DATA_KEY || user?.guest === true);
  const counts = idCounts(data.users);
  return { key, raw, version: data.version ?? null, profiles, counts };
}

function idCounts(rows) {
  const counts = new Map();
  for (const row of rows) {
    if (id(row?.id)) counts.set(row.id, (counts.get(row.id) || 0) + 1);
  }
  return counts;
}

function asAmount(value, positive = false) {
  if (!['string', 'number'].includes(typeof value) || String(value).trim() !== String(value)) return null;
  try {
    return stockAmount(value, positive);
  } catch {
    return null;
  }
}

export function totalsByUnit(rows, unitOf = (row) => row.unit) {
  const totals = new Map();
  for (const row of rows) {
    const unit = unitOf(row);
    const qty = asAmount(row.qty);
    if (!text(unit) || qty === null) continue;
    const [whole, fraction = ''] = qty.split('.');
    const scaled = BigInt(whole) * 1000000n + BigInt(fraction.padEnd(6, '0'));
    totals.set(unit, (totals.get(unit) ?? 0n) + scaled);
  }
  return [...totals].sort(([a], [b]) => a < b ? -1 : Number(a > b)).map(([unit, scaled]) => {
    const fraction = String(scaled % 1000000n).padStart(6, '0').replace(/0+$/, '');
    const whole = String(scaled / 1000000n);
    return { unit, qty: fraction ? `${whole}.${fraction}` : whole };
  });
}

export function previewProfile(source, index) {
  const selected = source.profiles.find((profile) => profile.index === index);
  if (!selected || !object(selected.user)) throw new Error('Выбранная запись не является профилем.');
  const user = selected.user;
  const errors = [];
  const notes = [];
  const issue = (path, message) => errors.push({ path, message });
  const rows = {};
  const counts = {};

  if (!id(user.id)) issue('profile.id', 'Нет корректного идентификатора профиля.');
  else if (source.counts.get(user.id) !== 1) issue('profile.id', 'Идентификатор профиля повторяется.');
  if (Object.hasOwn(user, 'guest') && typeof user.guest !== 'boolean') issue('profile.guest', 'Некорректный признак гостя.');
  if (Object.hasOwn(user, 'settings') && !object(user.settings)) issue('settings', 'Ожидается объект настроек.');
  for (const field of Object.keys(FIELDS)) {
    rows[field] = Array.isArray(user[field]) ? user[field] : [];
    if (!Array.isArray(user[field]) && (['places', 'meds'].includes(field) || Object.hasOwn(user, field))) {
      issue(field, 'Ожидается список записей.');
    }
    counts[field] = idCounts(rows[field]);
  }

  function checkRows(field, check, requireId = true) {
    rows[field].forEach((row, offset) => {
      const path = `${field}[${offset + 1}]`;
      if (!object(row)) {
        issue(path, 'Ожидается объект записи.');
        return;
      }
      if (requireId && !id(row.id)) issue(`${path}.id`, 'Нет корректного идентификатора.');
      else if (requireId && counts[field].get(row.id) !== 1) issue(`${path}.id`, 'Идентификатор повторяется.');
      check(row, path);
    });
  }

  function reference(path, value, field) {
    if (!id(value) || counts[field].get(value) !== 1) issue(path, 'Ссылка отсутствует или неоднозначна.');
  }

  function quantity(path, value, positive = false) {
    if (asAmount(value, positive) === null) issue(path, 'Нет допустимого количества (до 6 знаков после запятой).');
  }

  function unit(path, value) {
    if (!UNITS.includes(value)) issue(path, 'Единица отсутствует или неизвестна.');
  }

  function optionalInstant(row, field, path) {
    if (Object.hasOwn(row, field) && !instant(row[field])) issue(`${path}.${field}`, 'Некорректная отметка времени.');
  }

  function checkMetadata(row, field, path) {
    if (Object.hasOwn(row, field) && !metadataAllowed(field, row[field])) {
      issue(`${path}.${field}`, 'Неизвестное служебное значение.');
    }
  }

  checkRows('places', (row, path) => {
    if (!text(row.name)) issue(`${path}.name`, 'Нет названия места.');
    checkMetadata(row, 'icon', path);
    checkMetadata(row, 'tone', path);
  });
  checkRows('meds', (row, path) => {
    if (!text(row.name)) issue(`${path}.name`, 'Нет названия партии.');
    reference(`${path}.placeId`, row.placeId, 'places');
    quantity(`${path}.qty`, row.qty);
    unit(`${path}.unit`, row.unit);
    if (row.exp === undefined || row.exp === null || row.exp === '') {
      notes.push({ path: `${path}.exp`, message: 'Срок неизвестен.' });
      if (row.expiryPrecision != null && row.expiryPrecision !== 'unknown') issue(`${path}.expiryPrecision`, 'Указана точность без срока.');
    } else if (!date(row.exp)) issue(`${path}.exp`, 'Некорректная календарная дата.');
    else if (row.expiryPrecision == null) notes.push({ path: `${path}.expiryPrecision`, message: 'Точность срока не указана.' });
    else if (row.expiryPrecision !== 'day' &&
        !(row.expiryPrecision === 'month' && monthEnd(row.exp.slice(0, 7)) === row.exp)) {
      issue(`${path}.expiryPrecision`, 'Точность не соответствует дате.');
    }
    if (row.barcode != null && row.barcode !== '' && !text(row.barcode)) issue(`${path}.barcode`, 'Ожидается строка кода.');
    optionalInstant(row, 'addedAt', path);
  });
  checkRows('reminders', (row, path) => {
    const medId = row.medId ?? row.med;
    reference(`${path}.medId`, medId, 'meds');
    if (Object.hasOwn(row, 'medId') && Object.hasOwn(row, 'med') && row.medId !== row.med) {
      issue(`${path}.medId`, 'Разные ссылки в medId и med.');
    }
    if (!time(row.time)) issue(`${path}.time`, 'Некорректное время.');
    quantity(`${path}.dose`, row.dose, true);
  });
  checkRows('purchases', (row, path) => {
    reference(`${path}.medId`, row.medId, 'meds');
    if (!date(row.date)) issue(`${path}.date`, 'Некорректная дата покупки.');
    quantity(`${path}.qty`, row.qty, true);
    unit(`${path}.unit`, row.unit);
    optionalInstant(row, 'at', path);
    checkMetadata(row, 'kind', path);
  });
  const remindersById = new Map(rows.reminders.filter((row) => counts.reminders.get(row?.id) === 1)
    .map((row) => [row.id, row.medId ?? row.med]));
  checkRows('intakes', (row, path) => {
    reference(`${path}.remId`, row.remId, 'reminders');
    reference(`${path}.medId`, row.medId, 'meds');
    if (!date(row.date)) issue(`${path}.date`, 'Некорректная дата приёма.');
    if (!time(row.time)) issue(`${path}.time`, 'Некорректное время.');
    quantity(`${path}.qty`, row.qty, true);
    if (remindersById.has(row.remId) && remindersById.get(row.remId) !== row.medId) {
      issue(`${path}.medId`, 'Партия не совпадает с партией напоминания.');
    }
    optionalInstant(row, 'at', path);
  });
  const barcodeCounts = new Map();
  for (const row of rows.confirmedBarcodes) {
    if (text(row?.barcode)) barcodeCounts.set(row.barcode, (barcodeCounts.get(row.barcode) ?? 0) + 1);
  }
  checkRows('confirmedBarcodes', (row, path) => {
    if (!text(row.barcode)) issue(`${path}.barcode`, 'Нет строки кода.');
    else if (barcodeCounts.get(row.barcode) !== 1) issue(`${path}.barcode`, 'Привязка штрихкода повторяется.');
    if (!text(row.name)) issue(`${path}.name`, 'Нет названия привязки.');
    unit(`${path}.unit`, row.unit);
    checkMetadata(row, 'source', path);
  }, false);

  const receipts = user.settings?.fiscalReceipts;
  if (receipts !== undefined && !Array.isArray(receipts)) issue('settings.fiscalReceipts', 'Ожидается список отпечатков.');
  const receiptRows = Array.isArray(receipts) ? receipts : [];
  const seen = new Set();
  receiptRows.forEach((value, offset) => {
    const path = `fiscalReceipts[${offset + 1}]`;
    if (!fingerprint(value)) issue(path, 'Некорректный отпечаток чека.');
    else if (seen.has(value)) issue(path, 'Отпечаток повторяется.');
    seen.add(value);
  });
  // Totals include each recorded quantity only when its unit is recognised and
  // the batch identifier is unambiguous. Other problems stay visible per row.
  const counted = rows.meds.filter((row) => counts.meds.get(row?.id) === 1 && UNITS.includes(row.unit));
  const totals = totalsByUnit(counted);
  const clean = exportProfile(user);
  return {
    places: clean.places ?? [], batches: clean.meds ?? [], reminders: clean.reminders ?? [],
    archive: {
      purchases: clean.purchases ?? [], intakes: clean.intakes ?? [],
      confirmedBarcodes: clean.confirmedBarcodes ?? [], fiscalReceipts: clean.settings?.fiscalReceipts ?? []
    },
    totals, countedBatches: counted.filter((row) => asAmount(row.qty) !== null).length, errors, notes
  };
}

function metadataAllowed(field, value) {
  switch (field) {
    case 'icon': return PLACE_ICONS.has(value);
    case 'tone': return PLACE_TONES.includes(value);
    case 'kind': return value === 'purchase' || value === 'refill';
    case 'source': return value === 'user-confirmed';
    case 'expiryPrecision': return [null, 'unknown', 'day', 'month'].includes(value);
    default: return true;
  }
}

function exportable(field, value) {
  if (!metadataAllowed(field, value)) return false;
  if (field === 'guest') return typeof value === 'boolean';
  if (field === 'qty' || field === 'dose') return value === null || typeof value === 'string' || Number.isFinite(value);
  return value === null || typeof value === 'string';
}

function exportProfile(user) {
  const profile = Object.fromEntries(['id', 'guest'].filter((field) => exportable(field, user[field])).map((field) => [field, user[field]]));
  for (const [field, allowed] of Object.entries(FIELDS)) {
    if (!Array.isArray(user[field])) continue;
    profile[field] = user[field].map((row) => {
      if (field === 'places' && typeof row === 'string') return row;
      if (!object(row)) return null;
      return Object.fromEntries(allowed.filter((key) => exportable(key, row[key])).map((key) => [key, row[key]]));
    });
  }
  if (Array.isArray(user.settings?.fiscalReceipts)) {
    profile.settings = { fiscalReceipts: user.settings.fiscalReceipts.map((value) => fingerprint(value) ? value : null) };
  }
  return profile;
}

async function checksum(payload) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(payload)));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export async function verifyMigrationBackup(blob) {
  let file;
  try {
    const raw = new TextDecoder('utf-8', { fatal: true }).decode(await blob.arrayBuffer());
    file = strictJSON(raw);
  } catch {
    throw new Error('Резервная копия не читается как JSON.');
  }
  const payload = file?.payload;
  if (!object(file) || Object.keys(file).length !== 2 ||
      payload?.format !== FORMAT || payload.version !== VERSION || !object(payload.profile) ||
      Object.keys(payload).length !== 5 ||
      !(payload.sourceVersion === null ||
        (Number.isInteger(payload.sourceVersion) && payload.sourceVersion >= 1 && payload.sourceVersion <= SCHEMA_VERSION)) ||
      !MIGRATION_SOURCES.some(({ key }) => key === payload.source) ||
      JSON.stringify(exportProfile(payload.profile)) !== JSON.stringify(payload.profile) ||
      file.sha256 !== await checksum(payload)) {
    throw new Error('Резервная копия не прошла проверку формата или контрольной суммы.');
  }
  return payload;
}

export async function createMigrationBackup(source, index) {
  const user = source.profiles.find((profile) => profile.index === index)?.user;
  if (!object(user)) throw new Error('Выберите профиль.');
  const payload = { format: FORMAT, version: VERSION, source: source.key, sourceVersion: source.version, profile: exportProfile(user) };
  const blob = new Blob([JSON.stringify({ payload, sha256: await checksum(payload) }, null, 2)], { type: 'application/json' });
  await verifyMigrationBackup(blob);
  return blob;
}
