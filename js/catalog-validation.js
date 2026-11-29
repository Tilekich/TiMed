const BARCODE = /^(?:\d{8}|\d{12}|\d{13}|\d{14})$/;

export function validateCatalogEntry(entry, catalog = []) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return 'Ожидается объект каталога';
  if (!/^[a-z0-9][a-z0-9_-]*$/i.test(entry.id || '')) return 'Укажите стабильный id латиницей';
  if (!BARCODE.test(entry.barcode || '')) return 'Штрихкод должен быть строкой из 8, 12, 13 или 14 цифр';
  if (!String(entry.name || '').trim()) return 'Требуется название с упаковки';
  if (!String(entry.source || '').trim()) return 'Укажите проверяемый источник упаковки';
  if (!Array.isArray(entry.aliases) || entry.aliases.some((alias) => typeof alias !== 'string')) return 'aliases должен быть массивом строк';
  for (const field of ['dosage', 'form', 'manufacturer', 'packSize']) {
    if (!(field in entry) || (entry[field] !== null && typeof entry[field] !== 'string')) return `${field}: строка или null`;
  }
  if (catalog.some((item) => item.id === entry.id)) return 'Такой id уже существует';
  if (catalog.some((item) => item.barcode === entry.barcode)) return 'Такой штрихкод уже существует';
  return '';
}
