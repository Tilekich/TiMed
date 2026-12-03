import { Html5Qrcode, Html5QrcodeSupportedFormats as F } from 'html5-qrcode';
// html5-qrcode 2.3.8's public camera API cannot consume an existing stream.
import { Html5QrcodeShim } from 'html5-qrcode/esm/code-decoder.js';

const FORMATS = [F.EAN_13, F.EAN_8, F.UPC_A, F.UPC_E, F.DATA_MATRIX, F.QR_CODE];
let fileSequence = 0;

export function createFrameDecoder(diagnostics, qrOnly) {
  const formats = qrOnly ? [F.QR_CODE] : FORMATS;
  try {
    return new Html5QrcodeShim(formats, true, false, console);
  } catch (error) {
    diagnostics({ stage: 'BarcodeDetector', error, detail: 'fallback: ZXing' });
    return new Html5QrcodeShim(formats, false, false, console);
  }
}

export async function decodeFile(file, qrOnly) {
  const reader = document.createElement('div');
  reader.id = `scanner-file-reader-${++fileSequence}`;
  reader.hidden = true;
  document.body.append(reader);
  try {
    const instance = new Html5Qrcode(reader.id, { formatsToSupport: qrOnly ? [F.QR_CODE] : FORMATS, verbose: false });
    return await instance.scanFileV2(file, false);
  } finally {
    reader.remove();
  }
}
