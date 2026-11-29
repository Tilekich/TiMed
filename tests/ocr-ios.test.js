import { test } from 'node:test';
import assert from 'node:assert/strict';
import { barcodePrefill } from '../js/catalog.js';
import { gs1Fields } from '../js/barcode.js';
import { prepareReceiptImage, recognizeReceipt } from '../js/ocr.js';
import { parseReceipt, applyReceiptRows, RECEIPT_PAGE_SIZE } from '../js/receipt.js';

const ocr = (lines, limit) => parseReceipt(lines.map(([text]) => text).join('\n'), undefined, {
  ocrLines: lines.map(([text, confidence]) => ({ text, confidence })),
  limit,
});

test('noisy OCR keeps credible lines and rejects low-confidence text, garbage and footer', () => {
  const rows = ocr([
    ['А # % Ж W 999.00', 94],
    ['Мукалтин 120.00', 23],
    ['Шумные слова без реквизитов', 90],
    ['qzxrrr lI1I ххх ## 14.00', 86],
    ['Мукалтин 120.00', 93],
    ['Название на чеке 500 мг 42.50', 65],
    ['ИТОГО 162.50', 95],
    ['Футер 93.00', 90],
  ]);
  assert.deepEqual(rows.map(({ name, confidence, selected }) => [name, confidence, selected]), [
    ['Мукалтин', 93, false], ['Название на чеке 500 мг', 65, false],
  ]);
});

test('nonsensical strings are rejected even when entered manually', () => {
  assert.deepEqual(parseReceipt('А Б Г Д 23.00\n====\n@@ |\nѯѯѯѯ 22.00\nTеsТ 10.00\n12.00'), []);
});

test('unknown drugs are kept without catalog substitution and can be entered by name', () => {
  const rows = ocr([['Ручное название 25 мг 90.00', 83]]);
  assert.equal(rows[0].name, 'Ручное название 25 мг');
  assert.equal(rows[0].catalogId, null);
  assert.equal(rows[0].uncertain, true);
  assert.equal(parseReceipt('Ручное название')[0].name, 'Ручное название');
});

test('a uniquely similar catalog entry is only a hint; ambiguous variants have no hint', () => {
  const rows = ocr([['Мукалтен 50 мг 90.00', 66]]);
  assert.equal(rows[0].name, 'Мукалтен 50 мг');
  assert.equal(rows[0].suggestion, 'Мукалтин');
  assert.equal(rows[0].catalogId, null);
  assert.equal(rows[0].selected, false);
  const ambiguous = [
    { id: 'synthetic-a', name: 'Название А' },
    { id: 'synthetic-b', name: 'Название Б' },
  ];
  assert.equal(parseReceipt('Название В', ambiguous)[0].suggestion, null);
});

test('Kyrgyz receipt headers, contacts, fiscal lines and totals are not products', () => {
  const service = [
    'ОсОО Тест', 'Дарыкана 01', 'Кыргыз Республикасы', 'г. Бишкек, Чүй 12', 'Манас проспекти 12',
    'ИНН 01234567890123', 'ККМ №123', 'Фискалдык чек 17.00', 'ОКПО 123', 'КНД 12',
    'ЗН ККМ 123', 'ОФД: Оператор', 'НСП 16.00', 'Тел.: +996 555 10 20 30',
    'QR код https://example.invalid/check', 'Бардыгы: 200,00 сом', 'Төлөм: накталай', 'Рахмат!',
  ];
  assert.deepEqual(parseReceipt(service.join('\n')), []);
  assert.deepEqual(ocr(service.map((line) => [line, 92])), []);
});

test('package quantities use explicit labels or consistent price arithmetic, not dose or stock units', () => {
  const rows = parseReceipt([
    'Первое 500 мг №20 120.00',
    'Второе 10 таблеток 2 уп. 49,50 сом',
    'Третье кол-во: 3 99.00',
    'Четвертое 2 × 25.50 = 51.00',
    'Пятое 3 х 25.50 = 51.00',
    'Шестое 10 мл',
    '2 × 15.00 = 30.00',
    'Седьмое 0,5 мг 95.00',
  ].join('\n'));
  assert.deepEqual(rows.map(({ count }) => count), [null, 2, 3, 2, null, 2, null]);
  assert.equal(rows[1].name, 'Второе 10 таблеток');
});

test('long receipts preserve candidates past the first review page and source line 300', () => {
  const lines = Array.from({ length: 305 }, (_, i) => [`Строка ${i + 1} 25 мг 17.00`, 90]);
  assert.equal(ocr(lines, RECEIPT_PAGE_SIZE).length, RECEIPT_PAGE_SIZE);
  const rows = ocr(lines);
  assert.equal(rows.length, 305);
  assert.equal(rows.at(-1).name, 'Строка 305 25 мг');
});

test('short unknown names or readable products without prices survive receipt headers and subtotals', () => {
  const rows = ocr([
    ['Оплата 120.00', 92],
    ['АЦЦ 120.00', 91],
    ['ИТОГО 120.00', 93],
    ['Неизвестный 20 мг', 92],
    ['Футер 93.00', 94],
  ]);
  assert.deepEqual(rows.map(({ name, catalogId, selected }) => [name, catalogId, selected]), [
    ['АЦЦ', null, false], ['Неизвестный 20 мг', null, false],
  ]);
});

test('large photo decode is serialized and oversized sources are released before using a canvas', async (t) => {
  const controller = new AbortController();
  let nativeLoads = 0;
  let finishBitmap;
  let startBitmap;
  const bitmapStarted = new Promise((resolve) => { startBitmap = resolve; });
  const released = [];
  const formerImage = globalThis.Image;
  const formerBitmap = globalThis.createImageBitmap;
  t.after(() => {
    if (formerImage === undefined) delete globalThis.Image;
    else globalThis.Image = formerImage;
    if (formerBitmap === undefined) delete globalThis.createImageBitmap;
    else globalThis.createImageBitmap = formerBitmap;
  });
  globalThis.Image = class {
    set src(value) {
      this.number = ++nativeLoads;
      this.naturalWidth = this.naturalHeight = 6000;
      queueMicrotask(() => { if (this.number === 1) this.onerror(); else this.onload(); });
    }
    removeAttribute() { released.push(`image ${this.number}`); }
  };
  globalThis.createImageBitmap = () => {
    startBitmap();
    return new Promise((resolve) => { finishBitmap = resolve; });
  };
  const file = new Blob(['test'], { type: 'image/jpeg' });
  const first = prepareReceiptImage(file, 0, controller.signal);
  const firstRejected = assert.rejects(first, { name: 'AbortError' });
  await bitmapStarted;
  controller.abort();
  const second = prepareReceiptImage(file);
  const secondRejected = assert.rejects(second, /выше 25 Мп/);
  await Promise.resolve();
  assert.equal(nativeLoads, 1);
  finishBitmap({ width: 6000, height: 6000, close: () => released.push('bitmap') });
  await Promise.all([firstRejected, secondRejected]);
  assert.deepEqual(released, ['image 1', 'bitmap', 'image 2']);
});

test('barcode prefill uses Mukaltin pack size rather than zero stock and leaves expiry blank', () => {
  const barcode = '4700030360070';
  const saved = { name: 'Мукалтин', qty: 0, exp: '2026-12-31', placeId: 'p', unit: 'шт.', barcode };
  assert.deepEqual(barcodePrefill(barcode), { barcode, name: 'Мукалтин', qty: 10, unit: 'таб.' });
  assert.deepEqual(barcodePrefill(barcode, [saved]), { barcode, name: 'Мукалтин', qty: 10, unit: 'таб.', placeId: 'p' });
  const gs1 = gs1Fields(`]d2010${barcode}1728013110LOT`);
  assert.deepEqual(gs1, { gtin: `0${barcode}`, expiry: '280131', lot: 'LOT' });
  assert.deepEqual(gs1Fields(`\x1d010${barcode}1728013110LOT`), gs1);
  assert.equal(barcodePrefill(gs1.gtin).qty, 10);
  assert.equal(gs1Fields('https://example.invalid/014700030360070'), null);
  assert.equal(gs1Fields(`]d2010${barcode}10LOT17280131`)?.expiry, undefined);
});

test('review refuses untouched or truthy non-boolean selections without modifying stock', () => {
  const rows = parseReceipt('Мукалтин\nНеизвестное название').map((row) => ({
    ...row, qty: '10', unit: 'таб.', expMonth: '2030-01', placeId: 'p',
  }));
  const user = { places: [{ id: 'p' }], meds: [], purchases: [] };
  assert.throws(() => applyReceiptRows(user, rows), /Выберите/);
  assert.throws(() => applyReceiptRows(user, [{ ...rows[0], selected: 'true' }]), /Выберите/);
  assert.deepEqual(user.meds, []);
  assert.equal(applyReceiptRows(user, [rows[0], { ...rows[1], selected: true }]), 1);
  assert.deepEqual(user.meds.map(({ name }) => name), ['Неизвестное название']);
});

test('canceling OCR during worker initialization ignores late progress and terminates a late worker', async () => {
  const controller = new AbortController();
  let finishStartup;
  let options;
  let terminated = 0;
  const progress = [];
  const run = recognizeReceipt(new Blob(['test']), {
    signal: controller.signal,
    createWorker: (_langs, _oem, settings) => {
      options = settings;
      return new Promise((resolve) => { finishStartup = resolve; });
    },
    onProgress: (...values) => progress.push(values),
  });
  controller.abort();
  await assert.rejects(run, { name: 'AbortError' });
  options.logger({ status: 'test', progress: 1 });
  assert.deepEqual(progress, []);
  finishStartup({ terminate: async () => { terminated++; } });
  await Promise.resolve();
  assert.equal(terminated, 1);
});

test('canceling active OCR unblocks a never-resolving job and a new run returns real confidence fields', async () => {
  const controller = new AbortController();
  let terminated = 0;
  let startRecognition;
  const started = new Promise((resolve) => { startRecognition = resolve; });
  const createWorker = async () => ({
    setParameters: async () => {},
    recognize: () => { startRecognition(); return new Promise(() => {}); },
    terminate: async () => { terminated++; },
  });
  const image = new Blob(['test']);
  const run = recognizeReceipt(image, { signal: controller.signal, createWorker });
  await started;
  controller.abort();
  await assert.rejects(run, { name: 'AbortError' });
  assert.equal(terminated, 1);
  const result = await recognizeReceipt(image, {
    createWorker: async () => ({
      ...await createWorker(),
      recognize: async () => ({ data: {
        text: 'test', confidence: 84, blocks: [{ paragraphs: [{ lines: [{ text: 'test', confidence: 76 }] }] }],
      } }),
    }),
  });
  assert.deepEqual(result, { text: 'test', confidence: 84, lines: [{ text: 'test', confidence: 76 }] });
  assert.equal(terminated, 2);
});
