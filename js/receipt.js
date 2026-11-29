import { findName, normalizeName } from './catalog.js';
import { validateMedication, logPurchase } from './medications.js';
import { monthEnd, uid } from './utils.js';
import entries from '../data/medications.json' with { type: 'json' };

const SERVICE = /^(?:итого|всего|сумма|наличные|сдача|кассир|касса|чек|фискальн\p{L}*|налог|инн|ккт|оплата|терминал|скидка|ндс|покупка|дата|время|адрес|спасибо|телефон|банк|qr|sale|total|cash|change)(?:\s|:|$)/iu;
const PRICE = /^\s*(?:\d+[.,]\d{2}\s*(?:сом|руб|₽|сомов|KGS)?\s*)$/i;

export function parseReceipt(text, catalog = entries) {
  if (typeof text !== 'string') return [];
  return text.split(/\r?\n/).map((line) => line.normalize('NFKC').replace(/\s+/g, ' ').trim())
    .filter((line) => line && !SERVICE.test(normalizeName(line)) && !PRICE.test(line))
    .map((line) => {
      // Only explicitly marked package counts. A bare number is often a price, dose or pack size.
      const quantity = line.match(/(?:^|\s)(?:кол(?:-во|ичество)?|qty|quantity)\s*[:.]?\s*(\d+)(?:\s*(?:уп|упак|шт|pcs)\b)?/i) ||
        line.match(/(?:^|\s)(\d+)\s*(?:уп(?:аковок|аковки|ак)?|packs?)(?=\s|$)/i);
      const count = quantity ? Number(quantity[1]) : null;
      const name = line.replace(/(?:^|\s)(?:кол(?:-во|ичество)?|qty|quantity)\s*[:.]?\s*\d+(?:\s*(?:уп|упак|шт|pcs)\b)?/i, ' ')
        .replace(/(?:^|\s)\d+\s*(?:уп(?:аковок|аковки|ак)?|packs?)(?=\s|$)/i, ' ')
        .replace(/\s+(?:\d+[.,]\d{2}\s*(?:сом|руб|₽|KGS)?)$/i, '')
        .replace(/^[\d.)#\s-]+/, '').trim();
      if (!/\p{L}/u.test(name)) return null;
      const match = findName(name, catalog);
      return { raw: line, name: match?.name || name, count: count > 0 ? count : null,
        catalogId: match?.id || null, uncertain: !match };
    }).filter(Boolean);
}

// Validate every selected row before applying any of them. Different batches must remain distinct.
export function applyReceiptRows(user, rows) {
  const chosen = rows.filter((row) => row.selected);
  if (!chosen.length) throw new Error('Выберите хотя бы одну позицию');
  for (const [index, row] of chosen.entries()) {
    const issue = validateMedication(row, user.places);
    if (issue) throw new Error(`Позиция ${index + 1}: ${issue}`);
    if (row.target && row.target !== 'new') {
      const target = user.meds.find((med) => med.id === row.target);
      if (!target || target.exp !== monthEnd(row.expMonth) || target.placeId !== row.placeId ||
        target.unit !== row.unit || normalizeName(target.name) !== normalizeName(row.name)) {
        throw new Error(`Позиция ${index + 1}: для пополнения должны совпадать название, срок, место и единица. Иначе выберите новую партию.`);
      }
    }
  }
  for (const row of chosen) {
    const qty = Number(row.qty);
    const target = user.meds.find((med) => med.id === row.target);
    if (target) {
      target.qty += qty;
      logPurchase(user, target, qty, 'refill');
    } else {
      const med = { id: uid(), name: row.name.trim(), qty, unit: row.unit,
        exp: monthEnd(row.expMonth), placeId: row.placeId, addedAt: new Date().toISOString() };
      user.meds.push(med);
      logPurchase(user, med, qty, 'purchase');
    }
  }
  return chosen.length;
}
