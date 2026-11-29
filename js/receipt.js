import { findName, normalizeName } from './catalog.js';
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
        line.match(/(?:^|\s)(\d+)\s*(?:уп(?:аковок|аковки|ак)?|packs?)\b/i);
      const count = quantity ? Number(quantity[1]) : null;
      const name = line.replace(/(?:^|\s)(?:кол(?:-во|ичество)?|qty|quantity)\s*[:.]?\s*\d+(?:\s*(?:уп|упак|шт|pcs)\b)?/i, ' ')
        .replace(/(?:^|\s)\d+\s*(?:уп(?:аковок|аковки|ак)?|packs?)\b/i, ' ')
        .replace(/\s+(?:\d+[.,]\d{2}\s*(?:сом|руб|₽|KGS)?)$/i, '')
        .replace(/^[\d.)#\s-]+/, '').trim();
      if (!/\p{L}/u.test(name)) return null;
      const match = findName(name, catalog);
      return { raw: line, name: match?.name || name, count: count > 0 ? count : null,
        catalogId: match?.id || null, uncertain: !match };
    }).filter(Boolean);
}
