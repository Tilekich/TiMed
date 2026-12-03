import { openScannerCamera } from './camera.js';

export function gs1Fields(text) {
  // Decoders may emit an AIM prefix, FNC1 as ASCII GS, or only the element string.
  const raw = String(text || '').replace(/^(?:\]d2)?\x1d?/, '');
  if (!/^(?:\(01\)|01)\d{14}/.test(raw)) return null;
  const groups = raw.match(/(?:\x1d|\(|^)(01\)?)(\d{14})/);
  if (!groups) return null;
  const gtin = groups[2];
  const sum = gtin.slice(0, -1).split('').reverse()
    .reduce((total, digit, index) => total + Number(digit) * (index % 2 ? 1 : 3), 0);
  if ((10 - sum % 10) % 10 !== Number(gtin.at(-1))) return null;
  const output = { gtin };
  if (raw.startsWith('(')) {
    const expiry = raw.match(/\(17\)(\d{6})(?=$|\()/);
    const lot = raw.match(/\(10\)([^\x1d()]{1,20})(?=$|\()/);
    if (expiry) output.expiry = expiry[1];
    if (lot) output.lot = lot[1];
    return output;
  }
  // Fixed-length AIs may follow GTIN directly. A variable-length AI consumes
  // everything until FNC1, so digits inside a lot/serial are never parsed as AI(17).
  let fields = raw.slice(16);
  while (fields.length) {
    fields = fields.replace(/^\x1d/, '');
    const fixed = fields.match(/^(11|13|15|17)(\d{6})/);
    if (fixed) {
      if (fixed[1] === '17') output.expiry = fixed[2]; // Encoded YYMMDD, not a form default.
      fields = fields.slice(fixed[0].length);
      continue;
    }
    const variable = fields.match(/^(10|21)([^\x1d]{1,20})(?=$|\x1d)/);
    if (!variable) break;
    if (variable[1] === '10') output.lot = variable[2];
    fields = fields.slice(variable[0].length);
  }
  return output;
}

export async function startBarcode(video, onDecoded, facing, options) {
  const camera = await openScannerCamera(video, facing, options);
  try {
    // The pinned library's canvas decoder reuses ZXing and native BarcodeDetector
    // without asking html5-qrcode to open the camera a second time.
    const { createFrameDecoder } = await import('./barcode-decoder.js');
    if (options.signal.aborted || video.srcObject !== camera.stream) throw new DOMException('Camera stopped', 'AbortError');
    const decoder = createFrameDecoder(options.diagnostics, options.qrOnly);
    scanVideoFrames(video, camera.stream, decoder, onDecoded, options);
    return camera;
  } catch (error) {
    camera.stop();
    if (!options.signal.aborted) options.diagnostics({ stage: 'decoder', error });
    throw error;
  }
}

// Match the centered object-fit: cover crop of the scanner video.
export function scannerCrop(width, height, visibleWidth, visibleHeight) {
  if (!width || !height || !visibleWidth || !visibleHeight) return null;
  const scale = Math.max(visibleWidth / width, visibleHeight / height);
  const cropWidth = Math.min(width, visibleWidth / scale);
  const cropHeight = Math.min(height, visibleHeight / scale);
  return { x: (width - cropWidth) / 2, y: (height - cropHeight) / 2, width: cropWidth, height: cropHeight };
}

function scanVideoFrames(video, stream, decoder, onDecoded, { signal, diagnostics }) {
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new Error('Canvas unavailable');
  let timer;
  let busy = false;
  const active = () => !signal.aborted && video.srcObject === stream;
  function stop() {
    clearTimeout(timer);
    signal.removeEventListener('abort', stop);
    if (!busy) canvas.width = canvas.height = 0;
  }
  async function scan() {
    if (!active()) { stop(); return; }
    busy = true;
    try {
      if (video.readyState >= 2 && video.videoWidth && video.videoHeight) {
        const bounds = video.getBoundingClientRect();
        const crop = scannerCrop(video.videoWidth, video.videoHeight, bounds.width, bounds.height);
        if (!crop) return;
        const scale = Math.min(1, 1280 / Math.max(crop.width, crop.height));
        const width = Math.max(1, Math.round(crop.width * scale));
        const height = Math.max(1, Math.round(crop.height * scale));
        if (canvas.width !== width || canvas.height !== height) {
          canvas.width = width;
          canvas.height = height;
        }
        ctx.drawImage(video, crop.x, crop.y, crop.width, crop.height, 0, 0, width, height);
        const result = await decoder.decodeAsync(canvas).catch(() => null); // An empty frame is normal.
        if (result && active()) onDecoded(result.text, { result });
      }
    } catch (error) {
      diagnostics({ stage: 'decoder', error });
    } finally {
      busy = false;
      if (active()) timer = setTimeout(scan, 125);
      else stop();
    }
  }
  signal.addEventListener('abort', stop, { once: true });
  timer = setTimeout(scan, 0);
}

export async function decodeBarcodeFile(file, qrOnly = false) {
  const { decodeFile } = await import('./barcode-decoder.js');
  return decodeFile(file, qrOnly);
}
