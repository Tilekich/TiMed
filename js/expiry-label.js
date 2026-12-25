import { fmtExpiry, validDate } from './utils.js';

export function expiryLabel(med) {
  return med.expiryPrecision === 'day' && validDate(med.exp)
    ? med.exp.split('-').reverse().join('.') : fmtExpiry(med.exp);
}
