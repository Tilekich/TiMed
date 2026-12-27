/** Amounts are decimal strings with up to six digits after the point, so they are added as integers. */
const scaled = (value) => {
  const [whole, fraction = ''] = String(value).split('.');
  return BigInt(whole + fraction.padEnd(6, '0'));
};
const plain = (value) => {
  const digits = String(value).padStart(7, '0');
  return `${digits.slice(0, -6)}.${digits.slice(-6)}`.replace(/\.?0+$/, '');
};
const sum = (rows) => rows.reduce((total, row) => total + scaled(row.quantity), 0n);

/** The balance once the decreases counted as the dose are returned to the batch. */
export const spareAfter = (balance, counted) => counted.length ? plain(scaled(balance) + sum(counted)) : String(balance);

/** Explains an amount that is not exactly one dose; an exact one needs no confirmation. */
export function countedAmount(counted, dose, unit) {
  if (!counted.length) return '';
  const total = sum(counted);
  const wanted = scaled(dose);
  if (total === wanted) return '';
  const say = (value) => `${plain(value)} ${unit}`.trim();
  return total > wanted
    ? `Вручную списано ${say(total)}, доза — ${say(wanted)}: засчитать ${say(wanted)} как приём, остальные ${say(total - wanted)} оставить ручным списанием`
    : `Вручную списано ${say(total)}, доза — ${say(wanted)}: засчитать это количество и списать ещё ${say(wanted - total)}`;
}

/** Nothing is assumed: every decrease needs an answer, and one dose comes from one batch. */
export function debitProblem(debits, answers, batchId) {
  if (debits.some((row) => !['same', 'separate'].includes(answers.get(row.id)))) {
    return 'Ответьте по каждому ручному списанию: одна доза не должна уменьшить запас дважды.';
  }
  const same = debits.filter((row) => answers.get(row.id) === 'same');
  if (new Set(same.map((row) => row.batch_id)).size > 1) return `Одну дозу можно засчитать только из одной партии. Списанное из другой
    верните в её карточке, а здесь выберите для него «Нет, это другое списание».`;
  return same.length && same[0].batch_id !== batchId ? 'Выберите партию, из которой доза уже списана.' : '';
}
