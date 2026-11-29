import Tesseract from 'tesseract.js';
import workerUrl from 'tesseract.js/dist/worker.min.js?url';

let worker = null;
let session = 0;
export async function cancelOcr() {
  session++;
  const previous = worker;
  worker = null;
  if (previous) await previous.terminate();
}

export async function recognizeReceipt(image, onProgress = () => {}) {
  await cancelOcr();
  const request = ++session;
  let active = null;
  let assigned = false;
  try {
    active = await Tesseract.createWorker('rus+eng', Tesseract.OEM.LSTM_ONLY, {
      workerPath: workerUrl,
      corePath: `${import.meta.env.BASE_URL}ocr/core`,
      logger: (event) => onProgress(event.status, event.progress),
    });
    if (request !== session) throw new Error('Распознавание отменено');
    worker = active;
    assigned = true;
    const result = await active.recognize(image);
    if (request !== session) throw new Error('Распознавание отменено');
    return result.data.text;
  } finally {
    if (worker === active) {
      worker = null;
      await active.terminate();
    } else if (active && !assigned) {
      await active.terminate();
    }
  }
}

export async function prepareReceiptImage(file, rotation = 0) {
  if (!file || !/^image\/(jpeg|png|webp)$/i.test(file.type) || file.size > 10 * 1024 * 1024) {
    throw new Error('Выберите изображение JPEG, PNG или WebP до 10 МБ');
  }
  const bitmap = await createImageBitmap(file);
  try {
    const scale = Math.min(1, 1800 / Math.max(bitmap.width, bitmap.height));
    const rotated = rotation % 180 !== 0;
    const canvas = document.createElement('canvas');
    canvas.width = Math.round((rotated ? bitmap.height : bitmap.width) * scale);
    canvas.height = Math.round((rotated ? bitmap.width : bitmap.height) * scale);
    const ctx = canvas.getContext('2d');
    ctx.translate(canvas.width / 2, canvas.height / 2);
    ctx.rotate(rotation * Math.PI / 180);
    ctx.filter = 'grayscale(1) contrast(1.4)';
    ctx.drawImage(bitmap, -bitmap.width * scale / 2, -bitmap.height * scale / 2,
      bitmap.width * scale, bitmap.height * scale);
    return new Promise((resolve, reject) =>
      canvas.toBlob((blob) => blob ? resolve(blob) : reject(new Error('Не удалось подготовить фото')), 'image/png'));
  } finally {
    bitmap.close();
  }
}
