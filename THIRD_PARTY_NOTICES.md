# Third-party notices

The application uses the installed packages below. Upstream license texts are available in `node_modules/<package>/LICENSE*` after `npm ci` and at the linked sources. Redistribute the corresponding Apache-2.0 license and notices with any redistributed library binaries.

| Component | Version | License | Source |
| --- | --- | --- | --- |
| html5-qrcode | 2.3.8 | Apache-2.0 | https://github.com/mebjas/html5-qrcode |
| Tesseract.js | 7.0.0 | Apache-2.0 | https://github.com/naptha/tesseract.js |
| Tesseract.js Core (WASM) | installed transitive version | Apache-2.0 | https://github.com/naptha/tesseract.js-core |
| Vite | 6.4.6 (build tool) | MIT | https://github.com/vitejs/vite |

`html5-qrcode` bundles third-party decoding dependencies; inspect its upstream `third_party/` notices when redistributing its bundle. OCR language models are downloaded by Tesseract.js from its default public source; inspect their own provenance and terms before bundling models locally. Fonts are loaded from Google Fonts; see https://fonts.google.com/specimen/Manrope and https://fonts.google.com/specimen/Space+Mono for their licenses.

The MIT-licensed [ocr-receipt](https://github.com/drakarah/ocr-receipt) was consulted for conceptual comparison only; no code copied. [zxing-js/browser](https://github.com/zxing-js/browser) (MIT) was considered but not installed. [receipt-extractor](https://github.com/Dagibubu/receipt-extractor) has no visible repository license; no code was copied or used.
