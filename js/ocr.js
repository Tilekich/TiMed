import Tesseract from 'tesseract.js';

const APPLE_FORMAT = /^image\/hei[cf](?:-sequence)?$/i;

function checkAborted(signal) {
  if (signal?.aborted) throw new DOMException('Распознавание отменено', 'AbortError');
}

export async function recognizeReceipt(image, {
  workerPath, corePath, signal, onProgress = () => {}, createWorker = Tesseract.createWorker,
} = {}) {
  checkAborted(signal);
  let worker;
  let stopped = false;
  let cancel;
  let timeout;
  const interrupted = new Promise((_, reject) => {
    cancel = () => reject(new DOMException('Распознавание отменено', 'AbortError'));
    signal?.addEventListener('abort', cancel, { once: true });
    timeout = setTimeout(() => reject(new Error('Распознавание заняло слишком много времени')), 90000);
  });
  let reportError;
  const failure = new Promise((_, reject) => { reportError = (error) => reject(new Error(String(error))); });
  try {
    const recognition = (async () => {
      const active = await createWorker('rus+eng', Tesseract.OEM.LSTM_ONLY, {
        workerPath, corePath, workerBlobURL: false,
        errorHandler: (error) => { if (!stopped) reportError(error); },
        logger: ({ status, progress }) => { if (!stopped && !signal?.aborted) onProgress(status, progress); },
      });
      // Tesseract exposes the worker handle only after initialization.
      if (stopped) {
        await active.terminate();
        return;
      }
      worker = active;
      // A receipt is a single column with variable line sizes, including wider totals.
      await worker.setParameters({ tessedit_pageseg_mode: Tesseract.PSM.SINGLE_COLUMN });
      checkAborted(signal);
      const { data } = await worker.recognize(image, {}, { text: true, blocks: true });
      const lines = (data.blocks || []).flatMap((block) =>
        block.paragraphs.flatMap((paragraph) => paragraph.lines.map(({ text, confidence }) => ({ text, confidence }))));
      return { text: data.text, confidence: data.confidence, lines };
    })();
    return await Promise.race([recognition, interrupted, failure]);
  } finally {
    stopped = true;
    clearTimeout(timeout);
    signal?.removeEventListener('abort', cancel);
    if (worker) await worker.terminate();
  }
}

async function decodePhoto(file, signal) {
  // Native decoders apply JPEG EXIF orientation; a manual rotation is applied later.
  if (typeof createImageBitmap === 'function') {
    try {
      const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
      return { image: bitmap, width: bitmap.width, height: bitmap.height, release: () => bitmap.close() };
    } catch { /* Older WebKit and Apple image formats can require the image element. */ }
  }
  checkAborted(signal);
  const image = new Image();
  const url = URL.createObjectURL(file);
  try {
    await new Promise((resolve, reject) => {
      const loaded = () => finish(resolve);
      const failed = () => finish(reject, new Error('Не удалось открыть фото'));
      const abort = () => finish(reject, new DOMException('Обработка отменена', 'AbortError'));
      function finish(callback, value) {
        signal?.removeEventListener('abort', abort);
        image.onload = image.onerror = null;
        callback(value);
      }
      signal?.addEventListener('abort', abort, { once: true });
      image.onload = loaded;
      image.onerror = failed;
      image.src = url;
    });
    return { image, width: image.naturalWidth, height: image.naturalHeight, release: () => image.removeAttribute('src') };
  } catch (error) {
    image.removeAttribute('src');
    throw error;
  } finally {
    URL.revokeObjectURL(url);
  }
}

export async function prepareReceiptImage(file, rotation = 0, signal) {
  checkAborted(signal);
  if (!file?.size || file.size > 20 * 1024 * 1024) {
    throw new Error('Выберите фото размером до 20 МБ');
  }
  const apple = APPLE_FORMAT.test(file.type) || /\.(?:heic|heif)$/i.test(file.name || '');
  if (!apple && file.type && file.type !== 'application/octet-stream' && !/^image\/(?:jpeg|png|webp)$/i.test(file.type)) {
    throw new Error('Выберите фото JPEG, PNG, WebP или HEIC/HEIF');
  }
  let decoded;
  try {
    decoded = await decodePhoto(file, signal);
  } catch (error) {
    if (error.name === 'AbortError') throw error;
    throw new Error(apple
      ? 'Браузер не открыл HEIC/HEIF. Выберите JPEG или сделайте снимок через камеру в приложении.'
      : 'Не удалось открыть фото. Выберите другое изображение JPEG, PNG или WebP.');
  }
  const canvas = document.createElement('canvas');
  try {
    checkAborted(signal);
    const { image, width, height } = decoded;
    if (!width || !height) throw new Error('Пустое изображение');
    const long = Math.max(width, height);
    const short = Math.min(width, height);
    // Reserve more pixels for a narrow receipt; Safari canvases and OCR memory stay bounded.
    const scale = Math.min(1, 4096 / long, 1600 / short, Math.sqrt(4_000_000 / (width * height)));
    const w = Math.max(1, Math.floor(width * scale));
    const h = Math.max(1, Math.floor(height * scale));
    const sideways = rotation % 180 !== 0;
    canvas.width = sideways ? h : w;
    canvas.height = sideways ? w : h;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) throw new Error('Не удалось подготовить фото');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.save();
    ctx.translate(canvas.width / 2, canvas.height / 2);
    ctx.rotate(rotation * Math.PI / 180);
    ctx.drawImage(image, -w / 2, -h / 2, w, h);
    ctx.restore();
    // Work in strips rather than relying on Canvas filter support in Safari.
    for (let y = 0; y < canvas.height; y += 256) {
      checkAborted(signal);
      const strip = ctx.getImageData(0, y, canvas.width, Math.min(256, canvas.height - y));
      const pixels = strip.data;
      for (let i = 0; i < pixels.length; i += 4) {
        const gray = pixels[i] * .299 + pixels[i + 1] * .587 + pixels[i + 2] * .114;
        pixels[i] = pixels[i + 1] = pixels[i + 2] = (gray - 128) * 1.22 + 128;
      }
      ctx.putImageData(strip, 0, y);
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    checkAborted(signal);
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', .94));
    checkAborted(signal);
    if (!blob) throw new Error('Не удалось подготовить фото');
    return blob;
  } finally {
    decoded.release();
    canvas.width = canvas.height = 0;
  }
}
