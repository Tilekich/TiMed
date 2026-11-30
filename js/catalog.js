import entries from '../data/medications.json' with { type: 'json' };

export function normalizeName(value) {
  return String(value ?? '').normalize('NFKC').toLocaleLowerCase('ru')
    .replace(/ё/g, 'е').replace(/[^\p{L}\p{N}]+/gu, ' ').trim().replace(/\s+/g, ' ');
}

export function findBarcode(code, meds = [], mappings = [], catalog = entries) {
  const value = String(code ?? '').trim();
  if (!value) return null;
  const local = mappings.find((item) => item.barcode === value);
  if (local) return { ...local, source: 'user-confirmed' };
  const owned = meds.find((item) => item.barcode === value);
  if (owned) return { ...owned, source: 'own-medicine' };
  return catalog.find((item) => item.barcode === value) || null;
}

export function findName(name, catalog = entries) {
  const query = normalizeName(name);
  if (!query) return null;
  return catalog.find((entry) => [entry.name, ...(entry.aliases || [])]
    .some((alias) => normalizeName(alias) === query)) || null;
}

// A one-character OCR discrepancy is a review hint, never a replacement.
export function suggestReceiptName(name, catalog = entries) {
  const query = normalizeName(name);
  if (query.length < 7) return null;
  const matches = catalog.filter((entry) => [entry.name, ...(entry.aliases || [])].some((alias) => {
    const candidate = normalizeName(alias);
    if (candidate.length === query.length) {
      return [...query].filter((letter, index) => letter !== candidate[index]).length === 1;
    }
    if (Math.abs(candidate.length - query.length) !== 1) return false;
    const [longer, shorter] = candidate.length > query.length ? [candidate, query] : [query, candidate];
    const index = [...shorter].findIndex((letter, i) => letter !== longer[i]);
    return index === -1 || longer.slice(index + 1) === shorter.slice(index);
  }));
  return matches.length === 1 ? matches[0] : null;
}

export function barcodePrefill(code, meds = [], mappings = [], catalog = entries) {
  const barcode = String(code ?? '').trim();
  // A GS1 GTIN-14 with a zero indicator can also be stored as EAN-13.
  const codes = /^0\d{13}$/.test(barcode) ? [barcode, barcode.slice(1)] : [barcode];
  const known = codes.map((value) => findBarcode(value, meds, mappings, [])).find(Boolean);
  const entry = codes.map((value) => findBarcode(value, [], [], catalog)).find(Boolean);
  const prefill = { barcode: known?.barcode || entry?.barcode || barcode };
  if (!known && !entry) return prefill;
  prefill.name = known?.name || entry.name;
  if (known?.unit) prefill.unit = known.unit;
  if (known?.placeId) prefill.placeId = known.placeId;
      if (!prefill.unit && entry?.form) {
    const form = entry.form.toLowerCase();

    if (form.includes('капсул')) prefill.unit = 'капс.';
    else if (form.includes('таблет')) prefill.unit = 'таб.';
    else if (form.includes('порош')) prefill.unit = 'г';
  }

  const pack = String(entry?.packSize || '').match(/^(\d+)\s*(таблет(?:ка|ки|ок)|капсул(?:а|ы)?|мл|г|шт\.?)$/i);
  if (pack && Number.isSafeInteger(Number(pack[1])) && Number(pack[1]) > 0) {
    prefill.qty = Number(pack[1]);
    const label = pack[2].toLowerCase();
    prefill.unit = label.startsWith('таб') ? 'таб.'
      : label.startsWith('капс') ? 'капс.' : label.startsWith('шт') ? 'шт.' : label;
  }
  return prefill;
}

export function searchCatalog(query, catalog = entries) {
  const needle = normalizeName(query);
  if (!needle) return [];
  return catalog.filter((entry) => [entry.name, ...(entry.aliases || [])]
    .some((alias) => normalizeName(alias).includes(needle)));
}
