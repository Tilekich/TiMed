import { defineConfig } from 'vite';
import { copyFileSync, mkdirSync } from 'node:fs';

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

export default defineConfig({
  base: process.env.VITE_BASE_PATH || '/',
});
