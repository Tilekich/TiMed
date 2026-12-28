# TiMed - progress

## 2026-12-28 - stage 6.1.1, Round 3 corrections A–D

- Baseline `6714e0720d29b1f9978eafccd7aa803feed57d5f` published by fast-forward
  after `git diff --check` and Gitleaks (7 commits, no leaks); PR #14 is still draft.
  `HANDOFF.md` had line-ending differences only. Schedule remains off by default.
- A: the transfer body matches the selected medicines, with all shown marks for each of them.
  The server still compares the exact set under the lock. Changed `js/schedule-transfer.js`,
  `tests/web-schedule.test.js` and `docs/SCHEDULE_API.md`. The added test failed on the baseline
  with an extra mark; Web 184/184, default build and 7 PostgreSQL C transfer tests passed.
- B: PostgreSQL prepares recent visible decreases in compatible units; the shared read/write check
  compares the names using locale-independent Unicode case folding and NFKC. Two cases failed on
  the old implementation (200 instead of 409); then 10 name/unit cases passed on ICU `ru-RU`.
  Changed `backend/timed/inventory/schedule.py`, `backend/tests/test_schedule_decisions.py`,
  and `docs/SCHEDULE_API.md`. Web 184/184 and the default build passed.
- C: compare the old and new effective schedule on today's date in the relevant zone,
  using both plan and slot bounds and the same clock instant for the mark lookup. The baseline
  accepted a resurrected time and wrongly refused an existing resumed time and a historical-only
  interval. 11 focused PostgreSQL C tests passed after the fix; Web 184/184 and default build passed.
  Changed the same backend and API documentation files as B.
- D: only a concrete `starts_on` date proves that the client knew the days. Omission and `null`
  already shared a serialized command, and now share the validation too. Two baseline cases
  reproduced the bypass with a fresh ID; both orders, `resolve_only`, a concrete date and successful
  replay passed in 6 focused ICU tests. Same backend/API files as B and C. Web 184/184 and both builds passed.
- Last completed code commit: `ec37ac2` (C). Checkpoint CI passed on `6714e07`.
- Astra independently passed A, C and D at `a3443c8`. B needed another change: the first Unicode
  query sorted too many unrelated movements and a 200-day lookup received a statement timeout
  with 300,000 synthetic movements. B now folds visible item names once and uses their IDs in
  the ledger query, retaining the unit and row visibility checks. The same 300,000-row probe
  returned identical lists and all requests succeeded (200-day median: 789 ms baseline,
  811 ms fixed; 7-day median: 320 ms baseline, 56 ms fixed). A new namesake after the preview
  still requires an answer on submission (C: 1 passed); 11 focused ICU tests passed.
- Last completed code commit before the B follow-up: `a3443c8` (D). Web 184/184, normal build
  and separate Keycloak 26.8.4 test 1/1. Next: full suites and Astra delta review on the final code.
  R3.1 commits stay local. E–L and stage 6.2 are outside this round.

## 2026-12-27 - stage 6.1.1, corrections after the second review, ready for a third one

- Branch `feature/schedule-stabilization`, corrections on top of `ce15372`. Local commits only: not
  pushed, not merged. No migration; the schedule stays off by default; stage 6.2 is not started.
- One rule behind most corrections: a command counts only together with what its author was shown.
- Server:
  - medicine names are compared after Unicode normalization; an unreadable unit adds a question
    about a manual decrease instead of hiding the decrease;
  - one version of a plan is replaced once and only within its course; a client that does not know
    the days of a time cannot change them; the same hour in another zone is a new dose;
  - a transfer of local reminders names today's doses it was based on and is refused if they changed;
  - a mark can carry the confirmed expiry, a change of times the version of the plan on screen;
  - every dose that can be marked can also be checked for manual decreases, however old it is;
  - the schema digest describes the catalog objects in use like all other tables. The schema itself
    is unchanged, the digest is new. Hashes of commands from earlier clients are unchanged.
- Web:
  - buttons of a plan card, consent to an expired batch and answers about manual decreases are asked
    again once their subject has changed, and what was typed is kept;
  - a dose of a finished course asks for its day after midnight;
  - the form no longer advises returning medicine to the stock in order to mark a dose.
- `backend/tests/test_schedule_invariants.py` checks ten rules after every step of random sequences
  of commands from two devices. `TIMED_WALKS=24` runs more of them than the ordinary run.
- Four existing tests changed: two expect the added fields and the days a page has read, one expects
  the new advice, one helper waits for response bodies as well. No check was loosened.
- Checks on disposable PostgreSQL 17.12, two clusters (`C` and ICU `ru-RU`): backend 231 passed and
  2 skipped on each; the skipped ones separately: catalog speed test, Keycloak 26.8.4. Web 183/183,
  both builds, migrations down to nothing and up, `verify.sql`, `verify_data.sql`, TLS `verify-full`.
- Edge with the real API and database, real mouse events: every corrected case, midnight, lost
  connection; sign-in, import, switch and transfer of reminders through the real Keycloak.
- Not checked: physical phones and a real screen reader. The `Tests` workflow has not run, because
  nothing was pushed.
- Next: a third independent review of this branch. Nothing else before it.

## 2026-12-27 - stage 6.1.1, corrections after the first review, ready for a second one

- Branch `feature/schedule-stabilization`, corrections on top of `96a0a7f`. Local commits only: not
  pushed, not merged. No migration; the schedule stays off by default; stage 6.2 is not started.
- Server:
  - medicine names are compared without regard to case under any database locale;
  - a change to the times of a plan raises the version of the plan, so a dose change or an end
    sent from an outdated page is refused instead of losing or restoring a time;
  - undoing a counted dose restores each decrease at the time it was made;
  - the same time may end and come back later within one plan, but is never due twice on a day;
  - the schema digest also covers schema privileges and the catalog tables the server reads. The
    schema itself is unchanged, the digest is new;
  - simultaneous readiness requests share one check that is never older than the request.
- Web:
  - a refusal followed by a lost connection keeps the form and everything typed;
  - forms and confirmations send the version the user has seen, also after a background update;
  - a dose change on the last day of a course explains itself and never creates an endless plan;
  - after midnight the new first day is calculated again and shown before it is sent;
  - a plan that has ended is named as the reason instead of a button that does nothing.
- Three existing server tests ended or replaced a plan with the version from before its times were
  changed. They now expect `stale_version` first and then use the current version. A helper that
  moved ledger entries in time to avoid a known defect is removed. No check was loosened.
- Decision: `docs/SCHEDULE_API.md` now states the limit of 1000 answers in one mark.
- Checks on disposable PostgreSQL 17.12, two clusters (`C` and ICU `ru-RU`): backend 189 passed and
  2 skipped on each; the skipped ones separately: catalog speed test, Keycloak 26.8.4. Web 155/155,
  both builds, migrations down to nothing and up, `verify.sql`, `verify_data.sql`, backup and restore.
- An earlier full run on `C` had one failure in the catalog tests: a query met its one-second limit
  while the Web build was running on the same computer. The repeated run without it passed.
- Every correction was removed once in a private copy: tests notice all 20 server and 26 Web cases.
- Edge with the real API and database: lost connection, outdated pages, last day of a course and
  midnight on a shifted clock, then a real midnight with four pages, two of them offline. One more run went through the real Keycloak sign-in.
- PostgreSQL over TLS, `verify-full`: a trusted certificate works; an unknown authority, another
  host, an expired certificate, a missing authority file and a server without TLS are refused.
- Not checked: physical phones and a real screen reader. The `Tests` workflow has not run, because
  nothing was pushed.
- Next: a second independent review of this branch. Nothing else before it.

## 2026-12-25 - stage 6.1.1, schedule stabilization, ready for review

- Branch `feature/schedule-stabilization` from `336b8ac`. Not merged. No migration was
  needed: `0009`, the database constraints and row security are unchanged. The schedule
  stays off by default, `main` and production are untouched.
- Schema contract: readiness and every inventory write compare a digest of the `app`,
  `auth` and `sync` schemas with the ones this server was tested with. An older, weakened
  or later schema gives `503 schema_incompatible` and nothing is recorded. A later schema
  is accepted only after its digest is added to `TIMED_TESTED_SCHEMA_CONTRACTS`.
- Manual decrease and dose: the server itself finds the decreases that may already be the
  dose and refuses the mark until each one is answered. In a personal cabinet a decrease can
  be counted as the dose, once; an amount that differs from the dose needs a confirmation.
  In a shared cabinet nothing is counted, because undoing it could reveal a private intake.
- Undoing a counted dose does not return the medicine to the stock unless the user says so.
- A dose change keeps the first and last day of every time and does not revive finished
  ones. Advice about a moved time appears only for a time added today, as a question.
- Midnight and lost connection: open forms keep their input, the day changes only after an
  answer from the server, old data is marked as such and cannot be used for marking.
- Tests first failed on `336b8ac`: 30 server cases and 18 Web cases. The three gaps found
  by mutation testing are covered; all 14 server and 17 Web mutations are detected.
- Checks on disposable PostgreSQL 17: backend 163 passed, catalog speed test and Keycloak
  26.8.4 1/1 separately; Web 131/131 and both builds; migrations up and down, `verify.sql`,
  `verify_data.sql`, backup and restore; old and new code on schemas `0008` and `0009`.
- Edge: 30 checks across a real midnight with two profiles, one of them offline, plus the
  earlier scenarios (46 + 35 + 30). Screenshots exposed a broken frame around wrapped
  confirmations and a stale balance beside the question; both are fixed.
- The first CI run failed on one new test that gave two decreases the same moment and
  expected a fixed order. Only the test was wrong; the schema digest matches on Linux.
- Speed on 300,000 ledger rows: finding the decreases takes about 0.3 s.
- Limits: a decrease made after the dose only gets a reminder; leaving the tab still
  clears open forms for privacy; server code `336b8ac` does not have the new protection,
  so keep the schedule `off` or `read_only` after such a rollback.

## 2026-12-25 - stage 6.1 completed in `development`

- [PR #13](https://github.com/Tilekich/TiMed/pull/13) merged with a merge commit,
  `a23a4b5c156b65918838fbce7944a362ffc2710f`, from the reviewed head
  `b417534c7515b08c5d9c1998efe8a9b130273e48`. The merged tree is identical to the
  reviewed one. `main` (`875f79d`) and production are unchanged.
- The server schedule is off by default (`TIMED_SCHEDULE_MODE=off`) and has not been
  enabled for anyone.
- Independent review, round 1 on `9270a82`: REQUEST_CHANGES with 1 P1, 6 P2 and 13 P3.
  Round 2 on `b417534`: PASS. All P1 and P2 are closed, 11 P3 are closed and 2 are
  accepted as partly closed; 9 new P3 were recorded for later.
- After the merge: Web 113/113 and both builds locally; the `Tests` workflow, started by
  hand on `development`, passed (backend 126 passed, 2 skipped; Web 113/113), as did the
  secret scan and the Vercel deployment. The two skipped tests passed before the merge on
  the same code: Keycloak 26.8.4 1/1 and the catalog speed test.
- Required before the schedule is enabled for real users:
  1. readiness must check the schema version, with one documented deployment order;
  2. the server must guard against a second debit after a manual decrease, including a
     stale page and a mark made after midnight;
  3. the interface must not suggest removing other scheduled doses;
  4. the change of day must not discard entered data or report an update that failed.
- Also before the pilot: three missing regression tests found by mutation testing, the
  retention period of the intake history, physical phones, a real screen reader and
  PostgreSQL TLS. The `Tests` workflow does not run by itself after a merge.
- Next: stage 6.2, receipts on the server. Not started; it needs its own approval.

## 2026-12-25 - stage 6.1, fixes after the independent review

- The first independent review of [PR #13](https://github.com/Tilekich/TiMed/pull/13)
  asked for changes. Every reproduced defect first got a regression test that fails on
  `9270a82`: 18/18 backend cases and 19 Web cases failed there and pass now.
- Migration `0009` (not applied to any real database, so edited in place): the history
  records exactly the command bound to the transaction (`sync.bind_command`) and a
  deferred check requires it to be applied and to match the ledger; indexes for account
  erasure; the upgrade stops while commands are unfinished.
- `TIMED_SCHEDULE_MODE=off|read_only|on` replaces the Boolean switch. Results of earlier
  commands and transfers stay available in every mode.
- Transfer: every dose of the first day needs an explicit answer, today's manual
  decreases are shown and must be explained, and the server refuses if one was missed.
  An unanswered transfer is settled through `/legacy-schedule/resolve` before another
  choice is sent, also after a page reload.
- Plans: a plan or time ends no earlier than its last mark, including transferred ones.
  A new time does not ask again today for a dose already taken, unless an additional
  dose is confirmed. A dose change keeps zone, visibility and reminder leads.
- History: newest events first with pages; undone marks outside a shortened plan stay
  reachable. A page left open past midnight reloads before marking.
- `database/verify_data.sql` checks a filled database without writing. `verify.sql` keeps
  all its checks, refuses a filled database, and now proves that an unbalanced intake is
  refused because of the ledger.
- New `.github/workflows/tests.yml` runs Web tests, both builds and the backend suite on
  PostgreSQL 17 for pull requests. Its first run failed before the backend tests: the
  design schema creates roles that the job had already created. The schema is now
  checked first.
- Checks on disposable PostgreSQL 17: backend 126 passed in four groups, plus Keycloak
  26.8.4 1/1 and the catalog speed test; `verify.sql` on the bare schema and on `0009`;
  `0008 → 0009 → 0008` gives the same schema; backup, restore and `verify_data.sql` on
  the restored copy. Web 113/113, both builds, viewport audit without errors.
- The negative and concurrent scenarios of the review were repeated and passed. Erasing
  an account with 10,950 doses beside 300,000 foreign events took 1.8 s; the review had
  to cancel it after 45 s. With 300,000 foreign ledger rows it took 3.9 s.
- Edge with the real API and a synthetic identity provider: 35 checks of the transfer
  day, 46 of the whole schedule, 30 of the rollback through `read_only`, `off` and the
  server from `6a75cea`. An imported 10 decreased by hand to 9 stays 9 after the transfer.
- Not verified: physical phones, a real screen reader, PostgreSQL TLS. Midnight is
  covered by a unit test with a simulated clock only.
- Next: a second independent review. No merge, and no work on 6.2, without approval.

## 2026-12-25 - stage 6.1, server schedule, review pending

- Branch `feature/schedule` from `development@6a75ceac01eb8f8edbbf1fb0b99e44e18e287c2b`.
  Stage 6.1 was approved after an independent review of the plan. No merge,
  no changes to `main` or production; stage 6.2 has not started.
- Migration `0009_schedule`: days for each time, `intake_events`,
  `transferred_slots`, `prior_intakes`, one active debit per dose instead of
  one debit ever. `check_intake`, `apply_delta`, `guard_batch` and
  `erase_account` are unchanged. A downgrade is refused once a plan exists.
- Checks on disposable PostgreSQL 17: the 84 earlier backend tests passed on
  `0009` without changes; the unmodified `verify.sql` passed (`ROLLBACK`);
  `0009 → 0008 → 0009 → base → 0009` passed. Web 86/86 and the default build passed.
- `backend/timed/inventory/schedule.py` and `schedule_routes.py`: plan, time and
  intake commands through the existing command protocol, plus `GET /plans`,
  `GET /intakes` and `GET /intakes/{id}/events`. `changes.py` holds the version
  and ledger helpers moved out of `commands.py`. `TIMED_SCHEDULE_ENABLED` is off
  by default; `resolve_only` works regardless. `tests/test_schedule.py`: 11/11.
- A take does not carry a batch version: the dose is fixed by the plan and the
  batch is checked under the lock. The version of the intake itself is required.
- `backend/timed/legacy_schedule.py`: transfer of local reminders after the 5.4
  cutover. Marks before the transfer are stored as `imported` or `declared` and
  never create stock movements; each reminder moves once. The user chooses all
  history or only the transition day.
- `tests/test_schedule_database.py` 8/8 and `tests/test_legacy_schedule.py` 5/5:
  direct concurrent debits, foreign keys, version growth, account erasure,
  refused downgrade, backup and restore, forged input, midnight replay, and the
  cutover barrier for every new command. The backup test depended on running
  before the staging restore test, which shares its database; it now removes the
  empty version table itself.
- Web: `web-schedule-ui.js` (today, dose, plans, history), `schedule-transfer.js`
  (grouping and counting of local reminders), the transfer step in
  `migration-preview-ui.js`. The screens appear only when the server schedule is
  on; otherwise the previous placeholder stays. A schedule failure does not hide
  the cabinet. Local keys are only read. Web 95/95.
- Edge headless with the real API, a synthetic identity provider and disposable
  PostgreSQL: import, cutover, transfer with a lost answer, take, undo, miss, a
  stale form, a lost answer with a page reload, plan create/change/share/end, history
  before the plan, a second account, keyboard, widths 320-1440. It found one bug
  that unit tests missed: a field named `item` is shadowed by
  `form.elements.item`, so no plan could be created. Fixed.
- Rollback with real rows in all six schedule tables: flag off, then the server from
  `6a75cea` on `0009`, then the new server again. Stock reads, credits, debits and
  the import receipt worked at each level and no schedule row changed. Schedule
  functions were unavailable (409/404, old server 404/422). After the return the old
  command replayed without a second debit and undo worked. So data survives, but
  users who switched have no schedule while the old version runs.
- Final checks: backend 108 passed in three groups plus Keycloak 26.8.4 1/1 on `0009`;
  catalog speed test passed separately; `verify.sql` and the migration cycle passed;
  Web 95/95; both Vite builds; viewport audit 36 rows without errors.
- Not verified: physical phones, a real screen reader, PostgreSQL TLS.
- Docs: new `docs/SCHEDULE_API.md`; roadmap split into 6.1-6.5; HANDOFF and related
  documents updated. Last code commit: `b54815a`.
- Next: independent review of the Draft PR. Do not start 6.2 or merge without approval.

## 2026-12-25 - repository security hardening, review pending

- Prepared from `development@3a9873fc71e59ef2110f15c05d21ab216dee3364`.
  `.gitignore` now excludes local credentials and backup paths while
  preserving `.env.example` and SQL migrations. `git check-ignore` verified
  38 excluded and 7 permitted paths, and no existing tracked file is ignored.
- Added a version-checked Gitleaks pre-commit hook and a read-only GitHub
  Actions workflow with a pinned checkout action, pinned Gitleaks release
  and verified SHA-256. The local hook accepted safe staged content and
  rejected a staged synthetic token; `actionlint` passed.
- `vite.config.js` explicitly exports only the two public feature flags
  and retains Vite's base path. Web **86/86** and both builds passed.
  A build-time test injected 16 synthetic values: neither bundle exposed
  any; the negative control with unrestricted `VITE_` exposure found four.
- No server changes or production deployment. Next: review the proposed
  changes before enabling the workflow on GitHub. Stage 6 has not started.

## 2026-12-24 - stage 5 complete on development

- [PR #11](https://github.com/Tilekich/TiMed/pull/11) merged into
  `development` as `0b56710232156c631f4de3c99555636cf2fb3321` from the
  approved HEAD `6eb39b8191a19661c24aead850cfda3fe037698c`. GitHub checks
  `Vercel` and `Vercel Preview Comments` passed. The merge commit has the
  approved HEAD as its second parent and exactly the same tree as that HEAD.
- Final [independent review](docs/LEGACY_CUTOVER_REVIEW.md#итоговое-независимое-ревью-6eb39b8):
  PASS, all seven findings closed; H-03 and marker recovery confirmed.
  After syncing local `development`, an archive of the merge commit passed
  Web **86/86** and both Vite builds (default local and server with cutover
  enabled only for the build). The prior backend **86/86** and targeted
  **38/38** were not rerun; the merge did not change the reviewed server tree.
- Closure recorded in `HANDOFF.md`, `docs/DEVELOPMENT_ROADMAP.md`, and
  `docs/LEGACY_CUTOVER_REVIEW.md`. Genuine BFCache restoration remains
  unverified. Cutover is off by default and requires a documented managed
  HTTPS origin. All production release checks and archive-retention
  requirements remain open as documented. No changes to `main`, production
  or real data. Stage 6 has not started and awaits separate authorization.

## 2026-12-24 - stage 5.4, R-02 (H-03)

- Starting HEAD `fe583e1d1485dc4853bef5d9b49cda62c68d688a` on
  `feature/legacy-cutover`. The independent FAIL on that HEAD is saved
  in `docs/LEGACY_CUTOVER_REVIEW.md`; six findings, including M-02, stayed closed.
- `js/web-inventory-ui.js` uses the captured workspace signal for the
  dispatched activation and follow-up account check. Replacement of the
  workspace cancels those requests; closing or reopening the sheet and
  changing its inputs only cancel sheet work. The original POST outcome
  still reaches the fence; marker classification and storage code are unchanged.
- `js/app.js` and `css/main.css` hide the private view and sheet throughout
  verification. The view returns only after confirming the same account
  in the same workspace. Request failure, timeout, or account mismatch
  clears the view without settling pending server operations.
- `tests/legacy-cutover.test.js` covers cancellation before the POST reply
  and during verification, a reopened sheet, a network failure, a late
  verification after replacing the workspace for the same account, and
  restoration after confirmation. Four cancellation cases failed before
  the lifecycle fix. Web **86/86**, both Vite builds, and Chrome viewport
  **36/36** (no JS errors) passed.
- Backend unchanged; the prior full **86/86** and independent targeted
  **38/38** were not repeated. A fresh disposable database was migrated
  to `0008` for Chrome HTTPS with PostgreSQL and Keycloak.
- Chrome HTTPS passed **11/11** targeted cases: concealed views while
  waiting, account change, changes to consent/profile/source, close and
  reopen, network failure and timeout, workspace replacement, confirmed
  same account, and retry after losing a committed response. Revocation,
  replay, relogin, and source-key preservation also passed in the existing
  browser scenarios. Gitleaks staged scan and `git diff --check` passed.
- Next: independent H-03 re-review in
  [Draft PR #11](https://github.com/Tilekich/TiMed/pull/11). No merge,
  production rollout or stage 6 work.

## 2026-12-24 - stage 5.4, R-01 (H-03 and M-02)

- Starting HEAD `e65e0a191d63cf860631fac10076389f98ff932b` on
  `feature/legacy-cutover`. The repeat independent FAIL and the five
  closed findings are recorded in `docs/LEGACY_CUTOVER_REVIEW.md`.
- `js/web-inventory-ui.js` rechecks the active account after a cutover
  POST returns 404. The existing workspace cleanup clears the private
  report, receipt and profile and aborts view requests. Pending
  operation records are preserved. Late replies cannot clear a newer
  workspace.
- `js/legacy-cutover.js` now classifies the original activation response.
  Only an explicit API refusal can remove a marker created by that
  attempt. Generic 404s and network failures are uncertain; a refusal
  on retry cannot remove the marker of a previous attempt.
  `js/migration-preview-ui.js` delegates that decision to the fence.
- `tests/legacy-cutover.test.js` reproduces the change of account after
  both `/v1/me` preflights. It failed on the starting code. Web **79/79**
  now passes, including a retry after response loss, an unclassified 404,
  revocation at dispatch, and a late response after workspace refresh.
- Both Vite builds passed; Chrome viewport **36/36**, no JS errors.
  Chrome HTTPS with disposable PostgreSQL and Keycloak verified the
  first 404 removes its marker and clears account A; a 404 after a lost
  committed response preserves the marker and recovers when A returns.
  A late 404 leaves the refreshed account B workspace intact. Revocation,
  replay, close/reopen and relogin also passed. Original keys were unchanged.
- Backend **86/86**, no skips (351.47 s) on disposable PostgreSQL and
  Keycloak. `database/verify.sql` passed (`ROLLBACK`); Alembic
  `0008 → 0005 → base → 0008` passed on a separate disposable database.
  Gitleaks staged scan and `git diff --check` passed for the fix.
- Next: independently review R-01 and response-loss recovery in
  [Draft PR #11](https://github.com/Tilekich/TiMed/pull/11). `HANDOFF.md`
  points to the review. No merge, production rollout, or stage 6 work.

## 2026-12-24 - stage 5.4, independent review fixes

- Starting HEAD `d00f7638b5bae498a39b7c5671be30b5c0e52775` on
  `feature/legacy-cutover`. The original FAIL and its evidence are archived
  in `docs/LEGACY_CUTOVER_REVIEW.md`; `HANDOFF.md` points to a fresh review.
- H-01: reload managed local state on lock acquisition (including restored
  pages); `inventory-data.js` compares the raw snapshot before save/reset.
  Chrome reproduced `2.25 → 1.25` before the fix; the handoff now preserves
  `2.25`. Dispatching the persisted page lifecycle in Chrome exercised
  reacquisition (`2.25 → 3.25`); genuine BFCache restoration was not observed.
- H-02/H-03/M-02: `web-inventory-ui.js`, `migration-preview-ui.js` and
  `legacy-cutover.js` resolve pending commands, clear private state on 401
  and gate dispatch before creating a fence. `inventory/routes.py` and
  `commands.py` serialize result-only recovery, including retirement of an
  unapplied ID, under the normal group lock and authorization checks.
  Chrome verified import preflight, read-only recovery, a late retry with
  no stock change, and logout between review and activation without a new
  fence or stale private view. A lost HTTP 200 retains the fence; replay,
  closing/reopening the page and logging in again recovered the same mode.
- M-01: `auth/routes.py` and `legacy_cutover.py` bind unused reviews to the
  current session, including distinct Web handles for one Keycloak SSO
  session. Regression tests failed against the HEAD and then the original
  sid-only binding. Completed activation remains idempotent after relogin.
- M-03/L-01: the cutover plan records managed-origin admission checks;
  `scripts/viewport-audit.mjs` waits for the actual DOM. With a 1.6-second
  synthetic delay the original audit failed and the fixed audit passed
  36/36 with no JS errors. All checks use disposable data and services.
- Final verification: one clean backend run **86/86**, no skips, on fresh
  PostgreSQL 17.12 databases and Keycloak 26.8.4; Web **73/73** and both
  sequential Vite builds passed. `database/verify.sql` ended in `ROLLBACK`;
  `0008 → 0005 → base → 0008` passed on a disposable database. The backend
  suite also verified the active-cutover downgrade guard and account erasure.
  Final Chrome HTTPS runs passed H-01, H-02, H-03, M-02, response loss,
  replay, close/reopen and relogin with unchanged source keys. Gitleaks
  staged scan and `git diff --check` passed.
- Next: repeat independent review of the new checkpoint in Draft PR #11,
  including the recovery transaction and managed-origin admission. No merge,
  production rollout, retention decision or stage 6 work.

## 2026-12-24 - stage 5.4, final reconciliation and cutover

- `feature/legacy-cutover` from `129c17230a5b4981c80d247aab776abf940caaa6`.
- Added per-row reconciliation against the receipt, exact opening versus
  subsequent movements, `0008_legacy_cutover`, and an explicit
  browser-bound cutover. Browser writes use Web Locks and a separate
  durable fence; inventory mutations honor cutover under the group lock.
- Final Backend 84/84 on disposable PostgreSQL/Keycloak, including the
  active-downgrade and account-erasure regressions. `database/verify.sql`
  and Alembic rollback to `0005_catalog_api` and `base` passed. Web 68/68,
  both sequential Vite builds, 36 viewport scenarios and Gitleaks passed.
- Edge HTTPS with real PostgreSQL and Keycloak: exact opening balance,
  a live guest writer blocked cutover, a lost switch response was
  replayed, a fresh login recovered server mode, and legacy keys
  stayed byte-for-byte unchanged.
- [Draft PR #11](https://github.com/Tilekich/TiMed/pull/11) is the review
  checkpoint. Next: independent review, especially the managed-origin
  deployment boundary. No production flags, retention decision or
  stage 6 work.

## 2026-12-24 - stage 5.3 merged on development

- [PR #10](https://github.com/Tilekich/TiMed/pull/10) merged at
  `3350b7f22668e0d45eef7ce5e062abdfb29f190f` from approved head
  `6484d5a672cb3735ad7f06f0c255fad3dcff0447`. GitHub reported no
  conflicts; Vercel and Vercel Preview Comments passed. Local
  `development` was fast-forwarded to the merge commit.
- The approved head passed Backend 79/79, Web 64/64, both sequential Vite
  builds, schema verification and migration rollback, Edge end-to-end
  and viewport checks, and Gitleaks. Web 64/64 and both sequential Vite
  builds passed again on `development`. This closeout only changes docs.
- Recorded production gates: approved finite retention and receipt
  handling, monitored automatic purge, backup/WAL retention and restore
  without resurrecting deleted history, and verified production logging.
  Import remains disabled in production; no retention term was approved.
- Next: agree the [stage 5.4 plan](docs/LEGACY_CUTOVER_PLAN.md) for final
  reconciliation and explicit cutover, including the supported old-client
  write boundary. No stage 5.4 or 6 implementation.

## 2026-12-24 - PR #10 final review

- Reviewed `b74825ddd0e4b7836e5267743c16714ca7dfcf24`. Fixed destructive
  downgrade on a populated import schema, added authenticated bounded
  streaming and admission limits, stricter JSON validation, fixed-hour
  retention and bounded physical purging. The existing privacy role can
  purge expired history without schema-owner credentials. Account erasure
  now removes the private history and receipt instead of tripping a FK.
  Retention terms remain a proposal.
- Final Backend 79/79 on disposable PostgreSQL/Keycloak. `database/verify.sql`
  and rollback to `0005_catalog_api` and `base` passed. Regressions cover
  a refused populated downgrade and an empty downgrade that preserves
  stock. Web 64/64, both sequential Vite builds and Gitleaks passed.
- Edge HTTPS verified an exact fractional opening, response loss and retry,
  receipt recovery in a new session after closing the tab, archive deletion
  and byte-preserved localStorage. Existing local preview and 36 viewport
  scenarios passed.
- Verdict: PASS after fixes. Next: owner reviews the updated PR, separately
  agrees retention, purge monitoring and backup handling before enabling.
  No production changes, merge, stage 5.4 or stage 6 work.

## 2026-12-24 - stage 5.3, transactional legacy import

- `feature/legacy-import` started from `885a157d25b22788fba29ce778c795b4d259f246`.
- Added revision `0007_legacy_import`, API and Web confirmation flow.
  Used the existing inventory transaction/ACL lock, rechecked revocation
  after lock acquisition, verified inventory and opening movements in the
  transaction, and added an immutable receipt plus owner-only expiring
  archive. Receipt uniqueness is one successful import per account.
- First targeted PostgreSQL run: 7/7. Added transactional read-back,
  target-cursor binding and fault/expiry regressions. Final PostgreSQL and
  Keycloak suite 73/73; schema verification and Alembic rollback to
  `0005_catalog_api` and `base` passed in disposable databases. Web
  64/64 and both sequential Vite builds passed. Gitleaks found no leaks.
- Edge HTTPS exercised consent, explicit month precision, loss of the
  response after commit, replay, archive read and deletion, and unchanged
  localStorage. Two batches produced one exact fractional `opening`.
  Local preview and 36 viewport scenarios passed; no physical devices used.
- Documented API/body limits and separately proposed retention terms.
  Import is disabled by default and a plan with history requires an
  explicit finite retention setting. Next: PR review and retention
  decision; no production import, catalog publication or 5.4/6 work.

## 2026-12-24 - stage 5.2 merged on development

- [PR #9](https://github.com/Tilekich/TiMed/pull/9) merged from approved
  head `89c90209b6894840881be5931014668eba6671d8` at
  `61d125f1b0420e26eb717acd5e0b5d5c01df63ef`. GitHub reported no
  conflicts; Vercel and Vercel Preview Comments passed. Local
  `development` was fast-forwarded to the merge commit.
- Reviewed head had Backend 61/61, Web 62/62, both sequential Vite
  builds, 36 Edge viewport scenarios, authenticated GET-only browser
  reconciliation, and Gitleaks green. Web 62/62 and both sequential
  builds passed again on `development`. No application code changed
  in this closeout.
- Closeout changes: `PROGRESS.md`, `HANDOFF.md` and the detailed
  plan in `docs/DATA_MIGRATION_PLAN.md`. Next: approve the import
  contract, first-release constraints, and archive retention policy
  before implementing 5.3. No import or archive was run.

## 2026-12-24 - PR #9 final review

- Reviewed `d3570ea26a526ce0cacd1022718000ecf607b54d` on
  `feature/migration-preview`. Hardened downloaded backup validation,
  limited service metadata in backup and report, bounded reconciliation
  to the displayed personal cabinet, refreshed repaired sources, and
  guarded existing place icon rendering on the path to the preview.
- Backend 61/61, schema verification and Alembic rollback passed in
  isolation. Web 62/62, both Vite builds (sequential), Gitleaks,
  `git diff --check`, and 36 Edge viewport scenarios passed.
- Edge with real Keycloak/FastAPI/PostgreSQL verified retry after
  cancellation and invalidation during a local-source or account
  change. All 22 API requests in the comparison scenario were GET.
  Local and server-mode checks confirmed unchanged source keys and a
  readable downloaded backup. One browser test run overlapped a Vite
  hot reload; the rerun on stable sources passed.
- Review verdict: PASS on the corrected PR head. Next: repository
  owner decides on merge. No import or stage 5.3 work.

## 2026-12-24 - stage 5.2, backup and migration preview

- `feature/migration-preview` is based on `development` and
  `origin/development` at `62c63e1c419a437458f1e08de74a12f51658138e`.
- Implemented read-only source selection, a verified profile export,
  validation before legacy normalization, and opt-in GET-only personal
  cabinet reconciliation. Changes are in `js/migration-preview.js`,
  `js/migration-preview-ui.js`, the existing app, Web adapter and
  sheet CSS, `tests/migration-preview.test.js`, and migration docs.
  Local, backup and guest sources stay separate. Missing expiry and
  unknown precision are reported; ambiguous records are not repaired.
- Backend 61/61 on isolated PostgreSQL and Keycloak. The first run
  needed `OPENSSL_CONF` pointing to the existing OpenSSL configuration.
  Schema verification and Alembic rollback also passed. Web 61/61
  and both Vite builds passed; the builds were run sequentially after
  concurrent runs hit a Windows lock on the shared OCR asset.
- Edge at 320 px in both Vite modes verified profile and guest
  isolation, damaged JSON, escaped data, real JSON download/checksum,
  repeatability, cross-tab invalidation and byte-preserved localStorage.
  The HTTPS run with live Keycloak/FastAPI/PostgreSQL canceled an
  in-flight comparison and completed the retry. All 11 API requests
  during the authenticated comparison scenario were GET. The existing
  viewport audit passed from 320 to 1440 px; physical devices were
  not tested.
- Gitleaks and `git diff --check` passed on the staged changes.
  Next: open a PR into `development` for review. No import,
  archive creation or catalog release was run. Stage 5.3 requires
  separate approval.

## 2026-12-24 - stage 5.1 merged on development

- [PR #8](https://github.com/Tilekich/TiMed/pull/8) was merged into
  `development` at `b753df653977e54c83e76e7bbcf59a85baae46c9` from
  approved head `b334417`. GitHub reported no conflicts, successful
  Vercel preview checks and no configured required checks for this merge.
- The merged Web adapter is opt-in. Guest data and the legacy storage
  keys remain separate from server inventory. Pending commands survive
  tab closure and are replayed only under the verified owner. Final review
  passed backend 61/61, Web 55/55, both Vite builds, isolated browser
  verification and Gitleaks. No real catalog was published.
- This closeout updates only `PROGRESS.md` and `HANDOFF.md`. Stage 5.2
  is planned, not started: one selected local profile, a verified local
  backup and a read-only reconciliation report. No import or activation
  of server writes from legacy data in that preparatory step.

## 2026-12-24 - stage 5.1 final review

- Reviewed [PR #8](https://github.com/Tilekich/TiMed/pull/8) at `45affd4`
  against `development@74a2743`. The original tab-local command record
  could be lost on close or logout, and separate tabs could reserve
  different UUIDs for overlapping attempts.
- Pending commands now reserve a single IndexedDB slot atomically per
  account and household before sending. A terminal server acknowledgement
  settles only the matching UUID; logout and account changes do not discard
  unresolved work. The verified owner can retry from a reopened tab.
  Added regression tests for concurrent reservations, stale responses and
  definitive request validation; verified identity again before presenting
  inventory or movement history.
- Added explicit guards for local-only mutations in server mode and an
  explanatory note in the read-only name field. Backend 61/61 on
  PostgreSQL and Keycloak; schema verification and Alembic rollback
  passed. Web 55/55 and both Vite builds passed. Edge end-to-end verified
  replay from a new tab without a duplicate movement, cookie flags,
  escaped display names, account isolation, version conflicts, outage and
  intact legacy storage. Gitleaks found no secrets. Next: await separate
  approval to merge. Stage 5.2 has not started.

## 2026-12-24 - stage 5.1, Web API adapter

- `feature/web-api-adapter` starts from `development@74a2743`. The
  existing Vite UI uses the local or server adapter in
  `js/inventory-data.js`. The explicitly enabled Web server mode adds
  OIDC login/registration/logout, personal inventory and catalog search,
  batches, places, expiry, stock movements and movement history.
- Browser sessions use HttpOnly cookies. Account changes clear the older
  view and invalidate in-flight reads. A pending command is stored for
  its account and household in the current tab and can be retried with
  the same UUID and body after a lost reply; conflicts require a fresh
  read and explicit action. Server failures do not select local storage.
- The separate guest workspace in the enabled build does not change the
  existing `timed.mvp.v2` or backup. The default local-only build remains
  available. Schedule and receipts stay local; legacy transfer and the
  private history archive are deferred.
- Added adapter/auth regression tests and the
  [configuration and verification guide](docs/WEB_API_ADAPTER.md).
  Backend 61/61 on PostgreSQL 17.12 and Keycloak, including schema check
  with rollback and migration rollback/re-apply. Web 52/52 and both Vite
  build modes passed. Isolated Edge + Vite + FastAPI + PostgreSQL +
  Keycloak verified guest inventory and receipt UI, actual registration
  and logout/login, account separation, catalog selection, exact expiry,
  stock and history, a lost reply followed by retry after reload, version
  conflict and outage. Gitleaks found no secrets in the changes.
  See the handoff for the boundary with stage 5.2.

## 2026-12-24 - stage 4 complete on development

- [PR #7](https://github.com/Tilekich/TiMed/pull/7) was merged into
  `development` at `9fd2932b3261266fe17982b6ff3a03d4d98f894b` from the
  approved head `7cbd26f`. GitHub reported no merge conflicts, no required
  checks configured for the target, and successful Vercel preview checks.
- Stage 4 is complete in `development`: closed normalization (4.1), the
  release-scoped catalog API (4.2), and the transactional inventory API
  (4.3). Alembic head is `0006_inventory_api`. Final reviewed code passed
  56/56 backend tests with PostgreSQL 17.12 and Keycloak, 46/46 Web tests,
  Vite build, schema verification with rollback, and migration rollback and
  re-apply. No real catalog was published.
- This closeout changes only `PROGRESS.md` and `HANDOFF.md`. Stage 5 is
  awaiting a separate implementation request. Start with the Web adapter
  contract and opt-in legacy import design; settle the private archive format
  before transferring history. See the [roadmap](docs/DEVELOPMENT_ROADMAP.md)
  and [localStorage migration plan](docs/DATA_MIGRATION_PLAN.md).

## 2026-12-24 - stage 4.3 final review

- Reviewed [PR #7](https://github.com/Tilekich/TiMed/pull/7) at `90f5ca0`
  against `development@5e9c801`. The ledger, expected-version checks, group
  lock, transactional RLS and OIDC session behavior preserve the approved
  database contract.
- Fixed `0006` so a separate upgrade from `0005` cannot install the catalog
  eligibility function as a superuser, a BYPASSRLS role or an unrelated
  owner. Corrected the command OpenAPI schemas for domain and HTTP/validation
  errors. Added regression coverage for ownership, grants and downgrade with
  existing stock, plus both response shapes for `404` and `422`.
- Baseline: 54/54 backend. After the fixes: 56/56 backend on PostgreSQL
  17.12 and Keycloak, including 11/11 inventory tests. A separate upgrade
  from `0005` rejected the cluster superuser and succeeded as the schema
  owner; rollback to `0005`, re-upgrade, `database/verify.sql` with rollback,
  and downgrade to `base` passed. Web 46/46 and the Vite build passed;
  Gitleaks found no secrets in the fix. Next: await approval to merge
  PR #7. Stage 5 has not started.

## 2026-12-24 - stage 4.3, inventory API

- `feature/inventory-api` starts from `development@5e9c801` (PR #6).
  Added read endpoints for cabinets, places, medications, batches, balances
  and movement history, plus commands for place management, batch creation,
  relocation/expiry updates, credits and debits. A new item and its first
  batch are atomic. Expiry is explicitly entered; catalog selection checks
  the released projection and does not fill expiry.
- Reused the existing group/batch locks, OIDC transaction actor, RLS,
  version checks, command outcomes and append-only ledger. Revision
  `0006_inventory_api` only adds the narrow place update grants, catalog
  eligibility function and `pack` reference unit. No direct balance writes.
- PostgreSQL 17.12 and local Keycloak: 54/54 tests, including all 45
  baseline tests and nine inventory cases. Coverage includes concurrent
  credits/debits and retries, rollback on a deferred failure, negative
  stock prevention, catalog admission, browser origin and membership
  revocation while a writer is blocked. `database/verify.sql` passed
  with rollback; Alembic downgraded to `0005`, reapplied `0006` and
  downgraded to `base` on a separate disposable database. Web 46/46 and
  Vite build passed. Gitleaks found no secrets in staged changes.
  All inventory/catalog fixtures were synthetic.
- Changed `backend/timed/inventory/`, auth route/service and app router
  wiring, `backend/tests/test_inventory_api.py`, the Alembic revision,
  [inventory API contract](docs/INVENTORY_API.md), architecture, roadmap
  and handoff. Frontend and `main` are unchanged. GitHub CLI has no
  authenticated session here. Next: open and review the 4.3 PR from the
  local branch when authenticated; wait for approval before merge and
  for a separate assignment before stage 5.

## 2026-12-22 - stage 4.2, catalog API

PR #5 was conflict-free and merged at `42d39b1` after 17 PostgreSQL
normalization/staging/restore tests, 46 Web tests, Vite and a clean
Gitleaks scan. `feature/catalog-api` introduces a separate catalog
reader, market-scoped search/detail functions and a conservative GTIN
lookup. Migration `0005_catalog_api` grants only public-projection
functions to a dedicated read-only login, seals published evidence and
keeps restricted sources indistinguishable from unknown codes.

- 45/45 backend tests on PostgreSQL 17.12 and Keycloak, including the
  original `database/verify.sql` separately with rollback. Verified
  publish/license/freshness/registration/retirement gates, global
  review invalidation, provenance restrictions, cursor pagination and
  direct database denials. No regional data was loaded or published.
- Initial synthetic search timed out with 30,000 products. Added the
  package/market claim index and a bounded admission check per candidate.
  PostgreSQL plans used prefix indexes and indexed GTIN. Local API p95:
  100 ms by name, 21 ms by substance, 75 ms for the broad title search,
  22 ms for exact GTIN. See [catalog API](docs/CATALOG_API.md).
- Final review for [PR #6](https://github.com/Tilekich/TiMed/pull/6), code
  revision `d2611ca`: 45/45 backend tests rerun against PostgreSQL 17.12
  and local Keycloak, including the 30,000-product synthetic benchmark.
  `database/verify.sql` passed with rollback; Alembic upgraded to
  `0005_catalog_api` and downgraded to `base` on a separate empty database.
  46/46 Web tests, Vite build and dependency check passed. Gitleaks found
  no secrets in history. Frontend, reference DDL and `main` are unchanged.
- Stop at the stage 4.2 checkpoint in `development`. Follow
  [the new-session handoff](HANDOFF.md#возобновление-после-этапа-42);
  start another stage only on explicit instruction. Real catalog rights
  clearance and publication remain separate, and the
  [mandatory release checks](docs/DEVELOPMENT_ROADMAP.md#обязательные-проверки-перед-релизом)
  remain open.

## 2026-12-22 — stage 4.1, closed catalog normalization

PR #4 was conflict-free and merged at `1721b8e` after 14 PostgreSQL
staging/RLS/restore tests, 46 Web tests, Vite build and a clean Gitleaks run.
`feature/catalog-normalization` adds read-only KG/RU SQLite and Web JSON
adapters, a repeatable catalog projection and a manual GTIN review queue.
The local private checkout remains at `1fdc670`; both source copies passed
SHA-256, SQLite quick checks and FK checks.

- Full isolated PostgreSQL 17.12 load: 88,537 source/staging rows, 81,794
  technical products, 83,529 packages, 82,607 claims, 685 review groups, and
  zero published results. A deliberate RU batch fault left 44,032 rows
  committed; recovery processed 32,743 more. Full staging and normalization
  replay added no rows and did not change GTIN case revisions. Verified that
  API credentials cannot read closed packages. Original source hashes
  still match; no private data files were added to TiMed.
- PostgreSQL and Keycloak: 39/39 backend tests, dependency check passed.
  Web: 46/46 tests and Vite build. Frontend and `main` are unchanged.
- Next: review the stage 4.1 PR. Expert review, rights clearance, and
  publication were not performed; the existing release checks remain open.

## 2026-12-22 — stage 3.3, closed catalog staging

PR #3 passed its final audit and merged at `8eeb889`. Branch
`feature/catalog-staging` implements the remaining stage 3 roadmap item:
a closed, restartable snapshot loader following the approved source and
staging contract. Added the CLI under `backend/timed/ingest/` and a narrow
grant for checkpoint metadata in revision `0003_catalog_staging`.
The approved schema and catalogue release logic remain unchanged.

- 28/28 backend tests passed on PostgreSQL 17.12 and local Keycloak 26.8.4.
  Verified atomic batch rollback and resume with a different batch size,
  concurrent loads, zero inserts on retry, role separation, exact JSONB
  values and a synthetic `pg_dump`/`pg_restore` round trip to a separate
  empty database with replay. No actual registry snapshots were opened.
- 46/46 Web tests and Vite build passed; Web files and `main` are unchanged.
  Next: review stage 3.3. Production catalogue normalization and release
  are outside this stage. PostgreSQL TLS, physical Android/iOS and sync
  revocation remain mandatory before release.

## 2026-12-22 — stage 3.2, accounts and authentication

PR #2 was conflict-free locally and on GitHub and merged into `development`
at `b0d09f7`. Branch `feature/authentication` starts from that commit.
Selected self-hosted Keycloak with OIDC, PKCE, server-side Web sessions and
online token introspection. Revision `0002_authentication`, the auth module,
realm template, tests and [setup](docs/AUTHENTICATION.md) implement login,
registration, logout, profile and atomic personal workspace provisioning.

- 21/21 backend tests on PostgreSQL 17.12, including local Keycloak 26.8.4
  over verified HTTPS with synthetic accounts. Verified Web registration
  and sign-in, native PKCE, tampered and expired tokens, rejection of refresh
  tokens as credentials, local logout and provider-side revocation. PostgreSQL
  tests covered repeated and concurrent registration, RLS, single-connection
  reuse, account disablement and Alembic downgrade/reapply.
- Initial HTTP-only provider tests failed on Keycloak's Secure cookies, and
  the first HTTPS run exposed a missing `sub` mapper in the minimal realm.
  Switched the local provider to verified TLS and added explicit subject,
  audience and display-name mappers. Final dependency check passed.
- Web tests: 46/46, Vite build passed. Frontend, catalog, PostgreSQL v1.0 DDL
  and `main` are unchanged. Pending: PostgreSQL TLS, physical Android/iOS
  clients and access revocation through future sync endpoints.
- Final audit of PR #3: disabled broad Keycloak role scopes and service
  accounts in the realm template, and made Web logout invalidate pending
  login flows. Re-ran 22/22 backend tests, including live Keycloak over
  verified HTTPS and PostgreSQL RLS/revocation, plus 46/46 Web tests and
  Vite build. Gitleaks found no secrets in repository history. Local
  merge-tree and GitHub showed no conflicts. The
  [release gate](docs/DEVELOPMENT_ROADMAP.md#обязательные-проверки-перед-релизом)
  tracks the required outstanding checks.

## 2026-12-22 — stage 3.1, backend foundation

Base `development@a0254cc`, branch `feature/backend-foundation`. Added FastAPI,
SQLAlchemy, Alembic, local database settings and role provisioning under
`backend/` and `database/roles.sql`. The stage 3.1 request supersedes the
frontend-only restriction for this separate backend. The approved 37-table
DDL is unchanged; Alembic owns its transaction, and cluster roles are
provisioned once outside Alembic. Setup: [BACKEND_SETUP](docs/BACKEND_SETUP.md).

- PostgreSQL 17.12 on loopback with SCRAM: 14/14 backend tests. Verified failed
  upgrade rollback, install/reinstall of 37 tables, downgrade, runtime RLS
  on reused and simultaneous connections, and cleanup after exception,
  database error and SQL cancellation (`57014`).
- The approved `database/verify.sql` passed against the migrated schema and
  rolled back. Running it directly as cluster administrator initially hit
  an owner-sensitive trigger; the successful run used the object owner with
  temporary role memberships confined to the verification transaction.
- Both Uvicorn health endpoints returned HTTP 200 on the migrated database;
  readiness returned 503 in tests before migration, after downgrade and
  when connections were refused. Web tests: 46/46; Vite build passed.
- Final review of `189e269`: reran 14/14 backend tests on local PostgreSQL
  17.12, 46/46 Web tests, and the Vite production build. Web, catalog and
  deployment files match `development@a0254cc`; `origin/main` remained at
  `875f79d`. Reviewed the branch diff for credentials and private records:
  no secrets, private records or data exports found. Stage 3.1 uses only
  synthetic fixtures.
- Still pending: actual PostgreSQL TLS, verified API session identity and
  end-to-end access revocation with sync. Acceptance checks are listed in
  [BACKEND_SETUP](docs/BACKEND_SETUP.md#проверки-для-следующих-этапов).
  Next: review stage 3.1; await approval before starting another stage.

## 2026-12-22 — PostgreSQL architecture v1.0 accepted

[PR #1](https://github.com/Tilekich/TiMed/pull/1) merged into `development`
as `c349c9f` (reviewed schema at `9e03c35`). GitHub and local `git merge-tree`
confirmed a conflict-free merge. This revision is the PostgreSQL v1.0
baseline for future development. `database/schema.sql` and `database/verify.sql`
remain the reference DDL and checks for an empty PostgreSQL instance.

Before merge: 46/46 Web tests and Vite production build passed. The reviewed
revision passed PostgreSQL 17.12 checks for 37 tables, concurrent writes and
revocation, RLS and transaction identity; the 88,537-record trial import
rolled back. The [handoff](HANDOFF.md#архитектура-postgresql-v10) records the
remaining risks and conditions for resuming. Architecture work is complete;
resume only after explicit approval of the next stage. `main` was not changed.

## 2026-12-22 — PR #1 architecture review

Base `24c2dd2`, `feature/database-design`. Revised `database/schema.sql` and
`database/verify.sql`: stable items across refills, private plans, account
erasure, scoped roles, transaction identity, release expiry and ledger checks.
PostgreSQL 17.12: 37 tables, SQL assertions, concurrent stock/receipt/cursor
checks, role isolation and connection reuse passed. Fixed the risk of appending
registration evidence to sealed snapshots. Concurrent membership revocation
blocked a waiting runtime writer. Replayed 88,537 inputs with rollback, no new
GTIN claims on retry. Web tests 46/46 and Vite build passed. Updated design,
ERD, migration, GTIN policy, backend contract and roadmap. Shared ledger
references remain pseudonymous; stock changes can reveal usage indirectly.
Next: review PR #1 for retention policy and pool integration before any
implementation. No merge, production migration or application changes.

## 2026-12-22 — stage 2.1, pre-publication checks

Base `f536d25`, branch `feature/database-design`. Re-ran synthetic verification
on PostgreSQL 17.12 (36 tables) and checked independent sessions for concurrent
withdrawals, receipt uniqueness and cursor rollback. RLS checks covered an
editor, a reader, a separate household, an unset identity and a revoked member.
Results and remaining API/operational risks are in `docs/DATABASE_DESIGN.md`.
Next: development PR for review; no merge or implementation.

## 2026-12-22 — stage 2.1, local source verification

Base `35e25ca` on `feature/database-design`. Access to private data restored.
Verified snapshots at `1fdc670`, all 30 manifest checks, four SQLite databases,
14/14 data tests and 46/46 Web tests; Vite production build passed. Reproduced
the first-pass GTIN log except generation time. Secondary clinical categories
remain report-level evidence; no automatic medical decisions were made.
Updated schema, SQL checks and all seven design documents. Tested PostgreSQL
17.12 with synthetic checks and 88,537 input records in a temporary cluster;
83,518 package rows, 82,610 claims, 685 groups, no new claims on replay.
Rolled back and stopped the cluster. Next: review design and permissions,
verify expert annotations and concurrency before implementation. No push.

## 2026-12-22 — stage 2, database design (local review only)

Base `development@ea259b1`, branch `feature/database-design`. The stage 2 request
authorizes PostgreSQL design and isolated tests only. Added `database/schema.sql`,
`database/verify.sql`, and docs `DATABASE_AUDIT`, `DATABASE_DESIGN`, `DATABASE_ERD`,
`DATA_MIGRATION_PLAN`, `GTIN_RESOLUTION_POLICY`, `BACKEND_ARCHITECTURE`,
`DEVELOPMENT_ROADMAP` (`.md`). No frontend or production changes.
Node tests 46/46, Vite build passed. PostgreSQL 17.12 accepted 36 tables, 53 FKs;
synthetic transactional checks including RLS and GTIN revision invalidation passed.
Private data clone required GitHub authentication unavailable in this environment.
No restore, KG/RU verification or data tests performed. Next: authorized private
checkout, complete source audit and review the design before implementation.

## 2026-12-22 — development handoff

Base: `aa036a4`. Added `HANDOFF.md` and `.env.example` for a clean checkout.
Windows, Node 22.16: 46 tests passed, Vite production build passed.
Physical phone checks remain pending; follow `docs/PHONE_TEST_CHECKLIST.md`.

## Goal and constraints
Build a frontend-only Vanilla JS/Vite MVP from `TiMed_original.html`, preserving the design and existing local data. No backend, invented medical data, or unverified claims of device testing. The complete assignment is in `docs/IMPLEMENTATION.md`.

## Current stage

15 — Scanner zoom limit. The user confirmed the previous slider on a physical Android device. The shared scanner now caps zoom at `min(5, hardwareMax)`, retaining the camera minimum and step. Local checks: 46/46 tests and production build; Edge with synthetic video verified the 5× cap on an 8.5× camera, a lower 3.5× hardware limit, fractional zoom, autofocus constraints, EAN-13 and fiscal QR. This change is for the development Preview only; production remains `152fc20`.

### Stage 14

14 — Scanner zoom slider. The shared scanner uses one range input below the frame, with the reported camera bounds and step (`any` when no step is reported). The readout reflects the track settings; rapid input keeps the latest value and spaces hardware calls by at least 120 ms after the previous call. No zoom control appears when the camera exposes no usable range.

- Verified: 45/45 tests and production build. The [public development Preview](https://timed-git-development-tilekich-s-projects.vercel.app/) serves `232b1d0`; Edge synthetic video verified fractional zoom, rapid input without overlapping calls, autofocus constraints, matching crop, EAN-13, fiscal QR and an unsupported-zoom camera on the deployed Preview. Production `main` remains `152fc20`. Physical mobile verification is pending.

### Stage 13

13 — Scanner optics and zoom. Local rollback branch `backup/pre-scanner-zoom` points to the current production commit `152fc20`. The scanner prefers a labeled 1×/main rear lens and retries the default camera if the preferred device fails. It reads the track zoom range and actual value, applies supported 1×/2×/3× presets without dropping capture or continuous-focus constraints, and decodes the same centered crop that the video displays. The catalog, OCR, fiscal API and local storage are unchanged.

- Verified locally: 44/44 tests, production build, and 36 Edge viewport checks with no uncaught JS errors. Synthetic live video verified the zoom controls and focus constraints, EAN-13 outside/inside the visible frame, receipt QR and scanning without zoom. File scanning still recognized all seven tested EAN-13 images.
- Public [Vercel Preview](https://timed-git-development-tilekich-s-projects.vercel.app/) serves `development` at `0a1dfee` over HTTPS without sign-in. Synthetic live video verified EAN-13, receipt QR, zoom and no-zoom fallback on this Preview. Production and remote `main` remain at `152fc20`. Pending: user confirmation of rear lens, hardware zoom and autofocus on physical iPhone and Android before production release.

### Stage 12

12 — Demo catalog update: six EAN-13 entries appended to `data/medications.json`. The previous five entries are unchanged. Trombopol is 75 mg; the full Ecotex code is `4620006500098`. The Tatkhimpharmpreparaty Mukaltin label includes its manufacturer so the existing OCR hint for the original Mukaltin is preserved.

- Local checks: six new entries passed the existing catalog validator, EAN-13 check digits and barcode lookup. Tests 40/40 and production build passed.
- [Production Vercel deployment](https://vercel.com/tilekich-s-projects/timed/5Ftn1KuCzPQPFwVcoJVLJKnAxBuB) serves catalog-only commit `152fc20` on `timed-omega.vercel.app`. The public catalog matches the source (11 entries). Edge decoded six synthetic EAN-13 images and the existing Biovit barcode through the file scanner on production; all expiry fields stayed blank, with no uncaught JS errors. Physical camera testing remains pending.

### Stage 11

11 — P0 fiscal QR receipt import in local `feature/fiscal-qr-receipts` from `main` at `3f5fb13`. The real receipt gives public JSON with two goods (2 and 1 packs, 47 KGS) after removing the extra `?`; browser CORS requires the narrowly scoped `/api/fiscal-receipt` function. Camera, photo and link share the existing review; OCR remains the fallback, and duplicate warnings use a local receipt fingerprint.

- Verified: 40/40 automated tests, production build (77 modules), and 36 Edge viewport checks. Local production preview imported the real receipt by link, QR photo and synthetic camera; verified cancellation and track release, Tesseract fallback with a synthetic receipt, ordinary EAN-13, confirmation, duplicate warning, storage quota rollback and legacy backup.
- Released feature `6f38b63` through `development` (`5445a3c`) and production merge `b4e392f`. The published `backup/pre-fiscal-qr-receipts` branch points to the previous production tree at `3f5fb13`.
- [Vercel production](https://vercel.com/tilekich-s-projects/timed/GNErUEDTbYtiP3DVeejMRAeLwVvK) serves the release on the unchanged `timed-omega.vercel.app` domain. The real receipt returned two lines, quantities 2 and 1 and 47 KGS from the production function; invalid destinations returned HTTP 400, GET returned 405. On production, Edge passed 36 viewport checks with no uncaught errors, and verified import by link, photo and synthetic camera, ordinary EAN-13, OCR fallback and local saving. No rollback needed.
- The separate GitHub Pages workflow passed tests and build but still cannot find a configured Pages site; it does not affect Vercel. Extended OCR diagnostics and physical phone acceptance remain pending.

### Previous stage

10 — iOS scanner fix is live at [timed-omega.vercel.app](https://timed-omega.vercel.app/), release merge `b2c07bb`. `fix/ios-scanner` is published at `769853f`; `backup/pre-ios-scanner` preserves the pre-release `main` at `582e994`. The new scanner's camera and autofocus have **not** yet been tested on a physical iPhone 13 Pro Max.

## Stage 10 production release
- Pushed the fix and rollback branches to GitHub, fast-forwarded local `main` to `582e994`, and merged `fix/ios-scanner` without conflicts. The merged tree passed `npm.cmd test` (33/33), `npm.cmd run build` (76 modules), and the Git whitespace check. The catalog, OCR module and original HTML match pre-release `main`.
- Pushed release merge `b2c07bb` to `main`; [the Vercel production deployment](https://vercel.com/tilekich-s-projects/timed/G3YxG8npHUUijP6YKoQ5MnQnED29) succeeded via GitHub integration. The app, JS/CSS, decoder chunk, OCR worker/WASM and catalog returned HTTP 200 on the public HTTPS domain. The catalog still contains five entries, including Mukaltin. On production, Edge passed scanner switching, fallback and code detection with synthetic video; WebKit passed barcode scanning from files. No Vercel settings or workflows were changed.
- Pending: physical iPhone 13 Pro Max Safari camera, switching and optical focus; Android phone regression and OCR of a real receipt. Follow `docs/PHONE_TEST_CHECKLIST.md`.

## Stage 10 scanner fix
- The old selector exposed raw device IDs, duplicated the default rear option, and delegated `getUserMedia` and rendering to html5-qrcode. Now the selector has front and rear only; native capture distinguishes device access, video playback and decoding, checks the first frame, and stops rejected or superseded streams. It prefers a named main lens over virtual/ultra-wide/telephoto options when available; retry can use another rear lens. Continuous autofocus is requested only when advertised. Actual lens selection and optical focus are pending physical tests.
- `js/camera.js`, `js/barcode.js`, `js/barcode-decoder.js`, `js/app.js`, `index.html`, `css/components.css`: added native capture, two-way switching, local diagnostics, and live frame decoding. The same html5-qrcode release is pinned in `package.json`/`package-lock.json` because the public start API cannot consume an existing stream; the dedicated decoder module reuses its bundled ZXing/BarcodeDetector, with no second dependency. EAN-13, QR and Data Matrix behavior, file scan, the existing catalog and OCR module are preserved.
- Tests on the scanner branch: `npm.cmd test` 33/33 (five new native-camera tests in `tests/scanner-camera.test.js`); `npm.cmd run build` passed, 76 modules. Edge audit: 36/36, no runtime errors. Edge with a synthetic video stream and a mobile viewport passed failed default-rear fallback, front/back switching, alternate rear retry, focus constraint requests, live EAN-13/QR/GS1 Data Matrix through bundled ZXing, track release and receipt-camera capture. WebKit on Windows passed image barcode and synthetic receipt OCR tests; its media capture API was unavailable for the live-video test.
- The user's pre-fix physical iPhone 13 Pro Max Safari test found only the front camera working; Android worked in that baseline. `README.md` and the checklist describe the two options and diagnostics.

## Stage 9 production release
- The remote backup branch `origin/fix/ocr-ios` was checked at `d5922f7`. Its [Vercel Preview](https://timed-git-fix-ocr-ios-tilekich-s-projects.vercel.app/) served the reviewed app, OCR worker/WASM and Mukaltin catalog over HTTPS.
- Merged `fix/ocr-ios` into `main` from `2ae63d4`, then pushed `5d1a5c4` to GitHub. [Vercel deployment](https://vercel.com/tilekich-s-projects/timed/B3LgmGzwGKU99ikYaC8i38867FTz) reported success. No workflow or deployment settings changed.
- Pre-release verification on the merged tree: `npm.cmd test` passed 28/28; `npm.cmd run build` passed with 74 modules. Original HTML, medication catalog and storage module match the release base.
- Public production HTTPS served the expected HTML, JS, CSS, OCR worker, WASM and standalone medication catalog with HTTP 200. Verified the Mukaltin EAN `4700030360070`. WebKit smoke on production passed synthetic receipt OCR, JPEG EXIF and manual rotation, PNG/WebP, HEIC fallback, cancel/reselect and explicit-save gating.
- Physical iPhone acceptance and OCR of real pharmacy receipts remain **pending**. Run `docs/PHONE_TEST_CHECKLIST.md` on production, including the native camera/gallery, HEIC, expiry control, cancel/retry, a long receipt, and explicitly selected saves.

## Stage 9 regression review before Preview
- Reviewed `f00bc17` and restored access to every parsed candidate. The first 16 are shown by default, “Показать ещё” exposes the following batches without resetting edits; the save action is blocked until all batches are visible. Removed the parser's separate 300-source-line cutoff. No storage keys, schema, or migration changed.
- Refined filtering so plausible short or well-read unknown drug labels are kept without catalog substitution, even when a payment header or subtotal is present. Users still select and confirm explicitly and can add lines manually.
- Serialized photo preparation, used the native image path first, added a 25 MP source limit before canvas allocation, and release source images after drawing. Failed replacement preserves the previous photo. Native decode peak memory and HEIC support still require physical iOS testing.
- Changed `js/app.js`, `js/ocr.js`, `js/receipt.js`, `tests/ocr-ios.test.js`, `scripts/viewport-audit.mjs`, `README.md`, `docs/PHONE_TEST_CHECKLIST.md`. Final commands: `npm.cmd test` 28/28; `npm.cmd run build` passed (74 modules); Edge viewport audit 36/36 with no runtime errors. WebKit production-preview smoke: 37 rows opened 16→32→37, first-row edits survived, simulated quota failure left the stored state intact and retry wrote once; JPEG EXIF, PNG, WebP, HEIC fallback, cancel/retry and synthetic OCR passed.
- Follow-up `d5922f7` is on `origin/fix/ocr-ios`. The HTTPS Preview was verified before the production merge.

## Stage 9 device report and fixes
- The owner reported that a physical smartphone read a regular barcode and found Mukaltin in the JSON catalog. On iPhone, shooting/upload failed, OCR returned 39 meaningless candidates, uncertain rows were preselected, and the expiry field overflowed. The revised build still needs physical retesting.
- `js/ocr.js`, `js/camera.js`, `js/app.js`: native camera/file input and inline capture; explicit format errors and a native image decoder fallback; EXIF-aware decoding, corrected previews, bounded long-receipt canvas, grayscale and contrast in strips, Tesseract single-column mode and measured confidence, cancellable jobs and retry.
- `js/receipt.js`, `js/catalog.js`, `js/barcode.js`: filter Kyrgyz receipt service lines/noise, separate packages from dose/price/stock, show fuzzy matches only as hints, require explicit selection, and preserve verified 10-tablet prefill even when prior stock is zero. GS1 GTIN with a zero indicator can match an EAN-13; expiry stays manual. Catalog and original HTML unchanged.
- `css/components.css`, `js/app.js`: constrain month controls and compact the review into collapsible rows with quick rejection. The original 16-row cutoff was replaced by incremental batches in the follow-up. Added `tests/ocr-ios.test.js`, extended `scripts/viewport-audit.mjs`, updated `README.md` and `docs/PHONE_TEST_CHECKLIST.md`.
- Regression fixes during testing: an original manual-text test includes a product after a total, so the footer cutoff applies only to OCR. The viewport test counts receipt checkboxes rather than checked `<option>` elements. The WebKit file scanner produced GS1 with a leading ASCII GS/FNC1; the parser now accepts it.
- Final `npm.cmd test`: 26/26 passed (15 original + 11 added). `npm.cmd run build`: passed, 74 modules. The standalone `dist/data/medications.json` matches the source by SHA-256. `git diff --check` passed.
- Edge viewport audit: 36 checks across 320/375/390/430/768/1440 px, no overflow, navigation in bounds, month fields in bounds, receipt scrolling/rejection passed, no uncaught JS errors. Playwright WebKit on Windows with iPhone emulation passed the same six widths and receipt interactions.
- WebKit production-preview smoke: JPEG EXIF and manual rotation, image-element fallback, long PNG (4096 px), WebP, cancel/reselect, real Tesseract on synthetic text, blank-image fallback and save gating passed. The valid libheif sample produced the expected unsupported-HEIC explanation on this Windows engine. Generated EAN-13 and GS1 DataMatrix images resolved Mukaltin to 10 tablets with zero prior stock and blank expiry; a QR URL was rejected. All browser inputs were synthetic or public test assets; no physical iPhone, HEIC success on iOS, or real receipt retest was performed.
- Remaining: phone acceptance on an HTTPS build of this branch per `docs/PHONE_TEST_CHECKLIST.md`. Very long receipts should be photographed in sections. Canceling while Tesseract loads models stops UI updates immediately; the library exposes the worker handle for termination only once initialization resolves.

## Stage 8 publication gate (2026-11-29)
- New plan: public GitHub repository first, preserve commit sequence while anonymizing author metadata and local paths, push `development` and merged `main`; only then connect GitHub Integration on Vercel Hobby. No direct CLI deployment.
- Added `vercel.json` (Vite, `npm ci`, `npm run build`, `dist`, default `/`), `.vercelignore` to keep source documents/tests out of Vercel build upload while retaining `THIRD_PARTY_NOTICES.md` required by `vite.config.js`, and `.vercel/` to `.gitignore`. GitHub Pages still uses `VITE_BASE_PATH`.
- Current tree and history scan found no apparent embedded API key/private key, but did find the personal email in every commit author/committer and a Windows account name in historical `README.md`, `PROGRESS.md` and `docs/IMPLEMENTATION.md`. The DOCX core metadata creator is `python-docx`; no actual credentials found. New tree replaces local path references. Public push is blocked until the old commits are anonymized and verified.
- `npm.cmd test`: 15/15 passed. `npm.cmd run build`: passed, 74 modules. No GitHub remote or publication yet. Next: sanitize local history without losing stages, verify every reachable commit, obtain GitHub authentication, then create public repository and push only after privacy gate passes.

## Stage 8 live status
- Owner approved anonymizing public history. Rewrote all 8 local commits while preserving their order and content except the Windows account name in three historical text files; original author/committer metadata replaced with `TiMed Contributors <contributors@users.noreply.github.com>`. Reachable history scan: zero matches for the old account/email and common private-key/token markers. A private, local, pre-publication Git bundle is stored outside this repository; it must never be uploaded.
- GitHub CLI authenticated as `Tilekich`; public empty repository `https://github.com/Tilekich/TiMed` created, connected as `origin`. Local `main` merged `development` with merge commit `0d91694` (no push yet). Push was rejected because the OAuth credential lacks the `workflow` scope required for `.github/workflows/deploy.yml`. Additional GitHub device authorization is pending; do not bypass by removing the workflow. Next: receive scope approval, push `main` and `development`, inspect public repository, then start Vercel GitHub Integration on Hobby.
- GitHub OAuth `workflow` permission was approved. Both branches pushed successfully: `main` at `0d91694`, `development` at `b12f905`. Repository visibility PUBLIC and default branch `main` verified via GitHub API; anonymous web fetch rendered README and the `docs/PHONE_TEST_CHECKLIST.md` file. This supersedes the earlier pending-push line. Local `PROGRESS.md` has uncommitted live-stage notes intentionally reserved for final deployment link update.
- Vercel import through `https://vercel.com/new` → “Continue with GitHub” redirected to GitHub sign-in in the in-app browser. User must authenticate in that browser and authorize GitHub Integration for `Tilekich/TiMed`, choosing Hobby. No project/deployment yet; no direct local Vercel CLI deploy will be performed.
- User authenticated Vercel CLI. Team `tilekich-s-projects` confirmed as `hobby`. Project `timed` created; project settings confirmed Vite / npm ci / npm run build / dist / Node 22.x, GitHub repository `Tilekich/TiMed`, production branch `main`. `vercel git connect` succeeded; no deployments existed immediately after connection. Next: push documentation-only commit to `main` to trigger GitHub-based production deployment, verify public resources and access, then add actual URL to README and push final checkpoint.
- Commit `e97f16b` pushed to `main` after Git connection triggered automatic production deployment (Ready, 8s build). Alias `https://timed-omega.vercel.app/` served HTML and JS in anonymous HTTPS browser without console errors; `isSecureContext` and `navigator.mediaDevices.getUserMedia` are available. Hobby project's default SSO deployment protection initially covered `*.vercel.app`; explicitly disabled SSO, and production no longer requires Vercel login. No paid protection enabled.
- Production resource audit found worker and WASM HTTP 200, but `/data/medications.json` returned 404: the JSON was bundled into JS, not copied into `dist` as a standalone asset. Fixed `vite.config.js` to copy verified catalog to `public/data` during build; ignored generated files in `.gitignore`. Local build now contains `dist/data/medications.json` with `[]`; production fix pending this documentation/config push. No UI or catalog data changed.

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
