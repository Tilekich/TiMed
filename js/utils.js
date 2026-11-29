export function validMonth(value) {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(String(value))) return false;
  const year = Number(value.slice(0, 4));
  return year >= 1900 && year <= 9999;
}

export function monthEnd(value) {
  if (!validMonth(value)) return '';
  const [year, month] = value.split('-').map(Number);
  const last = new Date(year, month, 0).getDate();
  return `${value}-${String(last).padStart(2, '0')}`;
}

export function validDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(value))) return false;
  const [year, month, day] = value.split('-').map(Number);
  return validMonth(value.slice(0, 7)) && day >= 1 &&
    day <= new Date(year, month, 0).getDate();
}

export function nonnegative(value) {
  return value !== '' && value !== null && Number.isFinite(Number(value)) && Number(value) >= 0;
}

export function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (char) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
}

export function uid() {
  return globalThis.crypto?.randomUUID?.() ||
    `id-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 9)}`;
}

export const pad = (value) => String(value).padStart(2, '0');
export const dateKey = (date = new Date()) =>
  `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
export const monthValue = (date = new Date()) =>
  `${date.getFullYear()}-${pad(date.getMonth() + 1)}`;

export function addDays(date, days) {
  const next = new Date(date);
  next.setDate(next.getDate() + days);
  return next;
}

export function addMonths(date, months) {
  const next = new Date(date);
  next.setMonth(next.getMonth() + months);
  return next;
}

export const endOfMonth = monthEnd;

export function startOfDay(date = new Date()) {
  const copy = new Date(date);
  copy.setHours(0, 0, 0, 0);
  return copy;
}

export function daysLeft(exp, now = new Date()) {
  if (!validDate(exp)) return 9999;
  const [year, month, day] = exp.split('-').map(Number);
  const expiry = new Date(year, month - 1, day);
  return Math.round((expiry - startOfDay(now)) / 86400000);
}

const MONTHS_SHORT = ['янв', 'фев', 'мар', 'апр', 'май', 'июн', 'июл', 'авг', 'сен', 'окт', 'ноя', 'дек'];
const MONTHS_GENITIVE = ['января', 'февраля', 'марта', 'апреля', 'мая', 'июня', 'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря'];
const WEEKDAYS = ['воскресенье', 'понедельник', 'вторник', 'среда', 'четверг', 'пятница', 'суббота'];

export function fmtExpiry(exp) {
  if (!validDate(exp)) return 'без срока';
  const [year, month] = exp.split('-').map(Number);
  return `${MONTHS_SHORT[month - 1]} ${year}`;
}

export function fmtShortDate(iso) {
  if (!validDate(iso)) return String(iso ?? '');
  const [year, month, day] = iso.split('-').map(Number);
  const base = `${day} ${MONTHS_SHORT[month - 1]}`;
  return year === new Date().getFullYear() ? base : `${base} ${year}`;
}

export function todayLabel(date = new Date()) {
  const weekday = WEEKDAYS[date.getDay()];
  return `${weekday.charAt(0).toUpperCase()}${weekday.slice(1)}, ${date.getDate()} ${MONTHS_GENITIVE[date.getMonth()]}`;
}

export function greeting(hour = new Date().getHours()) {
  if (hour < 5) return 'Доброй ночи';
  if (hour < 12) return 'Доброе утро';
  if (hour < 18) return 'Добрый день';
  return 'Добрый вечер';
}

export function plural(count, one, few, many) {
  const value = Math.abs(Number(count)) % 100;
  const last = value % 10;
  if (value > 10 && value < 20) return many;
  if (last === 1) return one;
  if (last >= 2 && last <= 4) return few;
  return many;
}

export function lostDaysText(exp, now = new Date()) {
  if (!validDate(exp)) return 'срок не указан';
  const left = daysLeft(exp, now);
  if (left < 0) {
    const days = -left;
    return `просрочен ${days} ${plural(days, 'день', 'дня', 'дней')} назад`;
  }
  if (left === 0) return 'истекает сегодня';
  return `осталось ${left} ${plural(left, 'день', 'дня', 'дней')}`;
}
