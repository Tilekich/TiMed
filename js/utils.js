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
