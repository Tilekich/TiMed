import { monthEnd, nonnegative } from './utils.js';

export function validateMedication({ name, qty, expMonth, placeId }, places) {
  if (!String(name || '').trim()) return 'Укажите название лекарства';
  if (!nonnegative(qty)) return 'Количество должно быть числом от 0';
  if (!monthEnd(expMonth)) return 'Укажите корректный месяц срока годности';
  if (!places.some((place) => place.id === placeId)) return 'Выберите место хранения';
  return '';
}

export function filterMedications(meds, query) {
  const needle = String(query || '').trim().toLocaleLowerCase('ru');
  return meds.filter((med) =>
    `${med.name} ${med.barcode || ''}`.toLocaleLowerCase('ru').includes(needle));
}
