import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readMigrationSource, previewProfile, totalsByUnit, createMigrationBackup, verifyMigrationBackup } from '../js/migration-preview.js';
import { STORAGE_KEY, BACKUP_KEY } from '../js/storage.js';
import { GUEST_DATA_KEY } from '../js/inventory-data.js';

const med = (id, overrides = {}) => ({
  id, name: 'Synthetic batch', barcode: '0000000000000', qty: '0.1', unit: 'мл', placeId: 'p',
  exp: '2032-02-29', ...overrides
});
const profile = (id, extra = {}) => ({
  id, name: `Synthetic ${id}`, email: 'synthetic@example.invalid', pass: 'fixture-verifier',
  places: [{ id: 'p', name: 'Synthetic box' }], meds: [], reminders: [], purchases: [], intakes: [], ...extra
});
const state = (...users) => JSON.stringify({ version: 3, session: users[0].id, users });
const store = (values) => ({ getItem: (key) => values[key] ?? null });

test('selects one profile by row, keeping legacy copy and the separate guest source independent', () => {
  const values = {
    [STORAGE_KEY]: state(profile('a', { meds: [med('a')] }), profile('b', { meds: [med('b')] })),
    [BACKUP_KEY]: state(profile('a', { meds: [med('from-backup')] })),
    [GUEST_DATA_KEY]: state(profile('g', { guest: true, meds: [med('from-guest')] }), profile('not-guest'))
  };
  const before = { ...values };
  const load = (key) => readMigrationSource(store(values), key);
  const batchIds = (key, offset) => previewProfile(load(key), offset).batches.map((row) => row.id);
  assert.deepEqual(batchIds(STORAGE_KEY, 0), ['a']);
  assert.deepEqual(batchIds(STORAGE_KEY, 1), ['b']);
  assert.deepEqual(batchIds(BACKUP_KEY, 0), ['from-backup']);
  assert.deepEqual(batchIds(GUEST_DATA_KEY, 0), ['from-guest']);
  assert.throws(() => previewProfile(load(GUEST_DATA_KEY), 1), /профилем/);
  assert.deepEqual(values, before);
});

test('refuses malformed or ambiguous source documents without falling back to another key', () => {
  for (const [raw, error] of [
    ['', /JSON/], ['{', /JSON/], ['{"users":[],"us\\u0065rs":[]}', /JSON/], ['{"version":4,"users":[]}', /версия/],
    ['{"users":{}}', /структура/], ['null', /структура/],
    ['{"version":3.00000000000000001,"users":[]}', /версия/]
  ]) {
    assert.throws(() => readMigrationSource(store({ [STORAGE_KEY]: raw, [BACKUP_KEY]: '{"users":[]}' }), STORAGE_KEY), error);
  }
  assert.equal(readMigrationSource(store({}), STORAGE_KEY).raw, null);
  assert.equal(readMigrationSource(store({ [STORAGE_KEY]: '{"users":[]}' }), STORAGE_KEY).version, null);
});

test('keeps same-name and same-barcode batches separate and sums exact decimals by unit', () => {
  const user = profile('a', { meds: [med('one'), med('two', { qty: '0,2' }), med('three', {
    qty: 0, unit: 'шт.', exp: null
  })] });
  const values = { [STORAGE_KEY]: state(user) };
  const source = readMigrationSource(store(values), STORAGE_KEY);
  const report = previewProfile(source, 0);
  assert.deepEqual(report, previewProfile(readMigrationSource(store(values), STORAGE_KEY), 0));
  assert.deepEqual(report.totals, [{ unit: 'мл', qty: '0.3' }, { unit: 'шт.', qty: '0' }]);
  assert.deepEqual(report.batches.map((batch) => batch.id), ['one', 'two', 'three']);
  assert.equal(report.countedBatches, 3);
  assert.equal(report.errors.length, 0);
  assert.deepEqual(report.notes.map(({ path }) => path), ['meds[1].expiryPrecision', 'meds[2].expiryPrecision', 'meds[3].exp']);
  assert.deepEqual(totalsByUnit([{ qty: '999999999999999.999999', unit: 'г' }, { qty: '0.000001', unit: 'г' }]),
    [{ unit: 'г', qty: '1000000000000000' }]);
});

test('reports malformed fields, duplicate identifiers, broken and conflicting links without repairing them', () => {
  const user = profile('a', {
    places: ['Old place name', { id: 'p', name: 'Box A' }, { id: 'p', name: 'Box B' }],
    meds: [
      med('dup', { qty: null, unit: 'unknown', exp: '2031-02-29' }), med('dup'),
      med('missing', { placeId: undefined, qty: undefined, unit: undefined, exp: undefined }),
      med('precision', { qty: '0.0000001', exp: '2032-02-28', expiryPrecision: 'month' }),
      null
    ],
    reminders: [{ id: 'r', medId: 'missing', med: 'dup', time: '25:70', dose: 0 }],
    purchases: [{ id: 'buy', medId: 'deleted', date: '2026-13-10', qty: 0, unit: null }],
    intakes: [{ id: 'taken', remId: 'r', medId: 'precision', date: '2000-01-01', time: '09:00', qty: 1 }],
    confirmedBarcodes: [
      { barcode: '0000000000000', name: 'First remembered mapping', unit: 'мл' },
      { barcode: '0000000000000', name: 'Second remembered mapping', unit: 'мл' }
    ],
    settings: { fiscalReceipts: ['a'.repeat(64), 'a'.repeat(64), 'invalid'] }
  });
  const raw = state(user, profile('a', { meds: [med('outside')] }));
  const report = previewProfile(readMigrationSource(store({ [STORAGE_KEY]: raw }), STORAGE_KEY), 0);
  const paths = report.errors.map(({ path }) => path);
  for (const path of [
    'profile.id', 'places[1]', 'places[2].id', 'places[3].id', 'meds[1].id', 'meds[2].id', 'meds[1].qty',
    'meds[1].unit', 'meds[1].exp', 'meds[3].placeId', 'meds[3].qty', 'meds[3].unit', 'meds[4].qty',
    'meds[4].expiryPrecision', 'meds[5]', 'reminders[1].medId', 'reminders[1].time', 'reminders[1].dose',
    'purchases[1].medId', 'purchases[1].date', 'purchases[1].qty', 'intakes[1].medId',
    'confirmedBarcodes[1].barcode', 'confirmedBarcodes[2].barcode',
    'fiscalReceipts[2]', 'fiscalReceipts[3]'
  ]) assert.ok(paths.includes(path), path);
  assert.deepEqual(report.totals, []);
  assert.equal(report.batches[2].qty, undefined);
  assert.equal(report.batches[2].placeId, undefined);
  assert.equal(report.archive.intakes[0].date, '2000-01-01');
  assert.equal(report.archive.confirmedBarcodes.length, 2);
});

test('does not silently round a source quantity literal that exceeds decimal precision', () => {
  const user = profile('a', { meds: [med('one', { qty: 1 })] });
  const raw = state(user).replace('"qty":1', '"qty":1.00000000000000001');
  const report = previewProfile(readMigrationSource(store({ [STORAGE_KEY]: raw }), STORAGE_KEY), 0);
  assert.equal(report.batches[0].qty, '1.00000000000000001');
  assert.equal(report.errors[0].path, 'meds[1].qty');
  assert.deepEqual(report.totals, []);
});

test('backup reads back with a version and checksum, preserving selected data and excluding credentials recursively', async () => {
  const user = profile('a', {
    token: 'must-not-export', passwordHash: 'fixture-hash', guest: 'unexpected-guest-secret',
    places: [{ id: 'p', name: 'Synthetic box', icon: 'unexpected-icon-secret', accessToken: 'nested-token' }],
    meds: [med('own', { password: 'nested-secret', session: 'nested-session' }), med('malformed', { qty: { secret: 'hide' } })],
    purchases: [{ id: 'buy', medId: 'own', kind: 'unexpected-kind-secret' }],
    confirmedBarcodes: [{ barcode: '0000000000000', name: 'Synthetic batch', unit: 'мл', source: 'unexpected-source-secret' }],
    settings: { secret: 'settings-secret', fiscalReceipts: ['a'.repeat(64)] }, photo: 'ignored-photo'
  });
  const raw = state(user, profile('b', { meds: [med('someone-else')] }));
  const source = readMigrationSource(store({ [BACKUP_KEY]: raw }), BACKUP_KEY);
  const blob = await createMigrationBackup(source, 0);
  const backup = await blob.text();
  const payload = await verifyMigrationBackup(new Blob([backup]));
  assert.deepEqual(payload, {
    format: 'timed.profile-backup', version: 1, source: BACKUP_KEY, sourceVersion: 3,
    profile: {
      id: user.id, places: [{ id: 'p', name: 'Synthetic box' }],
      meds: [med('own'), { id: 'malformed', name: 'Synthetic batch', barcode: '0000000000000', unit: 'мл', placeId: 'p', exp: '2032-02-29' }],
      reminders: [], purchases: [{ id: 'buy', medId: 'own' }], intakes: [],
      confirmedBarcodes: [{ barcode: '0000000000000', name: 'Synthetic batch', unit: 'мл' }],
      settings: { fiscalReceipts: user.settings.fiscalReceipts }
    }
  });
  const credentials = /session|fixture-verifier|fixture-hash|example\.invalid|secret|token|ignored-photo|someone-else/;
  assert.doesNotMatch(backup, credentials);
  const report = previewProfile(source, 0);
  assert.doesNotMatch(JSON.stringify(report), credentials);
  assert.ok(report.errors.some(({ path }) => path === 'confirmedBarcodes[1].source'));
  assert.equal(backup, await (await createMigrationBackup(source, 0)).text());
  await assert.rejects(verifyMigrationBackup(new Blob([backup.replace('"own"', '"tampered"')])), /контрольной суммы/);
  await assert.rejects(verifyMigrationBackup(new Blob([backup.slice(0, -4)])), /JSON/);
  assert.equal(source.raw, raw);
});

test('backup verification rejects invalid UTF-8, lossy numeric syntax and nested fields even with a matching payload checksum', async () => {
  const source = readMigrationSource(store({
    [STORAGE_KEY]: state(profile('a', { meds: [med('m', { name: 'Synthetic � marker', qty: 1 })] }))
  }), STORAGE_KEY);
  const file = await createMigrationBackup(source, 0);
  const raw = await file.text();
  const invalidUTF8 = Buffer.from(raw);
  invalidUTF8[invalidUTF8.indexOf(Buffer.from('�'))] = 255;
  await assert.rejects(verifyMigrationBackup(new Blob([invalidUTF8])), /JSON/);
  const lossy = raw.replace('"qty": 1', '"qty": 1.00000000000000001');
  assert.notEqual(lossy, raw);
  await assert.rejects(verifyMigrationBackup(new Blob([lossy])), /JSON/);
  const document = JSON.parse(raw);
  document.payload.profile.meds[0].token = 'unexpected-fixture';
  document.sha256 = createHash('sha256').update(JSON.stringify(document.payload)).digest('hex');
  await assert.rejects(verifyMigrationBackup(new Blob([JSON.stringify(document)])), /формата/);
});
