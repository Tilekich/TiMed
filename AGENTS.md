# TiMed project rules

- Before every new session, read `AGENTS.md`, `PROGRESS.md`, and `docs/IMPLEMENTATION.md`; check Git status and recent commits, then resume the last unfinished stage without repeating completed work.
- Update `PROGRESS.md` after each substantial change and before each commit: current stage, changed files, decisions/conflicts, errors and fixes, actual test results, last known commit, remaining tasks and specific next step.
- Preserve `TiMed_original.html` unchanged as the design reference. Keep visual design, responsive behavior, existing functions and legacy `timed.mvp.v2` data.
- The Web MVP uses HTML, CSS, Vanilla JS ES modules, Vite and localStorage. The separate backend under `backend/` follows the approved PostgreSQL architecture; change the Web data store only as part of an explicitly authorized integration stage. Do not fabricate catalog entries, medical details or recognition results.
- Escape user-supplied and OCR text before inserting into HTML; validate required fields, quantities and dates. Do not store plaintext passwords or secrets.
- Use `npm.cmd` on Windows. Run `npm.cmd run build` and `npm.cmd test` before each successful stage commit. Run the backend tests for changes under `backend/` or `database/`. Work on `development` unless a feature branch is requested; make local stage commits only. Do not push, merge with `main`, reset, or discard user changes without permission.
- Treat camera/mobile/OCR physical tests as unverified unless actually performed. Camera requires HTTPS or localhost. Keep third-party licensing and attribution accurate.
- Put domain operations in `js/medications.js`, `schedule.js`, `places.js`, `receipt.js`, `storage.js`, `profile.js`; `app.js` keeps rendering and UI orchestration. Avoid cycles. Use `node scripts/viewport-audit.mjs` with Vite running, and follow `docs/PHONE_TEST_CHECKLIST.md` for real-device acceptance.
