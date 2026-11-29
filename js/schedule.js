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
  user.intakes.push({ id: crypto.randomUUID(), remId: reminder.id, medId: med.id,
    date: day, time: reminder.time, qty: dose, at: new Date().toISOString() });
  med.qty -= dose;
  return { canceled: false, med };
}
