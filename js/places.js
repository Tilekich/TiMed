export function validatePlace(name, places, currentId = null) {
  const value = String(name || '').trim();
  if (value.length < 2 || value.length > 40) return 'Название должно содержать 2–40 символов';
  if (places.some((place) => place.id !== currentId &&
    place.name.toLocaleLowerCase('ru') === value.toLocaleLowerCase('ru'))) return 'Такое место уже есть';
  return '';
}

export function canDeletePlace(user, id) {
  return user.places.some((place) => place.id === id) &&
    user.places.length > 1 && !user.meds.some((med) => med.placeId === id);
}

export function upsertPlace(user, name, id = null) {
  const issue = validatePlace(name, user.places, id);
  if (issue) throw new Error(issue);
  const existing = user.places.find((place) => place.id === id);
  if (existing) { existing.name = name.trim(); return existing; }
  const place = { id: uid(), name: name.trim(), icon: inferPlaceIcon(name),
    tone: PLACE_TONES[user.places.length % PLACE_TONES.length] };
  user.places.push(place);
  return place;
}

export function removePlace(user, id) {
  if (!canDeletePlace(user, id)) throw new Error('Перенесите лекарства; последнее место удалить нельзя');
  user.places = user.places.filter((place) => place.id !== id);
}
import { uid } from './utils.js';

export const PLACE_BLUEPRINTS = [
  { name: 'Кухня', icon: 'kitchen', tone: 'teal' },
  { name: 'Спальня', icon: 'bed', tone: 'sand' },
  { name: 'Вузовский рюкзак', icon: 'backpack', tone: 'coral' },
  { name: 'Холодильник', icon: 'fridge', tone: 'sky' }
];
export const PLACE_TONES = ['teal', 'sand', 'coral', 'sky'];

export function inferPlaceIcon(name) {
  const value = String(name).toLowerCase();
  if (/холод|фридж|мороз|морозил/.test(value)) return 'fridge';
  if (/рюкзак|сумк|портфел/.test(value)) return 'backpack';
  if (/кухн|стол|шкаф/.test(value)) return 'kitchen';
  if (/спал|кроват|тумбоч/.test(value)) return 'bed';
  if (/ванн|душ/.test(value)) return 'droplet';
  return 'box';
}

export function makePlaces() {
  return PLACE_BLUEPRINTS.map((place) => ({ ...place, id: uid() }));
}

export function placeOf(user, med) {
  return user.places.find((place) => place.id === med.placeId) || user.places[0] || null;
}
