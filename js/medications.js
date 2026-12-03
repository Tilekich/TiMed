import { monthEnd, nonnegative, daysLeft, dateKey, uid, addDays } from './utils.js';
import { makePlaces } from './places.js';

export const UNITS = ['таб.', 'капс.', 'мл', 'г', 'шт.', 'капли', 'саше'];
export const LOW_STOCK = 5;
export const EXPIRY_WINDOW = 60;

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

export function statusOf(med, today = new Date()) {
  const left = daysLeft(med.exp, today);
  if (left < 0) return { key: 'expired', label: 'Просрочен', tag: 'expired', left };
  if (left <= EXPIRY_WINDOW) return { key: 'soon', label: 'Истекает', tag: 'soon', left };
  if (med.qty <= LOW_STOCK) return { key: 'low', label: 'Мало', tag: 'low', left };
  return { key: 'ok', label: 'В наличии', tag: 'ok', left };
}

export const expiringMeds = (user) => user.meds.filter((med) => daysLeft(med.exp) <= EXPIRY_WINDOW);
export const lowStockMeds = (user) => user.meds.filter((med) => med.qty <= LOW_STOCK);

export function sortMeds(meds) {
  const priority = { expired: 0, soon: 1, low: 2, ok: 3 };
  return meds.slice().sort((a, b) =>
    priority[statusOf(a).key] - priority[statusOf(b).key] || a.name.localeCompare(b.name, 'ru'));
}

export function logPurchase(user, med, qty, kind, purchase) {
  if (!med || !qty) return;
  const day = purchase?.date ?? dateKey();
  const last = user.purchases.at(-1);
  if (!purchase && last && last.medId === med.id && last.kind === kind && last.date === day) {
    last.qty += qty;
    last.at = new Date().toISOString();
    return;
  }
  user.purchases.push({
    id: uid(), date: day, at: purchase?.at ?? new Date().toISOString(), medId: med.id,
    name: med.name, qty, unit: med.unit, kind
  });
}

export function saveMedication(user, input, editingId = null) {
  const issue = validateMedication(input, user.places);
  if (issue) throw new Error(issue);
  const { name, qty, unit, expMonth, placeId, barcode } = input;
  if (!UNITS.includes(unit)) throw new Error('Некорректная единица измерения');
  const existing = user.meds.find((med) => med.id === editingId);
  if (editingId && !existing) throw new Error('Запись не найдена');
  if (existing) {
    const difference = Number(qty) - existing.qty;
    Object.assign(existing, { name: name.trim(), qty: Number(qty), unit, exp: monthEnd(expMonth),
      placeId, barcode: String(barcode || '') });
    if (difference > 0) logPurchase(user, existing, difference, 'refill');
    return existing;
  }
  const med = { id: uid(), name: name.trim(), qty: Number(qty), unit,
    exp: monthEnd(expMonth), placeId, ...(barcode ? { barcode: String(barcode) } : {}),
    addedAt: new Date().toISOString() };
  user.meds.push(med);
  logPurchase(user, med, med.qty, 'purchase');
  return med;
}

export function adjustQuantity(user, id, delta) {
  const med = user.meds.find((item) => item.id === id);
  if (!med || !Number.isFinite(delta)) throw new Error('Некорректный остаток');
  med.qty = Math.max(0, med.qty + delta);
  if (delta > 0) logPurchase(user, med, delta, 'refill');
  return med;
}

export function removeMedication(user, id) {
  const med = user.meds.find((item) => item.id === id);
  if (!med) throw new Error('Запись не найдена');
  user.meds = user.meds.filter((item) => item.id !== id);
  const reminderIds = new Set(user.reminders.filter((item) => item.medId === id).map((item) => item.id));
  user.reminders = user.reminders.filter((item) => item.medId !== id);
  user.intakes = user.intakes.filter((item) => item.medId !== id && !reminderIds.has(item.remId));
  return med;
}

export function seedDemo(user) {
  if (!user || user.meds.length) return false;
  if (!user.places.length) user.places = makePlaces();
  const findPlace = (name) =>
    user.places.find((place) => place.name === name) ||
    user.places.find((place) => place.name.toLowerCase().includes(name.toLowerCase())) ||
    user.places[0];
  const kitchen = findPlace('Кухня');
  const bedroom = findPlace('Спальня');
  const backpack = findPlace('Вузовский рюкзак');
  const fridge = findPlace('Холодильник');

  const demo = [
    { name: 'Парацетамол 500 мг', qty: 20, unit: 'таб.', exp: addDays(new Date(), 34), place: kitchen, buy: 3 },
    { name: 'Ибупрофен 200 мг', qty: 4, unit: 'таб.', exp: addDays(new Date(), 260), place: bedroom, buy: 9 },
    { name: 'Но-шпа', qty: 12, unit: 'таб.', exp: addDays(new Date(), -23), place: backpack, buy: 21 },
    { name: 'Цитрамон', qty: 10, unit: 'таб.', exp: addDays(new Date(), 47), place: kitchen, buy: 14 },
    { name: 'Спрей для носа', qty: 15, unit: 'мл', exp: addDays(new Date(), 56), place: fridge, buy: 6 },
    { name: 'Пластыри водостойкие', qty: 6, unit: 'шт.', exp: addDays(new Date(), 700), place: backpack, buy: 30 },
    { name: 'Активированный уголь', qty: 10, unit: 'таб.', exp: addDays(new Date(), 420), place: kitchen, buy: 40 },
    { name: 'Витамин D3', qty: 30, unit: 'капс.', exp: addDays(new Date(), 520), place: kitchen, buy: 12 }
  ];

  demo.forEach((item) => {
    const med = {
      id: uid(),
      name: item.name,
      qty: item.qty,
      unit: item.unit,
      exp: dateKey(item.exp),
      placeId: item.place ? item.place.id : '',
      addedAt: addDays(new Date(), -item.buy).toISOString()
    };
    user.meds.push(med);
    user.purchases.push({
      id: uid(),
      date: dateKey(addDays(new Date(), -item.buy)),
      at: addDays(new Date(), -item.buy).toISOString(),
      medId: med.id,
      name: med.name,
      qty: med.qty,
      unit: med.unit,
      kind: 'purchase'
    });
  });

  const paracetamol = user.meds.find((med) => med.name.startsWith('Парацетамол'));
  const ibuprofen = user.meds.find((med) => med.name.startsWith('Ибупрофен'));
  const vitamin = user.meds.find((med) => med.name.startsWith('Витамин D3'));

  const reminders = [
    { med: paracetamol, time: '08:00' },
    { med: paracetamol, time: '20:00' },
    { med: vitamin, time: '09:00' },
    { med: ibuprofen, time: '13:00' }
  ].filter((item) => item.med);

  reminders.forEach((item) => {
    user.reminders.push({
      id: uid(),
      medId: item.med.id,
      time: item.time,
      dose: 1
    });
  });

  const vitaminReminder = user.reminders.find((reminder) => reminder.medId === vitamin?.id);
  if (vitaminReminder) {
    user.intakes.push({
      id: uid(),
      remId: vitaminReminder.id,
      medId: vitamin.id,
      date: dateKey(),
      time: '09:00',
      qty: 1,
      at: new Date().toISOString()
    });
    vitamin.qty = Math.max(0, vitamin.qty - 1);
  }
  return true;
}
