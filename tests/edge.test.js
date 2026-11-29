import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readState, writeState, transaction, STORAGE_KEY, BACKUP_KEY, normalizeUser } from '../js/storage.js';
import { saveMedication, adjustQuantity, removeMedication, statusOf, seedDemo } from '../js/medications.js';
import { addReminder, removeReminder, intakeChange } from '../js/schedule.js';
import { upsertPlace, removePlace } from '../js/places.js';
import { parseReceipt, applyReceiptRows } from '../js/receipt.js';
import { validateCatalogEntry } from '../js/catalog-validation.js';
import { validDate, monthEnd } from '../js/utils.js';
import { claimCamera, relinquishCamera } from '../js/camera.js';
import { readdirSync, readFileSync } from 'node:fs';

const place = { id: 'p', name: 'Шкаф' };
const user = () => ({ id: 'u', places: [{ ...place }], meds: [], reminders: [], intakes: [], purchases: [] });
const input = (extra = {}) => ({ name: 'Тест', qty: '2', unit: 'шт.', expMonth: '2030-02', placeId: 'p', ...extra });
const store = (initial) => {
  const data = new Map(initial ? [[STORAGE_KEY, initial]] : []);
  return { data, getItem: (key) => data.get(key) ?? null, setItem: (key, value) => data.set(key, value) };
};

test('legacy migration preserves identity, leading zeros and backup exactly once', () => {
  const original = JSON.stringify({ version: 2, session: 'u', users: [{ id: 'u',
    places: ['Шкаф'], meds: [{ id: 'm', name: 'Тест', qty: 3, barcode: '00012345', exp: 'not-a-date', place: 'Шкаф' }] }] });
  const storage = store(original);
  const state = readState(storage);
  assert.equal(state.users[0].meds[0].barcode, '00012345');
  assert.equal(state.users[0].meds[0].exp, '');
  assert.equal(state.users[0].meds[0].qty, 3);
  writeState(state, storage);
  assert.equal(storage.data.get(BACKUP_KEY), original);
  writeState(state, storage);
  assert.equal(storage.data.get(BACKUP_KEY), original);
  assert.equal(readState(storage).session, 'u');
});

test('storage read/backup/write failures never silently overwrite', () => {
  assert.throws(() => readState({ getItem: () => { throw Error('denied'); } }), /denied/);
  assert.throws(() => readState(store('{bad')), SyntaxError);
  const storage = store(JSON.stringify({ version: 2, users: [] }));
  storage.setItem = (key, value) => { if (key === BACKUP_KEY) throw Error('quota'); storage.data.set(key, value); };
  assert.throws(() => writeState({ users: [] }, storage), /quota/);
  assert.equal(JSON.parse(storage.data.get(STORAGE_KEY)).version, 2);
  assert.throws(() => transaction({ users: [] }, (draft) => draft.users.push({}), storage), /quota/);
});

test('multiple batches and reminder lifecycle do not change unrelated stock', () => {
  const u = user();
  const a = saveMedication(u, input());
  const b = saveMedication(u, input({ qty: '4', expMonth: '2031-01' }));
  assert.notEqual(a.id, b.id);
  assert.equal(u.meds.length, 2);
  assert.equal(a.exp, '2030-02-28');
  adjustQuantity(u, a.id, -100);
  assert.equal(a.qty, 0);
  assert.equal(b.qty, 4);
  assert.throws(() => saveMedication(u, input({ qty: '-1' })));
  assert.throws(() => saveMedication(u, input({ expMonth: '2030-13' })));
  assert.throws(() => saveMedication(u, input(), 'unknown'));
  const reminder = addReminder(u, b.id, '08:30', '2');
  assert.throws(() => addReminder(u, b.id, '08:30', '1'));
  assert.throws(() => addReminder(u, b.id, '25:61', '1'));
  assert.equal(intakeChange(u, reminder, '2029-01-01').canceled, false);
  assert.equal(b.qty, 2);
  removeReminder(u, reminder.id);
  assert.equal(b.qty, 2); // Only today's intake is refundable on reminder deletion.
  removeMedication(u, a.id);
  assert.equal(u.meds.length, 1);
  assert.equal(u.meds[0].id, b.id);
});

test('places and dates reject duplicates, occupied deletes and impossible dates', () => {
  const u = user();
  assert.throws(() => upsertPlace(u, 'ШКАФ'), /уже/);
  const extra = upsertPlace(u, 'Холодильник');
  saveMedication(u, input({ placeId: extra.id }));
  assert.throws(() => removePlace(u, extra.id));
  assert.equal(u.places.length, 2);
  assert.equal(validDate('2028-02-29'), true);
  assert.equal(validDate('2027-02-29'), false);
  assert.equal(validDate('2027-04-31'), false);
  assert.equal(monthEnd('2030-00'), '');
  assert.equal(statusOf({ exp: '', qty: 1 }).key, 'low');
});

test('uncertain OCR rows require explicit review; rejected row leaves all stock unchanged', () => {
  const u = user();
  const rows = parseReceipt('Неизвестный 500 мг 75.00\nДругой 2 уп 99.00');
  assert.equal(rows.length, 2);
  assert.ok(rows.every((row) => row.uncertain));
  assert.equal(rows[0].count, null);
  assert.equal(rows[1].count, 2);
  const reviewed = rows.map((row) => ({ ...row, qty: '2', unit: 'шт.', expMonth: '2030-01', placeId: 'p', target: 'new', selected: true }));
  reviewed[1].expMonth = 'invalid';
  assert.throws(() => applyReceiptRows(u, reviewed), /Позиция 2/);
  assert.equal(u.meds.length, 0);
  reviewed[1].expMonth = '2031-01';
  assert.equal(applyReceiptRows(u, reviewed), 2);
  assert.equal(u.meds.length, 2);
  assert.throws(() => applyReceiptRows(u, [{ ...reviewed[0], target: u.meds[1].id }]), /совпадать/);
});

test('catalog admission requires provenance and unique exact codes without inventing entries', () => {
  const entry = { id: 'verified-id', barcode: '0001234567890', name: 'Проверенное название',
    aliases: [], dosage: null, form: null, manufacturer: null, packSize: null, source: 'фото коробки с читаемым кодом' };
  assert.equal(validateCatalogEntry(entry), '');
  assert.match(validateCatalogEntry(entry, [{ ...entry, id: 'other' }]), /штрихкод/);
  assert.match(validateCatalogEntry({ ...entry, source: '' }), /источник/);
  assert.match(validateCatalogEntry({ ...entry, barcode: 123 }), /Штрихкод/);
  assert.match(validateCatalogEntry({ ...entry, barcode: '1234' }), /Штрихкод/);
});

test('camera ownership releases old owner and refuses superseded claim', async () => {
  const events = [];
  const first = () => { events.push('first'); relinquishCamera(first); };
  const second = () => { events.push('second'); relinquishCamera(second); };
  assert.equal(await claimCamera(first), true);
  assert.equal(await claimCamera(second), true);
  assert.deepEqual(events, ['first']);
  relinquishCamera(second);
  let finish;
  const pending = new Promise((resolve) => { finish = resolve; });
  const slow = () => pending;
  assert.equal(await claimCamera(slow), true);
  const superseded = claimCamera(first);
  const latest = claimCamera(second);
  finish();
  assert.equal(await superseded, false);
  assert.equal(await latest, true);
  relinquishCamera(second);
});

test('opt-in demonstration data still initializes places, records and reminders', () => {
  const u = user();
  u.places = [];
  assert.equal(seedDemo(u), true);
  assert.ok(u.places.length > 0);
  assert.ok(u.meds.length > 0);
  assert.ok(u.reminders.length > 0);
});

test('domain import graph has no cycles', () => {
  const root = new URL('../js/', import.meta.url);
  const files = readdirSync(root).filter((name) => name.endsWith('.js'));
  const edges = Object.fromEntries(files.map((file) => [file,
    [...readFileSync(new URL(file, root), 'utf8').matchAll(/from\s+['"]\.\/([\w-]+\.js)['"]/g)]
      .map((match) => match[1])]));
  const visited = new Set();
  const visit = (file, ancestors) => {
    assert.ok(!ancestors.includes(file), `Cyclic import: ${[...ancestors, file].join(' -> ')}`);
    if (visited.has(file)) return;
    for (const dependency of edges[file] || []) visit(dependency, [...ancestors, file]);
    visited.add(file);
  };
  files.forEach((file) => visit(file, []));
});
