import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validMonth, monthEnd, validDate, nonnegative, escapeHtml } from '../js/utils.js';
import { normalizeName, findBarcode, findName, searchCatalog } from '../js/catalog.js';
import { parseReceipt } from '../js/receipt.js';
import { validateMedication, filterMedications } from '../js/medications.js';
import { parseState, writeState, BACKUP_KEY, STORAGE_KEY } from '../js/storage.js';
import { canDeletePlace, validatePlace } from '../js/places.js';
import { intakeChange } from '../js/schedule.js';
import { gs1Fields } from '../js/barcode.js';

// All names and barcodes in this suite are synthetic, not catalog data.
const catalog = [{ id: 'test', barcode: '0001234567890', name: 'Тестовый препарат',
  aliases: ['Тест. препарат'], dosage: null, form: null, manufacturer: null, packSize: null, source: 'synthetic-test' }];
const places = [{ id: 'place', name: 'Ящик' }];

test('normalization, exact barcode including leading zeros, aliases and unknown codes', () => {
  assert.equal(normalizeName('  ЁЖ,  Тест  '), 'еж тест');
  assert.equal(findBarcode('0001234567890', [], [], catalog)?.id, 'test');
  assert.equal(findBarcode('1234567890', [], [], catalog), null);
  assert.equal(findName('ТЕСТ. ПРЕПАРАТ', catalog)?.id, 'test');
  assert.equal(searchCatalog('препар', catalog).length, 1);
  assert.equal(findBarcode('unknown', [], [], catalog), null);
  assert.equal(findBarcode('0001234567890', [{ barcode: '0001234567890', name: 'Свой' }], [], catalog).name, 'Свой');
});

test('receipt parser excludes service and price lines, does not mistake price or dosage for package count', () => {
  const rows = parseReceipt('КАССИР Иван\nТест. препарат кол-во 2 120.00\nИТОГО 120.00\nДругой 500 мг 25.00\n120.00\n', catalog);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].count, 2);
  assert.equal(rows[0].name, 'Тестовый препарат'); // Verified synthetic alias from supplied test catalog.
  assert.equal(rows[1].count, null);
  assert.equal(rows[1].uncertain, true);
  assert.deepEqual(parseReceipt(null), []);
  assert.deepEqual(parseReceipt('ИТОГО\nСДАЧА\nКАССИР\n'), []);
});

test('dates, quantities, validation and XSS escaping', () => {
  assert.equal(monthEnd('2028-02'), '2028-02-29');
  assert.equal(validMonth('2028-13'), false);
  assert.equal(validDate('2027-02-29'), false);
  assert.equal(nonnegative(-1), false);
  assert.equal(nonnegative(''), false);
  assert.equal(escapeHtml('<img onerror="x">'), '&lt;img onerror=&quot;x&quot;&gt;');
  assert.equal(validateMedication({ name: 'a', qty: '2', expMonth: '2028-02', placeId: 'place' }, places), '');
  assert.ok(validateMedication({ name: 'a', qty: '-1', expMonth: '2028-02', placeId: 'place' }, places));
  assert.equal(filterMedications([{ name: 'Тест', barcode: '0012' }], '0012').length, 1);
});

test('storage preserves legacy data and backs up before first schema update', () => {
  const map = new Map([[STORAGE_KEY, JSON.stringify({ version: 2, session: 'u', users: [{ id: 'u', meds: [{ barcode: '001' }] }] })]]);
  const store = { getItem: (key) => map.get(key) ?? null, setItem: (key, value) => map.set(key, value) };
  const parsed = parseState(store.getItem(STORAGE_KEY));
  assert.equal(parsed.users[0].meds[0].barcode, '001');
  writeState(parsed, store);
  assert.equal(JSON.parse(map.get(BACKUP_KEY)).version, 2);
  assert.equal(JSON.parse(map.get(STORAGE_KEY)).version, 3);
  assert.throws(() => parseState('{invalid'));
  assert.throws(() => writeState(parsed, { getItem: () => null, setItem: () => { throw new Error('quota'); } }), /quota/);
});

test('place deletion, intake debit and refund never produce negative stock', () => {
  assert.ok(validatePlace('ЯЩИК', places));
  const user = { places: [...places, { id: 'other', name: 'Шкаф' }], meds: [{ id: 'm', qty: 2, exp: '2099-01-01' }], intakes: [] };
  user.meds[0].placeId = 'place';
  assert.equal(canDeletePlace(user, 'place'), false);
  const reminder = { id: 'r', medId: 'm', time: '08:00', dose: 2 };
  assert.equal(intakeChange(user, reminder, '2026-11-29').canceled, false);
  assert.equal(user.meds[0].qty, 0);
  assert.equal(intakeChange(user, reminder, '2026-11-29').canceled, true);
  assert.equal(user.meds[0].qty, 2);
  reminder.dose = 3;
  assert.ok(intakeChange(user, reminder, '2026-11-29').error);
});

test('GS1 data only from structured AI(01), not arbitrary QR', () => {
  assert.equal(gs1Fields('(01)01234567890128(17)281231(10)A1')?.gtin, '01234567890128');
  assert.equal(gs1Fields('https://example.org/anything'), null);
});
