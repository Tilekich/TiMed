import { findName, normalizeName, suggestReceiptName } from './catalog.js';
import { validateMedication, logPurchase } from './medications.js';
import { monthEnd, uid } from './utils.js';
import entries from '../data/medications.json' with { type: 'json' };

const SERVICE = /^(?:итог\p{L}*|всего|сумм\p{L}*|наличн\p{L}*|безнал\p{L}*|сдача|касс\p{L}*|чек|фискальн\p{L}*|налог\p{L}*|инн|кнд|ккм|ккт|рнм|рн|зн|офд|фн|фд|фпд?|ндс|нсп|стир|оплат\p{L}*|терминал|скидк\p{L}*|покупка|продажа|дата|время|смена|регистрационн\p{L}*|заводской|адрес|спасибо|тел\p{L}{0,4}|банк|qr|sale|total|cash|change|осоо|ооо|ип|аптека|дарыкана|бишкек|ош|кыргызстан|кыргыз\s+республикасы|ул|улица|проспект|мкр|город|бардыгы|жалпы|нак|төлөм|кайтарым|рахмат|наименование|товар|цена|стоимость)(?:\s|$)/iu;
const TOTAL = /^(?:итог\p{L}*|к оплате|оплата|наличными|безнал\p{L}*|сдача|total|бардыгы|жалпы|төлөм)(?:\s|$)/iu;
const FISCAL_OR_ADDRESS = /^(?:ккм|контрольно кассов\p{L}*|фискалдык|чектин|уюм|окпо|окэд|сайт|receipt|invoice)(?:\s|$)|(?:^|\s)(?:көчөсү|проспекти)(?:\s|$)/iu;
const PRICE = /(?:^|\s)(?:\d{1,3}(?: \d{3})+|\d+)[.,]\d{2}(?:\s*(?:сом(?:ов|а)?|руб\.?|₽|KGS))?$/iu;
const MONEY = /(?:^|\s)\d+\s*(?:сом(?:ов|а)?|₽|KGS)$/iu;
const DOSE = /(?:^|\s)\d+(?:[.,]\d+)?\s*(?:мкг|мг|мл|г|ме|mcg|mg|ml|iu)(?=$|[\s/.,])/iu;
const FORM = /(?:^|[\s(])(?:табл?\p{L}*|капс\p{L}*|сироп|порошок|суспензия|спрей|раствор|мазь|гель|капли|ампулы|крем|tablets?|capsules?)(?=$|[\s.,)])/iu;
const PACKAGES = /(?:^|\s)(?:кол(?:-во|ичество)?|qty|quantity)\s*[:.]?\s*(\d+)(?:\s*(?:уп(?:ак\p{L}*)?\.?|шт\.?|pcs))?(?=$|[\s;,])|(?:^|\s)(\d+)\s*(?:уп(?:ак\p{L}*)?\.?|packs?)(?=$|[\s;,])/iu;
const MULTIPLICATION = /(?:^|\s)(\d+)(?:[.,]0+)?\s*[xх×*]\s*(\d+[.,]\d{2})\s*=\s*(\d+[.,]\d{2})(?:\s*(?:сом|KGS))?$/iu;

export const MIN_RECEIPT_CONFIDENCE = 55;
export const RECEIPT_PAGE_SIZE = 16;

function readableName(name) {
  if (/^\d+\s/u.test(name) && (DOSE.test(name) || FORM.test(name))) return false;
  const words = name.match(/\p{L}+/gu) || [];
  const letters = words.join('');
  const noise = name.match(/[^\p{L}\p{N}\s.,%№()+/–-]/gu) || [];
  const shortName = name.match(/^(?:\p{Script=Latin}|\d){2,5}(?=$|[\s-])|^(?:\p{Script=Cyrillic}|\d){2,5}(?=$|[\s-])/u)?.[0];
  const hasAbbreviation = shortName && /\p{Lu}/u.test(shortName) && shortName === shortName.toUpperCase() &&
    !/(.)\1{2,}/u.test(shortName);
  const hasWord = words.some((word) => word.length >= 4 && /[аеёиоуыэюяүөaeiouy]/iu.test(word) &&
    !(/(.)\1{2,}/iu.test(word)) && !(/\p{Script=Latin}/u.test(word) && /\p{Script=Cyrillic}/u.test(word)));
  return (hasWord || hasAbbreviation) && letters.length >= 2 && noise.length <= 1 &&
    words.filter((word) => word.length === 1).length <= 2;
}

// Manual text may contain plain product names. OCR requires catalog or receipt evidence.
export function parseReceipt(text, catalog = entries, { ocrLines, limit = Infinity } = {}) {
  if (typeof text !== 'string') return [];
  const source = ocrLines ?? text.split(/\r?\n/).map((line) => ({ text: line }));
  const rows = [];
  let afterTotal = false;
  for (let index = 0; index < source.length; index++) {
    if (rows.length >= limit) break;
    const line = source[index];
    let raw = line.text.normalize('NFKC').replace(/\s+/g, ' ').trim();
    const normalized = normalizeName(raw);
    if (ocrLines && rows.length && line.confidence >= 45 && TOTAL.test(normalized)) afterTotal = true;
    if (!normalized || raw.length > 170 || TOTAL.test(normalized) || SERVICE.test(normalized) ||
        FISCAL_OR_ADDRESS.test(normalized) ||
        /https?:|www\.|\S+@\S+|\+996|^г\.\s|^\d{1,2}[./-]\d{1,2}[./-]\d{2,4}|^\d{1,2}:\d{2}/iu.test(raw) ||
        (ocrLines && !(line.confidence >= 45))) continue;

    const continuation = source[index + 1]?.text.normalize('NFKC').replace(/\s+/g, ' ').trim();
    if (continuation && /^\d/u.test(continuation) && (MULTIPLICATION.test(continuation) ||
        (!/\p{L}/u.test(continuation) && PRICE.test(continuation))) &&
        !PRICE.test(raw) && !MONEY.test(raw) && !PACKAGES.test(raw) &&
        (DOSE.test(raw) || FORM.test(raw) || findName(raw, catalog)) &&
        (!ocrLines || source[index + 1].confidence >= 55)) {
      raw += ` ${continuation}`;
      index++;
    }
    const multiplication = raw.match(MULTIPLICATION);
    const quantity = raw.match(PACKAGES);
    const hasPrice = PRICE.test(raw) || MONEY.test(raw);
    const name = raw.replace(MULTIPLICATION, '').replace(PACKAGES, ' ')
      .trim().replace(PRICE, '').replace(MONEY, '')
      .replace(/^[#№]?\s*\d+[.)]\s*|^[-–•]\s*/u, '').trim();
    if (!name || !/\p{L}/u.test(name)) continue;
    const match = findName(name, catalog);
    const productDetails = DOSE.test(name) || FORM.test(name);
    if (afterTotal && !match && !productDetails && !quantity) continue;
    const plainName = name.split(/\s+(?=\d|№)/u, 1)[0];
    const suggestion = !match && readableName(name) && (quantity || hasPrice || productDetails || !ocrLines)
      ? suggestReceiptName(plainName, catalog) : null;
    if (!match && (!readableName(name) || (ocrLines && !(
      ((productDetails || suggestion) && (hasPrice || quantity)) ||
      (line.confidence >= 75 && (hasPrice || quantity || productDetails) && !/\b\d{5,}\b/u.test(name))
    )))) continue;

    let count = Number(quantity?.[1] ?? quantity?.[2]);
    if (!quantity && multiplication) {
      const [, packages, price, total] = multiplication.map((value) => value.replace(',', '.'));
      if (Math.round(Number(packages) * Number(price) * 100) === Math.round(Number(total) * 100)) count = Number(packages);
    }
    rows.push({ raw, name: match?.name || name, count: Number.isSafeInteger(count) && count > 0 ? count : null,
      catalogId: match?.id || null, suggestion: suggestion?.name || null,
      confidence: line.confidence ?? null, uncertain: !match || Boolean(ocrLines && line.confidence < 75),
      selected: false });
  }
  return rows;
}

const countUnits = [
  { label: /таб(?:л|лет(?:ка|ки|ок))?\.?(?!\p{L})/iu, form: 'таблетки', unit: 'таб.' },
  { label: /капс(?:ул(?:а|ы)?)?\.?(?!\p{L})/iu, form: 'капсулы', unit: 'капс.' },
  { label: /саше(?!\p{L})/iu, form: 'саше', unit: 'саше' },
  { label: /шт\.?(?!\p{L})/iu, form: null, unit: 'шт.' },
];
const STRENGTH = /(?<![\p{L}\p{N}])(\d+(?:[.,]\d+)?)\s*(мкг|мг|г|мл|ме)(?![\p{L}\p{N}])/giu;
const OTHER_FORM = /(?<!\p{L})(сироп|порошок|суспензия|спрей|раствор|мазь|гель|капли|крем|ампулы)(?!\p{L})/iu;
const purchaseDay = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Bishkek', dateStyle: 'short' });

function receiptStrength(name) {
  const strengths = [...name.matchAll(STRENGTH)];
  return strengths.length === 1 ? `${strengths[0][1].replace(',', '.')} ${strengths[0][2].toLowerCase()}` : null;
}

export function fiscalReceiptRows(ticket, catalog = entries) {
  return ticket.items.map(({ name, quantity, unitPriceMinor, totalMinor }) => {
    const dosage = receiptStrength(name);
    const pack = name.match(/№\s*(\d{1,6})(?!\d)(?=\s|\p{L}|$)/u);
    const following = pack ? name.slice(pack.index + pack[0].length).trimStart() : '';
    const packUnit = countUnits.find(({ label }) => following.search(label) === 0);
    const form = packUnit?.form ?? name.match(OTHER_FORM)?.[0].toLowerCase() ?? null;
    const packSize = packUnit && Number(pack[1]) > 0 ? Number(pack[1]) : null;
    const count = Number.isSafeInteger(quantity) ? quantity : null;
    const shortName = name.split(/\s+(?=\d|№)/u, 1)[0];
    const candidate = findName(shortName, catalog);
    const match = findName(name, catalog) || (candidate && dosage && packSize &&
      receiptStrength(candidate.dosage || '') === dosage && candidate.form === form &&
      candidate.packSize?.startsWith(`${packSize} `) ? candidate : null);
    return {
      raw: name, name, count, fiscalQuantity: quantity, dosage, form, packSize, unit: packUnit?.unit,
      qty: count && packSize && Number.isSafeInteger(count * packSize) ? count * packSize : null,
      unitPriceMinor, totalMinor, catalogName: match?.name, suggestion: !match ? candidate?.name : null,
      uncertain: !match || !packSize || count === null, selected: false,
    };
  });
}

export function fiscalPurchase(ticket) {
  return { at: ticket.purchasedAt, date: purchaseDay.format(new Date(ticket.purchasedAt)) };
}

export function hasFiscalReceipt(user, fingerprint) {
  return Boolean(fingerprint && Array.isArray(user.settings?.fiscalReceipts) &&
    user.settings.fiscalReceipts.includes(fingerprint));
}

// Validate every selected row before applying any of them. Different batches must remain distinct.
export function applyReceiptRows(user, rows, { ticket, allowDuplicate = false } = {}) {
  const duplicate = hasFiscalReceipt(user, ticket?.fingerprint);
  if (duplicate && !allowDuplicate) throw new Error('Этот чек уже импортирован. Подтвердите повторное добавление.');
  const purchase = ticket && fiscalPurchase(ticket);
  const chosen = rows.filter((row) => row.selected === true);
  if (!chosen.length) throw new Error('Выберите хотя бы одну позицию');
  for (const [index, row] of chosen.entries()) {
    const issue = validateMedication(row, user.places);
    if (issue) throw new Error(`Позиция ${index + 1}: ${issue}`);
    if (row.target && row.target !== 'new') {
      const target = user.meds.find((med) => med.id === row.target);
      if (!target || target.exp !== monthEnd(row.expMonth) || target.placeId !== row.placeId ||
        target.unit !== row.unit || normalizeName(target.name) !== normalizeName(row.name)) {
        throw new Error(`Позиция ${index + 1}: для пополнения должны совпадать название, срок, место и единица. Иначе выберите новую партию.`);
      }
    }
  }
  for (const row of chosen) {
    const qty = Number(row.qty);
    const target = user.meds.find((med) => med.id === row.target);
    if (target) {
      target.qty += qty;
      logPurchase(user, target, qty, 'refill', purchase);
    } else {
      const med = { id: uid(), name: row.name.trim(), qty, unit: row.unit,
        exp: monthEnd(row.expMonth), placeId: row.placeId, addedAt: new Date().toISOString() };
      user.meds.push(med);
      logPurchase(user, med, qty, 'purchase', purchase);
    }
  }
  if (ticket && !duplicate) {
    const prior = user.settings?.fiscalReceipts;
    user.settings = { ...user.settings, fiscalReceipts: [...(Array.isArray(prior) ? prior : []), ticket.fingerprint] };
  }
  return chosen.length;
}
