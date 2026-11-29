export function validatePlace(name, places, currentId = null) {
  const value = String(name || '').trim();
  if (value.length < 2 || value.length > 40) return 'Название должно содержать 2–40 символов';
  if (places.some((place) => place.id !== currentId &&
    place.name.toLocaleLowerCase('ru') === value.toLocaleLowerCase('ru'))) return 'Такое место уже есть';
  return '';
}

export function canDeletePlace(user, id) {
  return user.places.length > 1 && !user.meds.some((med) => med.placeId === id);
}
