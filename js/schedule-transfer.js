import { stockAmount } from './inventory-data.js';

export const MAX_TIMES = 50;

/** Every local reminder gets exactly one status, so nothing can disappear unnoticed. */
export function describeReminders(report, transferred, today) {
  const moved = new Set(transferred);
  const names = new Map(report.batches.map((row) => [row.id, row]));
  const marks = new Map();
  for (const row of report.archive.intakes) {
    const days = marks.get(row.remId) ?? [];
    days.push(row.date);
    marks.set(row.remId, days);
  }
  const used = new Set();
  return report.reminders.map((row) => {
    const medId = row.medId ?? row.med;
    const medicine = names.get(medId);
    const days = marks.get(row.id) ?? [];
    const entry = {
      id: row.id, medId, time: row.time, name: medicine?.name ?? '', unit: medicine?.unit ?? '',
      markedToday: days.includes(today), past: days.filter((day) => day < today).length, status: 'ready', dose: ''
    };
    try {
      entry.dose = canonical(stockAmount(row.dose, true));
    } catch {
      return { ...entry, status: 'error', reason: 'Доза не подходит для сервера.' };
    }
    if (moved.has(row.id)) return { ...entry, status: 'moved' };
    const key = JSON.stringify([medId, row.time]);
    if (used.has(key)) return { ...entry, status: 'error', reason: 'Такое время у этого лекарства уже есть.' };
    used.add(key);
    return entry;
  });
}

function canonical(amount) {
  return amount.includes('.') ? amount.replace(/\.?0+$/, '') : amount;
}

/** Times of one medicine with one dose form a suggested plan. */
export function suggestGroups(entries) {
  const groups = new Map();
  for (const entry of entries) {
    if (entry.status !== 'ready') continue;
    const key = JSON.stringify([entry.medId, entry.dose]);
    if (!groups.has(key)) groups.set(key, { name: entry.name, unit: entry.unit, dose: entry.dose, entries: [] });
    groups.get(key).entries.push(entry);
  }
  return [...groups.values()].map((group) => ({
    ...group, entries: group.entries.sort((a, b) => a.time.localeCompare(b.time))
  }));
}

export function countReminders(entries, selected) {
  const counts = { total: entries.length, moving: 0, declined: 0, moved: 0, errors: 0 };
  for (const entry of entries) {
    if (entry.status === 'moved') counts.moved++;
    else if (entry.status === 'error') counts.errors++;
    else if (selected.has(entry.id)) counts.moving++;
    else counts.declined++;
  }
  return counts;
}

/** `split` holds the indexes of groups whose times become separate plans. */
export function buildTransfer({ plan, groups, selected, split, counted, history, consent, zone, today, commandId }) {
  const chosen = groups.flatMap((group, index) => {
    const entries = group.entries.filter((entry) => selected.has(entry.id));
    const parts = split.has(index) ? entries.map((entry) => [entry]) : [entries];
    return parts.filter((part) => part.length).map((part) => ({
      dose: group.dose, reminders: part.map(({ id, time }) => ({ id, time }))
    }));
  });
  const times = chosen.reduce((count, group) => count + group.reminders.length, 0);
  if (!times) throw new Error('Выберите хотя бы одно напоминание.');
  if (times > MAX_TIMES) throw new Error(`За один раз можно перенести не больше ${MAX_TIMES} напоминаний.`);
  if (!['all', 'transition_day'].includes(history)) throw new Error('Выберите, какие отметки перенести.');
  if (!consent) throw new Error('Подтвердите согласие на хранение выбранных отметок.');
  const entries = groups.flatMap((group) => group.entries).filter((entry) => selected.has(entry.id));
  return {
    command_id: commandId, plan, zone, starts_on: today, groups: chosen, history,
    already_counted: entries.filter((entry) => !entry.markedToday && counted.has(entry.id)).map((entry) => entry.id)
  };
}
