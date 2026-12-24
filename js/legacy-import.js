import { verifyMigrationBackup, createMigrationBackup } from './migration-preview.js';
import { stockAmount } from './inventory-data.js';
import { monthEnd } from './utils.js';

// The API receives a bounded projection, never the backup envelope or raw storage.
export async function makeLegacyImportPlan(source, index, report, precisions) {
  if (report.errors.length) throw new Error('Исправьте ошибки локальной сверки перед импортом.');
  const backup = await createMigrationBackup(source, index);
  const data = await verifyMigrationBackup(backup);
  const { sha256 } = JSON.parse(await backup.text());
  const { places = [], meds = [], reminders = [], purchases = [], intakes = [], confirmedBarcodes = [], settings } = data.profile;
  const expiry = (row, offset) => {
    if (!row.exp) return null;
    const precision = row.expiryPrecision || precisions.get(offset);
    if (precision === 'day') return { precision, value: row.exp };
    const month = row.exp.slice(0, 7);
    if (precision === 'month' && monthEnd(month) === row.exp) return { precision, value: month };
    throw new Error(`Подтвердите точность срока партии №${offset + 1}.`);
  };
  return {
    version: 1, source: data.source, source_sha256: sha256, profile_id: data.profile.id,
    places: places.map(({ id, name }) => ({ id, name })),
    batches: meds.map((row, offset) => ({
      id: row.id, name: row.name, place_id: row.placeId, qty: stockAmount(row.qty),
      unit: row.unit, expiry: expiry(row, offset), barcode: row.barcode || null
    })),
    reminders: reminders.map((row) => ({ id: row.id, med_id: row.medId ?? row.med })),
    purchases: purchases.map((row) => ({
      id: row.id, med_id: row.medId, date: row.date, at: row.at ?? null, name: row.name,
      qty: stockAmount(row.qty, true), unit: row.unit, kind: row.kind
    })),
    intakes: intakes.map((row) => ({
      id: row.id, med_id: row.medId, rem_id: row.remId, date: row.date, at: row.at ?? null,
      time: row.time, qty: stockAmount(row.qty, true)
    })),
    barcodes: confirmedBarcodes.map(({ barcode, name, unit }) => ({ barcode, name, unit })),
    fiscal_receipts: settings?.fiscalReceipts ?? []
  };
}
