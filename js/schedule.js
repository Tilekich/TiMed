import { dateKey, uid } from './utils.js';

export const sortedReminders = (user) => user.reminders.slice().sort((a, b) => a.time.localeCompare(b.time));
export const isTaken = (user, reminderId, day = dateKey()) =>
  user.intakes.some((entry) => entry.remId === reminderId && entry.date === day);
export function takenToday(user, day = dateKey()) {
  const reminders = new Set(user.reminders.map((reminder) => reminder.id));
  return user.intakes.filter((entry) => entry.date === day && reminders.has(entry.remId));
}

export function addReminder(user, medId, time, dose) {
  if (!user.meds.some((med) => med.id === medId)) throw new Error('Лекарство не найдено');
  if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time)) throw new Error('Некорректное время');
  if (dose === '' || !Number.isFinite(Number(dose)) || Number(dose) <= 0) throw new Error('Укажите положительное количество');
  if (user.reminders.some((item) => item.medId === medId && item.time === time)) throw new Error('На это время уже есть напоминание');
  const reminder = { id: uid(), medId, time, dose: Number(dose) };
  user.reminders.push(reminder);
  return reminder;
}

export function removeReminder(user, reminderId) {
  const reminder = user.reminders.find((item) => item.id === reminderId);
  if (!reminder) throw new Error('Напоминание не найдено');
  const med = user.meds.find((item) => item.id === reminder.medId);
  const refund = user.intakes.filter((entry) => entry.remId === reminderId && entry.date === dateKey())
    .reduce((sum, entry) => sum + entry.qty, 0);
  if (med) med.qty += refund;
  user.reminders = user.reminders.filter((item) => item.id !== reminderId);
  user.intakes = user.intakes.filter((item) => item.remId !== reminderId);
  return med;
}

export function intakeChange(user, reminder, day, confirmExpired = () => false) {
  const med = user.meds.find((item) => item.id === reminder.medId);
  if (!med) return { error: 'Лекарство не найдено' };
  const existing = user.intakes.find((item) => item.remId === reminder.id && item.date === day);
  if (existing) {
    user.intakes = user.intakes.filter((item) => item !== existing);
    med.qty += existing.qty;
    return { canceled: true, med };
  }
  if (med.exp && med.exp < day && !confirmExpired()) return { error: 'Приём просроченного лекарства отменён' };
  const dose = Number(reminder.dose);
  if (!Number.isFinite(dose) || dose <= 0 || med.qty < dose) return { error: 'Недостаточно лекарства в запасе' };
  user.intakes.push({ id: uid(), remId: reminder.id, medId: med.id,
    date: day, time: reminder.time, qty: dose, at: new Date().toISOString() });
  med.qty -= dose;
  return { canceled: false, med };
}
