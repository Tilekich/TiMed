import { defineConfig } from 'vite';
import { copyFileSync, mkdirSync } from 'node:fs';
import fiscalReceipt from './api/fiscal-receipt.js';
import { FISCAL_API_PATH } from './js/fiscal-ticket.js';

const coreFiles = [
  'tesseract-core-lstm.wasm.js', 'tesseract-core-lstm.wasm',
  'tesseract-core-simd-lstm.wasm.js', 'tesseract-core-simd-lstm.wasm',
  'tesseract-core-relaxedsimd-lstm.wasm.js', 'tesseract-core-relaxedsimd-lstm.wasm',
];
mkdirSync('public/ocr/core', { recursive: true });
mkdirSync('public/licenses', { recursive: true });
mkdirSync('public/data', { recursive: true });
for (const file of coreFiles) {
  copyFileSync(`node_modules/tesseract.js-core/${file}`, `public/ocr/core/${file}`);
}
for (const [packageName, licenseName] of [
  ['html5-qrcode', 'LICENSE'],
  ['tesseract.js', 'LICENSE.md'],
  ['tesseract.js-core', 'LICENSE'],
]) {
  copyFileSync(`node_modules/${packageName}/${licenseName}`, `public/licenses/${packageName}.txt`);
}
copyFileSync('THIRD_PARTY_NOTICES.md', 'public/licenses/THIRD_PARTY_NOTICES.md');
copyFileSync('data/medications.json', 'public/data/medications.json');

function mountFiscalReceipt(server) {
  server.middlewares.use((req, res, next) => {
    if (req.url.split('?')[0] === FISCAL_API_PATH) return fiscalReceipt(req, res);
    next();
  });
}

export default defineConfig({
  base: process.env.VITE_BASE_PATH || '/',
  plugins: [{ name: 'timed-fiscal-receipt-local', configureServer: mountFiscalReceipt, configurePreviewServer: mountFiscalReceipt }],
});
