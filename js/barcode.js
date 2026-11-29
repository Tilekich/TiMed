import { Html5Qrcode, Html5QrcodeSupportedFormats as F } from 'html5-qrcode';
import { claimCamera, relinquishCamera } from './camera.js';

const FORMATS = [F.EAN_13, F.EAN_8, F.UPC_A, F.UPC_E, F.DATA_MATRIX, F.QR_CODE];
let scanner = null;
let generation = 0;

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

export async function stopBarcode() {
  generation++;
  const active = scanner;
  scanner = null;
  if (!active) return;
  try { if (active.isScanning) await active.stop(); } catch { /* Already stopped. */ }
  try { active.clear(); } catch { /* Already cleared. */ }
  relinquishCamera(stopBarcode);
}

export async function startBarcode(readerId, onDecoded, cameraId) {
  if (!await claimCamera(stopBarcode)) return;
  const request = ++generation;
  const instance = new Html5Qrcode(readerId, { formatsToSupport: FORMATS, useBarCodeDetectorIfSupported: true, verbose: false });
  scanner = instance;
  try {
    await instance.start(cameraId || { facingMode: 'environment' }, { fps: 10 }, (text, result) => {
      if (request === generation) onDecoded(text, result);
    }, () => {});
    if (request !== generation) {
      try { await instance.stop(); } catch { /* Canceled before start completed. */ }
      try { instance.clear(); } catch { /* No camera to clear. */ }
      relinquishCamera(stopBarcode);
    }
  } catch (error) {
    if (scanner === instance) scanner = null;
    try { instance.clear(); } catch { /* Nothing to clear. */ }
    relinquishCamera(stopBarcode);
    throw error;
  }
}

export async function barcodeCameras() {
  return Html5Qrcode.getCameras();
}

export async function decodeBarcodeFile(readerId, file) {
  const instance = new Html5Qrcode(readerId, { formatsToSupport: FORMATS, verbose: false });
  try {
    return await instance.scanFileV2(file, false);
  } finally {
    try { instance.clear(); } catch { /* Nothing to clear. */ }
  }
}
