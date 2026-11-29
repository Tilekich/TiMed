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

export function searchCatalog(query, catalog = entries) {
  const needle = normalizeName(query);
  if (!needle) return [];
  return catalog.filter((entry) => [entry.name, ...(entry.aliases || [])]
    .some((alias) => normalizeName(alias).includes(needle)));
}
