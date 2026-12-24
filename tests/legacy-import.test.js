import test from 'node:test';
import assert from 'node:assert/strict';
import { readMigrationSource, previewProfile } from '../js/migration-preview.js';
import { makeLegacyImportPlan } from '../js/legacy-import.js';
import { createServerAdapter } from '../js/inventory-data.js';

function syntheticReport() {
  const raw = JSON.stringify({
    version: 3, session: 'fixture', users: [{
      id: 'fixture', pass: 'excluded-verifier', email: 'excluded-login',
      places: [{ id: 'p', name: 'Synthetic shelf', icon: 'box' }],
      meds: [
        { id: 'b1', name: 'Synthetic batch', placeId: 'p', qty: '0,123456', unit: 'мл', exp: '2032-02-29', token: 'excluded-token' },
        { id: 'b2', name: 'Synthetic batch', placeId: 'p', qty: 0, unit: 'мл' }
      ],
      reminders: [{ id: 'r', medId: 'b1', time: '08:00', dose: 1 }],
      settings: { fiscalReceipts: ['a'.repeat(64)], secret: 'excluded-setting' }
    }, { id: 'excluded-profile' }]
  });
  const source = readMigrationSource({ getItem: () => raw }, 'timed.mvp.v2');
  return { source, report: previewProfile(source, 0) };
}

test('legacy import projects a single selected profile and requires explicit expiry precision', async () => {
  const { source, report } = syntheticReport();
  await assert.rejects(makeLegacyImportPlan(source, 0, report, new Map()), /точность срока/);
  const plan = await makeLegacyImportPlan(source, 0, report, new Map([[0, 'day']]));
  assert.deepEqual(plan.batches, [
    { id: 'b1', name: 'Synthetic batch', place_id: 'p', qty: '0.123456', unit: 'мл',
      expiry: { precision: 'day', value: '2032-02-29' }, barcode: null },
    { id: 'b2', name: 'Synthetic batch', place_id: 'p', qty: '0', unit: 'мл', expiry: null, barcode: null }
  ]);
  assert.deepEqual(plan.reminders, [{ id: 'r', med_id: 'b1' }]);
  assert.match(plan.source_sha256, /^[0-9a-f]{64}$/);
  assert.doesNotMatch(JSON.stringify(plan), /excluded-|session|dose|icon/);
  assert.deepEqual(await makeLegacyImportPlan(source, 0, report, new Map([[0, 'day']])), plan);
  const month = await makeLegacyImportPlan(source, 0, report, new Map([[0, 'month']]));
  assert.deepEqual(month.batches[0].expiry, { precision: 'month', value: '2032-02' });
  assert.equal(month.source_sha256, plan.source_sha256);
  await assert.rejects(makeLegacyImportPlan(source, 0, { ...report, errors: [{ path: 'meds' }] }, new Map()), /ошибки/);
});

test('legacy import adapter separates preview, confirmation, status and archive deletion', async () => {
  const calls = [];
  const api = createServerAdapter({ fetcher: async (path, options) => {
    calls.push({ path, method: options.method || 'GET', body: options.body });
    return options.method === 'DELETE' ? new Response(null, { status: 204 }) : Response.json({ summary: {} });
  } });
  const owner = { personal_household_id: 'group' };
  await api.legacyImport(owner, 'cabinet', 'preview', { places: [] });
  await api.legacyImport(owner, 'cabinet', 'commit', { confirmation: 'fixture', plan: {} });
  await api.legacyImport(owner, 'cabinet', 'status');
  await api.legacyImport(owner, 'cabinet', 'history');
  await api.legacyImport(owner, 'cabinet', 'delete-history');
  const base = '/v1/households/group/cabinets/cabinet/legacy-import';
  assert.deepEqual(calls, [
    { path: `${base}/preview`, method: 'POST', body: '{"places":[]}' },
    { path: base, method: 'POST', body: '{"confirmation":"fixture","plan":{}}' },
    { path: base, method: 'GET', body: undefined },
    { path: `${base}/history`, method: 'GET', body: undefined },
    { path: `${base}/history`, method: 'DELETE', body: undefined }
  ]);
});
