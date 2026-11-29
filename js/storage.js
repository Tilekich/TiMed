import { uid, validDate, dateKey, addDays } from './utils.js';
import { makePlaces, inferPlaceIcon, PLACE_TONES } from './places.js';
import { UNITS } from './medications.js';
import { roleById, goalById } from './profile.js';

export const STORAGE_KEY = 'timed.mvp.v2';
export const BACKUP_KEY = 'timed.mvp.v2.backup';
export const SCHEMA_VERSION = 3;
export const freshState = () => ({ version: SCHEMA_VERSION, session: null, users: [] });

export function parseState(raw) {
  if (!raw) return freshState();
  const data = JSON.parse(raw);
  if (!data || !Array.isArray(data.users) || (data.version && data.version > SCHEMA_VERSION)) {
    throw new Error('Unsupported local data format');
  }
  return { ...data, version: SCHEMA_VERSION };
}

export function readState(store = localStorage) {
  const parsed = parseState(store.getItem(STORAGE_KEY));
  parsed.users = parsed.users.map(normalizeUser);
  parsed.session = parsed.users.some((user) => user.id === parsed.session) ? parsed.session : null;
  return parsed;
}

export function writeState(state, store = localStorage) {
  const prior = store.getItem(STORAGE_KEY);
  if (prior && !store.getItem(BACKUP_KEY)) {
    const old = JSON.parse(prior);
    if (old.version !== SCHEMA_VERSION) store.setItem(BACKUP_KEY, prior);
  }
  store.setItem(STORAGE_KEY, JSON.stringify({ ...state, version: SCHEMA_VERSION }));
}

export function transaction(state, update, store = localStorage) {
  const draft = structuredClone(state);
  update(draft);
  writeState(draft, store);
  return draft;
}
export function normalizeUser(raw) {
  const user = raw && typeof raw === 'object' ? raw : {};
  user.id = user.id || uid();
  user.name = String(user.name || 'Пользователь');
  user.email = String(user.email || '');
  user.pass = String(user.pass || '');
  user.guest = Boolean(user.guest);
  user.role = roleById(user.role) ? user.role : null;
  user.goal = goalById(user.goal) ? user.goal : null;
  user.onboarded = Boolean(user.onboarded) || Boolean(user.role && user.goal);
  user.createdAt = user.createdAt || new Date().toISOString();

  if (!Array.isArray(user.places) || !user.places.length) {
    user.places = makePlaces();
  } else {
    user.places = user.places.map((place, index) => {
      if (typeof place === 'string') {
        return {
          id: uid(),
          name: place,
          icon: inferPlaceIcon(place),
          tone: PLACE_TONES[index % PLACE_TONES.length]
        };
      }
      return {
        id: place.id || uid(),
        name: String(place.name || 'Место'),
        icon: place.icon || inferPlaceIcon(place.name),
        tone: place.tone || PLACE_TONES[index % PLACE_TONES.length]
      };
    });
  }

  const placeById = (id, name) =>
    user.places.find((place) => place.id === id) ||
    user.places.find((place) => place.name === name) ||
    user.places[0];

  user.meds = Array.isArray(user.meds) ? user.meds.filter((med) => med && typeof med === 'object').map((rawMed) => {
    const place = placeById(rawMed.placeId, rawMed.place);
    return {
      id: rawMed.id || uid(),
      name: String(rawMed.name || 'Лекарство'),
      qty: Number.isFinite(Number(rawMed.qty)) ? Math.max(0, Number(rawMed.qty)) : 0,
      unit: UNITS.includes(rawMed.unit) ? rawMed.unit : (rawMed.unit || 'шт.'),
      exp: validDate(rawMed.exp) ? rawMed.exp : '',
      ...(rawMed.barcode ? { barcode: String(rawMed.barcode) } : {}),
      placeId: place ? place.id : '',
      addedAt: rawMed.addedAt || new Date().toISOString()
    };
  }) : [];
  const medIds = new Set(user.meds.map((med) => med.id));
  const placeIds = new Set(user.places.map((place) => place.id));
  user.meds.forEach((med) => {
    if (!placeIds.has(med.placeId)) med.placeId = user.places[0]?.id || '';
  });

  user.reminders = Array.isArray(user.reminders) ? user.reminders
    .filter((reminder) => reminder && typeof reminder === 'object')
    .map((reminder) => ({
      id: reminder.id || uid(),
      medId: reminder.medId || reminder.med || '',
      time: /^\d{2}:\d{2}$/.test(reminder.time) ? reminder.time : '08:00',
      dose: Number.isFinite(Number(reminder.dose)) && Number(reminder.dose) > 0 ? Number(reminder.dose) : 1
    }))
    .filter((reminder) => medIds.has(reminder.medId)) : [];

  user.purchases = Array.isArray(user.purchases) ? user.purchases
    .filter((entry) => entry && entry.date)
    .map((entry) => ({
      id: entry.id || uid(),
      date: entry.date,
      at: entry.at || new Date().toISOString(),
      medId: entry.medId || '',
      name: String(entry.name || 'Лекарство'),
      qty: Math.max(0, Number(entry.qty) || 0),
      unit: entry.unit || 'шт.',
      kind: entry.kind || 'purchase'
    })) : [];

  user.intakes = Array.isArray(user.intakes) ? user.intakes
    .filter((entry) => entry && entry.remId && entry.date)
    .map((entry) => ({
      id: entry.id || uid(),
      remId: entry.remId,
      medId: entry.medId || '',
      date: entry.date,
      time: entry.time || '08:00',
      qty: Number.isFinite(Number(entry.qty)) && Number(entry.qty) > 0 ? Number(entry.qty) : 1,
      at: entry.at || new Date().toISOString()
    })) : [];

  const cutoff = dateKey(addDays(new Date(), -120));
  user.intakes = user.intakes.filter((entry) => entry.date >= cutoff);
  user.settings = user.settings && typeof user.settings === 'object' ? user.settings : {};
  return user;
}
