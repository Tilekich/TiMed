# TiMed — progress

## Goal and constraints
Build a frontend-only Vanilla JS/Vite MVP from `TiMed_original.html`, preserving the design and existing local data. No backend, invented medical data, or unverified claims of device testing. The complete assignment is in `docs/IMPLEMENTATION.md`.

## Current stage
8 — GitHub-first publication preparation. Branch `development`, last commit `2589271` before privacy rewrite. Tests 15/15 and production build passed. The existing history contains a personal commit email and an account name in local paths; the owner explicitly approved anonymizing local history before publication. GitHub CLI is not installed; GitHub authentication and repository creation have not occurred. Do not run direct Vercel deployment. Physical Android/iOS scanner and real receipts remain untested.

## Stage 8 publication gate (2026-11-29)
- New plan: public GitHub repository first, preserve commit sequence while anonymizing author metadata and local paths, push `development` and merged `main`; only then connect GitHub Integration on Vercel Hobby. No direct CLI deployment.
- Added `vercel.json` (Vite, `npm ci`, `npm run build`, `dist`, default `/`), `.vercelignore` to keep source documents/tests out of Vercel build upload while retaining `THIRD_PARTY_NOTICES.md` required by `vite.config.js`, and `.vercel/` to `.gitignore`. GitHub Pages still uses `VITE_BASE_PATH`.
- Current tree and history scan found no apparent embedded API key/private key, but did find the personal email in every commit author/committer and a Windows account name in historical `README.md`, `PROGRESS.md` and `docs/IMPLEMENTATION.md`. The DOCX core metadata creator is `python-docx`; no actual credentials found. New tree replaces local path references. Public push is blocked until the old commits are anonymized and verified.
- `npm.cmd test`: 15/15 passed. `npm.cmd run build`: passed, 74 modules. No GitHub remote or publication yet. Next: sanitize local history without losing stages, verify every reachable commit, obtain GitHub authentication, then create public repository and push only after privacy gate passes.

## Stage 7 audit (2026-11-29)
- Extracted date/time/text utilities, profile constants/helpers, place operations, medication/batch/stock/demo operations, reminder lifecycle, user normalization and receipt bulk validation from `js/app.js` into real domain modules. `app.js` keeps view templates, UI event orchestration and scanner/receipt presentation; not a complete split of UI templates into separate modules.
- Fixed OCR concurrency/cancellation, camera ownership/late-start cleanup, pagehide/background camera cleanup, Cyrillic `2 уп` parsing, missing demo place import. Added JSON catalog admission command with source/duplicate checks, without inserting unverified records.
- Static original audit: 92 named original functions; all accounted for except `copyLink` (fake family invite intentionally replaced with honest local-only explanation) and `findUserByEmail` (replaced by `findLocalProfile`). All original action literals accounted for except removed `copy-link` associated with fake invite. This is a static inventory, **not** full behavioral parity proof; retain manual phone checklist.
- Automated `npm.cmd test`: 15/15 pass (legacy migration/backup/read-write errors, quantities, dates, duplicate batches/reminders, uncertain OCR atomic validation, catalog admission, camera claim, demo seed, import graph, unknown barcodes). `npm.cmd run build`: pass, 74 modules. Edge CDP viewport audit: 320/375/390/430/768/1440 × Today/Kit/Places/More/Add dialog = 30 checks, zero horizontal overflow/out-of-viewport dialogs, zero uncaught runtime exceptions. In-app Chromium reload: zero console errors.
- Vite build with `VITE_BASE_PATH=/timed-test/` and local preview served JS/CSS, catalog, OCR worker and WASM with 200; `rus` and `eng` model CDN URLs returned HEAD 200. Actual GitHub Pages deploy and mobile network/OCR remain **unverified**; `<owner>.github.io` root-base special case documented.
- Changed: `js/app.js`, `js/utils.js`, `js/storage.js`, `js/medications.js`, `js/schedule.js`, `js/places.js`, `js/profile.js`, `js/receipt.js`, `js/barcode.js`, `js/camera.js`, `js/ocr.js`, `js/catalog-validation.js`, `scripts/add-catalog.mjs`, `scripts/viewport-audit.mjs`, `tests/edge.test.js`, `package.json`, `README.md`, `AGENTS.md`, `PROGRESS.md`, `docs/PHONE_TEST_CHECKLIST.md`. Original HTML/CSS/catalog entries unchanged.
- Next: perform physical HTTPS device/packaging/receipt protocol, check network availability for language models and camera indicator on Android/iOS, expand UI workflow tests and split large `app.js` presentation templates if required. No push/merge authorized.

## Completed
- Inspected repository: existing target files are empty; original HTML is 167 KB; `development` and `main` both point to `2ce4040`.
- Saved complete assignment verbatim as `docs/IMPLEMENTATION.md`.
- Extracted DOCX paragraphs into `docs/SRS_extracted.txt` for review.
- Reviewed 646 SRS paragraphs and DBML. Preserved source HTML unchanged. Extracted original CSS/JS and markup into target files, renamed the bottom tab to «Хранение», configured Vite; first production build passed (6 modules, 310 ms).
- Read context/use-case diagrams and ERD. Added imported domain modules for storage, validation, search, places, schedule, camera, barcode, catalog, OCR, receipts, navigation and profile; preserved original rendering/actions in `js/app.js`.
- Migrated legacy state v2→v3 with backup on first write, retained medication barcodes, stopped inventing absent expiry, rolled back in-memory state and blocked success on storage write error. Added place rename/delete, explicit intake quantity and expiry warning, local confirmed code mappings, scanner camera/file controls and GS1 GTIN extraction.
- Added photo/file/manual receipt input, client-side OCR with generated local worker/WASM assets, review/edit/remove/add rows, validation and bulk save/refill (matching batch only). Catalog intentionally empty pending verified packaging; no invented data.
- Replaced fake family invite with honest unavailable information. Added README, license notices, GitHub Pages workflow and Node tests.

## Decisions / conflicts
- Original HTML is immutable design reference.
- Source is a monolithic application; migration must preserve `timed.mvp.v2` data.
- SRS conflicts with the strict MVP scope: it describes local passwords/login and a family-use goal; these are not secure/cloud authentication or sharing. Original `openFamily` creates a fake demo invite link and must not be presented as functional.
- Original `normalizeUser` strips `barcode` from persisted medications and substitutes a fictitious expiry on missing legacy data. Original `save()` reports errors but callers still show success. Original scanner depends on CDN rather than installed package.
- Transfer map: `app.js` still retains original render/action/state/CRUD/profile code; pure helpers now imported from `storage`, `medications`, `schedule`, `places`, `profile`, `navigation`, `utils`, `barcode`, `camera`, `ocr`, `receipt`, `catalog`. `css/main.css` contains tokens/shell, `css/components.css` components, `css/responsive.css` media rules. Full separation of UI/domain rendering remains a follow-up.
- Original family-link stub removed; local profile password verifier is the original weak hash, explicitly not protected authentication. SRS mentions email/password but the assignment forbids implying cloud authentication. Demo records from original remain only behind opt-in.
- OCR language files still download on first use; worker and WASM served locally. No images are uploaded. Third-party receipt-extractor has no visible license and none of its code was copied.

## Files changed
`docs/IMPLEMENTATION.md`, `docs/SRS_extracted.txt`, `PROGRESS.md`, `AGENTS.md`, `README.md`, `THIRD_PARTY_NOTICES.md`, `.github/workflows/deploy.yml`, `.gitignore`, `index.html`, `css/*`, `js/*`, `data/medications.json`, `tests/core.test.js`, `package.json`, `vite.config.js`. `TiMed_original.html` unchanged.

## Tests and errors
- Latest `npm.cmd run build`: pass, 74 modules, 1.51s, main JS 436.94 kB; `npm.cmd test`: 6/6 pass (170ms); dev server started at `http://127.0.0.1:5173/`. `git diff --check` flagged a trailing blank in CSS, corrected.
- Browser Chromium: guest onboarding without demo, manual medication add, receipt manual text review, matching-batch refill (4→7), reload persistence, tab labels and console (0 errors) verified. Browser OCR processed a generated synthetic canvas and returned `TEST RECEIPT`; local WASM and JSON fetch returned 200. Scanner on browser without camera showed fallback and closed without live tracks. No physical device/barcode/real receipt test performed.
- First DOCX extraction failed due to missing loaded compression assembly; loading it fixed the extraction. Initial parser test exposed JavaScript `\b` not matching Cyrillic; fixed and reran.

## Remaining / next
README/Pages documentation committed as `ffc6f07`; this checkpoint records it (inspect Git log for the latest checkpoint hash). Next: test with actual barcode and pharmacy receipt on HTTPS Android/iOS, populate `data/medications.json` using real sourced packaging, expand tests (browser workflows, storage failure, OCR exceptions, mobile widths, legacy migration), inspect camera resource cleanup on device and refine receipt parsing; further split `js/app.js` UI logic. Set up GitHub Pages only after permission to merge/push; no remote/push was used.
