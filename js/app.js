'use strict';
import { freshState, normalizeUser } from './storage.js';
import { createLocalAdapter, createServerAdapter } from './inventory-data.js';
import { createWebInventory } from './web-inventory-ui.js';
import { expiryLabel } from './expiry-label.js';
import { createMigrationPreview, migrationEntry } from './migration-preview-ui.js';
import { createLegacyFence } from './legacy-cutover.js';
import { monthEnd, escapeHtml, uid, pad, dateKey, addDays, daysLeft,
  fmtExpiry, fmtShortDate, todayLabel, greeting, plural, lostDaysText } from './utils.js';
import { barcodePrefill } from './catalog.js';
import { validateMedication, filterMedications, UNITS, LOW_STOCK, EXPIRY_WINDOW,
  statusOf, expiringMeds, lowStockMeds, sortMeds, seedDemo } from './medications.js';
import { validatePlace, canDeletePlace, makePlaces, placeOf } from './places.js';
import { intakeChange, sortedReminders, isTaken, takenToday, addReminder,
  removeReminder as removeReminderRecord } from './schedule.js';
import { startBarcode, decodeBarcodeFile, gs1Fields } from './barcode.js';
import { capturePhoto, photoToBlob } from './camera.js';
import { prepareReceiptImage, recognizeReceipt } from './ocr.js';
import workerPath from 'tesseract.js/dist/worker.min.js?url';
import { parseReceipt, applyReceiptRows, fiscalReceiptRows, fiscalPurchase, hasFiscalReceipt,
  RECEIPT_PAGE_SIZE, MIN_RECEIPT_CONFIDENCE } from './receipt.js';
import { fiscalTicketUrl, fetchFiscalTicket } from './fiscal-ticket.js';
import { hashPassword, findLocalProfile, createLocalProfile, ROLES, GOALS, roleById, goalById,
  firstName, initials } from './profile.js';
import { TABS, updateTabbar } from './navigation.js';

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));
const E = escapeHtml;
const ICON = (name, className = '') => {
  const icon = typeof name === 'string' && /^[a-z0-9-]+$/.test(name) ? name : 'box';
  return `<svg class="icon ${E(className)}" aria-hidden="true"><use href="#i-${icon}"></use></svg>`;
};

/* ============================================================
   Storage / data model
   ============================================================ */
let storageUnavailable = false;
const webEnabled = import.meta.env.VITE_TIMED_WEB_API === '1';
const localStore = {
  getItem: (key) => localStorage.getItem(key),
  setItem: (key, value) => localStorage.setItem(key, value),
  removeItem: (key) => localStorage.removeItem(key)
};
const tabStore = {
  getItem: (key) => sessionStorage.getItem(key),
  setItem: (key, value) => sessionStorage.setItem(key, value)
};
const cutoverEnabled = import.meta.env.VITE_TIMED_LEGACY_CUTOVER === '1';
const local = createLocalAdapter(localStore, { separateGuest: webEnabled, trackSnapshot: cutoverEnabled });
const legacyFence = createLegacyFence({ managed: cutoverEnabled, store: localStore, locks: navigator.locks });
let state = loadState();
let lastSavedState = JSON.stringify(state);
let currentTab = 'today';
let kitFilter = 'all';
let kitQuery = '';
let authMode = 'login';
let onboarding = null;
let sheetHideTimer = null;
let lastFocusedElement = null;
let toastTimer = null;
let scannerJob = null;
let lastScannerDevice = null;
let scannerCamera = null;
let scannerZoomRequest = null;
let scanHandled = false;
let scannerForReceipt = false;
let editingMedId = null;
let pendingPlaceId = null;
let receiptFile = null;
let receiptImage = null;
let receiptPreviewUrl = null;
let receiptRotation = 0;
let receiptText = '';
let receiptPendingRows = [];
let receiptJob = null;
let fiscalReceipt = null;
let photoCamera = null;
const web = webEnabled ? createWebInventory({
  api: createServerAdapter(), store: tabStore,
  ui: {
    clear: clearWorkspace, inert: setAppInert, show: showApp, render: renderView, resumeGuest: enterGuest,
    hidePrivate: (hidden) => document.body.classList.toggle('session-checking', hidden),
    openPlace: openAddPlace, openSheet, closeSheet, sheetHead, icon: ICON, toast, migrationEntry
  },
  cutoverEnabled, fence: legacyFence
}) : null;
const migration = createMigrationPreview({
  store: localStore, tabStore, openSheet, sheetHead,
  target: () => web?.migrationTarget(),
  readTarget: (destination, signal) => web.readMigrationTarget(destination, signal),
  importTarget: (destination, signal, operation, body) => web.legacyImport(destination, signal, operation, body),
  cutoverTarget: (destination, signal, operation, body) => web.legacyCutover(destination, signal, operation, body),
  prepareCutover: (destination, signal) => web.prepareCutover(destination, signal),
  scheduleTarget: (destination, signal, operation, body) => web.legacySchedule(destination, signal, operation, body),
  scheduleMoved: () => web.refreshSchedule(),
  cutoverComplete: () => web.refreshCutover(),
  fence: legacyFence
});

function loadState() {
  try {
    const loaded = local.load();
    storageUnavailable = false;
    return loaded;
  } catch (error) {
    console.warn('TiMed: не удалось прочитать данные', error);
    // Never replace corrupt/inaccessible data with a successful write on this page load.
    storageUnavailable = true;
    return freshState();
  }
}

function reloadLocalState() {
  state = loadState();
  lastSavedState = JSON.stringify(state);
}

function save() {
  if (!localWorkspace()) throw new Error('Local writes are only available in guest mode');
  try {
    if (!legacyFence.writable()) throw new Error('Local inventory is read-only');
    if (storageUnavailable) throw new Error('Existing local data could not be read');
    const current = me();
    if (current) {
      const cutoff = dateKey(addDays(new Date(), -120));
      current.intakes = current.intakes.filter((entry) => entry.date >= cutoff);
    }
    local.save(state);
    migration.revalidate();
    lastSavedState = JSON.stringify(state);
    return true;
  } catch (error) {
    console.warn('TiMed: не удалось сохранить данные', error);
    state = JSON.parse(lastSavedState);
    toast('Не удалось сохранить данные на устройстве');
    throw error;
  }
}

function me() {
  if (web && web.mode !== 'guest') return web.user;
  return state.users.find((user) => user.id === state.session) || null;
}

function localWorkspace() {
  return !web || web.mode === 'guest';
}

function clearWorkspace() {
  legacyFence.leave();
  migration.clear();
  stopScanner();
  cleanupReceipt();
  clearTimeout(sheetHideTimer);
  clearTimeout(toastTimer);
  onboarding = null;
  currentTab = 'kit';
  kitFilter = 'all';
  kitQuery = '';
  lastFocusedElement = null;
  editingMedId = pendingPlaceId = null;
  for (const selector of ['#view', '#sheet-root', '#onboarding', '#toast']) {
    $(selector).replaceChildren();
  }
  $('#sheet-root').hidden = true;
  $('#onboarding').hidden = true;
  $('#toast').classList.remove('is-visible');
  setAppInert(true);
}

function createUser({ name, email, password, guest = false }) {
  return createLocalProfile(state, { name, email, password, guest }, normalizeUser, makePlaces);
}

/* ============================================================
   Toast + bottom sheets
   ============================================================ */
function toast(message) {
  const node = $('#toast');
  if (!node) return;
  node.textContent = message;
  node.classList.add('is-visible');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => node.classList.remove('is-visible'), 2400);
}

function sheetHead(title, subtitle = '') {
  return `<div class="sheet__head">
    <div>
      <h2>${E(title)}</h2>
      ${subtitle ? `<p>${subtitle}</p>` : ''}
    </div>
    <button class="sheet__close" type="button" data-action="close-sheet" aria-label="Закрыть">
      ${ICON('x')}
    </button>
  </div>`;
}

function openSheet(bodyHtml) {
  migration.clear();
  const root = $('#sheet-root');
  if (!root) return;
  if (!root.contains(document.activeElement)) lastFocusedElement = document.activeElement;
  clearTimeout(sheetHideTimer);

  if (!root.querySelector('.sheet')) {
    root.innerHTML = `<div class="sheet" role="presentation">
      <div class="sheet__backdrop" data-action="close-sheet"></div>
      <section class="sheet__panel" role="dialog" aria-modal="true" aria-label="Диалог">
        <div class="sheet__handle"></div>
        <div class="sheet__body">${bodyHtml}</div>
      </section>
    </div>`;
    root.hidden = false;
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        const sheet = root.querySelector('.sheet');
        if (sheet) sheet.classList.add('is-open');
      });
    });
  } else {
    const body = root.querySelector('.sheet__body');
    const panel = root.querySelector('.sheet__panel');
    if (body) body.innerHTML = bodyHtml;
    if (panel) panel.scrollTop = 0;
    root.querySelector('.sheet').classList.add('is-open');
  }

  setTimeout(() => {
    const focusTarget = root.querySelector('input:not([type="hidden"]), select, textarea');
    if (focusTarget) focusTarget.focus({ preventScroll: true });
  }, 90);
}

function closeSheet(restoreFocus = true) {
  migration.clear();
  const root = $('#sheet-root');
  const sheet = root ? root.querySelector('.sheet') : null;
  if (!root || !sheet) return;
  cleanupReceipt();
  sheet.classList.remove('is-open');
  clearTimeout(sheetHideTimer);
  sheetHideTimer = setTimeout(() => {
    root.hidden = true;
    root.innerHTML = '';
    if (restoreFocus && lastFocusedElement && typeof lastFocusedElement.focus === 'function') {
      lastFocusedElement.focus({ preventScroll: true });
    }
  }, 270);
}

/* ============================================================
   Views
   ============================================================ */
function medIcon(med) {
  const name = String(med.name).toLowerCase();
  if (/спрей|капл|сироп|раствор|микстур/.test(name)) return 'bottle';
  if (/пластыр|бинт|ват|шприц|маск/.test(name)) return 'box';
  return 'pill';
}

function tagFor(med) {
  const status = statusOf(med);
  return `<span class="tag tag--${status.tag}">${status.label}</span>`;
}

function setTab(tab) {
  if (!TABS.includes(tab)) return;
  if (!$('#scanner')?.hidden) stopScanner();
  cleanupReceipt();
  currentTab = tab;
  renderView();
}

function renderView() {
  const view = $('#view');
  const user = me();
  if (!view || !user) return;

  const server = web?.user === user;
  if (currentTab === 'kit') view.innerHTML = renderKit(user);
  else if (currentTab === 'places') view.innerHTML = renderPlaces(user);
  else if (currentTab === 'more') view.innerHTML = server ? renderServerProfile(user) : renderMore(user);
  else view.innerHTML = server ? renderServerToday() : renderToday(user);
  if (server) view.insertAdjacentHTML('afterbegin', web.banner());

  view.scrollTop = 0;
  view.classList.remove('is-entering');
  void view.offsetWidth;
  view.classList.add('is-entering');
  updateTabbar(currentTab);
}

/* ------------------------- Today ------------------------- */
function renderToday(user) {
  const total = user.reminders.length;
  const taken = takenToday(user).length;
  const percent = total ? Math.round((taken / total) * 100) : 0;
  const circumference = 219.91;
  const offset = circumference * (1 - (total ? taken / total : 0));
  const expiring = expiringMeds(user);
  const remindersWithMeds = sortedReminders(user)
    .map((reminder) => ({ reminder, med: user.meds.find((med) => med.id === reminder.medId) }))
    .filter((item) => item.med);

  let subtitle = 'Добавьте первый приём — и прогресс появится здесь.';
  if (total && taken >= total) subtitle = 'Все приёмы на сегодня выполнены. Отличный ритм.';
  else if (total) subtitle = `Осталось ${total - taken} из ${total}. Вы уже на верном пути.`;
  else if (!user.meds.length) subtitle = 'Начните с одной упаковки — остальное TiMed подскажет.';

  const alertNames = expiring.slice(0, 2).map((med) => med.name).join(', ');
  const moreExpiring = Math.max(0, expiring.length - 2);

  const nowMinutes = new Date().getHours() * 60 + new Date().getMinutes();
  const pending = remindersWithMeds.filter(({ reminder }) => !isTaken(user, reminder.id));
  const nextReminder = pending.find(({ reminder }) => {
    const [hours, minutes] = reminder.time.split(':').map(Number);
    return hours * 60 + minutes >= nowMinutes;
  }) || pending[0] || null;

  return `
    <header class="hero">
      <div class="hero__top">
        <div class="brand brand--light">
          <span class="brand__mark">${ICON('leaf')}</span>
          <span>Ti<em>Med</em></span>
        </div>
        <span class="hero__date">${E(todayLabel())}</span>
        <button class="avatar" type="button" data-action="tab" data-tab="more" aria-label="Открыть профиль">
          ${E(initials(user.name))}
        </button>
      </div>

      <div class="hero__body">
        <div>
          <p class="hero__eyebrow">${E(greeting())}</p>
          <h1>${E(firstName(user.name))}, как вы?</h1>
          <p class="hero__sub">${E(subtitle)}</p>
        </div>
        <div class="ring" role="img" aria-label="Принято ${taken} из ${total} приёмов сегодня">
          <svg viewBox="0 0 86 86" aria-hidden="true">
            <circle class="ring__track" cx="43" cy="43" r="35" fill="none" stroke-width="7"></circle>
            <circle class="ring__bar" cx="43" cy="43" r="35" fill="none" stroke-width="7"
              transform="rotate(-90 43 43)" style="--circ:${circumference};--offset:${offset.toFixed(2)}"></circle>
          </svg>
          <div class="ring__center">
            <span class="ring__value">${total ? percent + '%' : '—'}</span>
            <span class="ring__label">${total ? `${taken} из ${total}` : 'нет приёмов'}</span>
          </div>
        </div>
      </div>

      <div class="hero__stats">
        <div class="hero__stat"><b>${user.meds.length}</b><span>в аптечке</span></div>
        <div class="hero__stat"><b>${expiring.length}</b><span>${plural(expiring.length, 'истекает', 'истекают', 'истекают')}</span></div>
        <div class="hero__stat"><b>${user.places.length}</b><span>${plural(user.places.length, 'место', 'места', 'мест')}</span></div>
      </div>
    </header>

    ${expiring.length ? `
      <button class="alert-card in" type="button" data-action="go-kit" data-filter="soon" style="--i:0">
        <span class="alert-card__icon">${ICON('alert')}</span>
        <span class="alert-card__body">
          <b>${expiring.length} ${plural(expiring.length, 'лекарство', 'лекарства', 'лекарств')} ${expiring.length === 1 ? 'требует' : 'требуют'} внимания</b>
          <small>${E(alertNames)}${moreExpiring ? ` и ещё ${moreExpiring}` : ''} · срок истекает в ближайшие 60 дней</small>
        </span>
        ${ICON('chevron-right')}
      </button>
    ` : ''}

    <section class="section">
      <div class="section__head">
        <h2>Расписание на сегодня</h2>
        ${user.reminders.length ? `<button class="section__link" type="button" data-action="open-reminder-sheet">+ Приём</button>` : ''}
      </div>

      ${remindersWithMeds.length ? `
        <div class="doses">
          ${remindersWithMeds.map(({ reminder, med }, index) => {
            const done = isTaken(user, reminder.id);
            const isNext = nextReminder && nextReminder.reminder.id === reminder.id && !done;
            const place = placeOf(user, med);
            const empty = med.qty <= 0;
            const flag = done ? 'принято' : (isNext ? 'следующий' : '');
            return `
              <button class="dose in${done ? ' is-done' : ''}${isNext ? ' is-next' : ''}${empty && !done ? ' is-empty' : ''}"
                type="button" data-action="take" data-id="${E(reminder.id)}"
                aria-pressed="${done}" style="--i:${index + 1}">
                <span class="dose__time">${E(reminder.time)}${flag ? `<span class="dose__flag">${flag}</span>` : ''}</span>
                <span class="dose__body">
                  <span class="dose__title"><span>${E(med.name)}</span></span>
                  <span class="dose__meta">${empty && !done ? 'Запас закончился' : `${reminder.dose} ${E(med.unit)}`} · ${E(place ? place.name : 'Без места')}</span>
                </span>
                <span class="dose__check">${ICON('check')}</span>
              </button>
            `;
          }).join('')}
        </div>
      ` : `
        <div class="schedule-empty in" style="--i:1">
          <span class="schedule-empty__icon">${ICON(user.meds.length ? 'clock' : 'leaf')}</span>
          <div><b>${user.meds.length ? 'Расписание пока пустое' : 'Начнём с первой упаковки'}</b>
          <p>${user.meds.length ? 'Добавьте время приёма — и лекарство появится здесь.' : 'Добавьте лекарство вручную или отсканируйте упаковку.'}</p></div>
          ${user.meds.length
            ? `<button class="btn btn--ghost btn--sm" type="button" data-action="open-reminder-sheet">Добавить приём</button>`
            : `<button class="btn btn--primary btn--sm" type="button" data-action="add-med">Добавить лекарство</button>
               <button class="btn btn--ghost btn--sm" type="button" data-action="seed-demo">Загрузить примеры</button>`}
        </div>
      `}
    </section>

    <section class="section">
      <div class="section__head">
        <h2>Порядок в аптечке</h2>
        <button class="section__link" type="button" data-action="tab" data-tab="places">Все места ${ICON('chevron-right')}</button>
      </div>
      <div class="places-mini">
        ${user.places.slice(0, 3).map((place, index) => {
          const count = user.meds.filter((med) => med.placeId === place.id).length;
          return `<button class="places-mini__item in" type="button" data-action="open-place" data-id="${E(place.id)}" style="--i:${index + 1}">
            <span class="places-mini__icon">${ICON(place.icon)}</span>
            <span><b>${E(place.name)}</b><small>${count ? `${count} ${plural(count, 'препарат', 'препарата', 'препаратов')}` : 'пока пусто'}</small></span>
          </button>`;
        }).join('')}
      </div>
    </section>
  `;
}

/* ------------------------- Kit ------------------------- */
function renderKit(user) {
  const server = web?.user === user;
  if (!user.meds.length) {
    return `
      <header class="page-head">
        <div class="page-head__row">
          <div>
            <p class="page-head__eyebrow">Коллекция</p>
            <h1>Аптечка</h1>
            <p class="page-head__sub">Все лекарства, сроки и остатки</p>
          </div>
          <button class="icon-btn" type="button" data-action="add-med" aria-label="Добавить лекарство">${ICON('plus')}</button>
        </div>
      </header>
      <div class="empty in">
        <span class="empty__leaf">${ICON('leaf')}</span>
        <h3>Аптечка пока пустая</h3>
        <p>${server ? 'Добавьте первое лекарство, указав место хранения.' : 'Добавьте первое лекарство или загрузите примеры — так проще познакомиться с TiMed.'}</p>
        <button class="btn btn--primary" type="button" data-action="add-med">Добавить лекарство</button>
        ${server ? '<button class="btn btn--ghost" type="button" data-action="server-catalog">Поиск в каталоге</button>'
          : '<button class="btn btn--ghost" type="button" data-action="seed-demo">Загрузить примеры</button>'}
      </div>
    `;
  }

  const counts = {
    all: user.meds.length,
    soon: expiringMeds(user).length,
    low: lowStockMeds(user).length
  };
  const visibleCount = filteredMeds(user).length;
  const filterMeta = {
    all: ['Все', 'Все препараты'],
    soon: ['Истекает', 'С истекающим сроком'],
    low: ['Мало', 'Заканчиваются']
  };
  const activeMeta = filterMeta[kitFilter] || filterMeta.all;

  return `
    <header class="page-head">
      <div class="page-head__row">
        <div>
          <p class="page-head__eyebrow">Коллекция</p>
          <h1>Аптечка</h1>
          <p class="page-head__sub">${server
            ? `<strong>${user.items.length}</strong> ${plural(user.items.length, 'лекарство', 'лекарства', 'лекарств')} · ${user.meds.length} ${plural(user.meds.length, 'партия', 'партии', 'партий')}`
            : `<strong>${user.meds.length}</strong> ${plural(user.meds.length, 'препарат', 'препарата', 'препаратов')} · ${expiringMeds(user).length} ${plural(expiringMeds(user).length, 'истекает', 'истекают', 'истекают')}`}</p>
        </div>
        <button class="icon-btn" type="button" data-action="add-med" aria-label="Добавить лекарство">${ICON('plus')}</button>
      </div>
    </header>

    <div class="search-wrap">
      ${ICON('search')}
      <input class="search" id="kit-search" type="search" placeholder="Найти лекарство" value="${E(kitQuery)}"
        autocomplete="off" aria-label="Поиск по названию лекарства">
      <button class="search-clear" type="button" data-action="clear-search" aria-label="Очистить поиск" ${kitQuery ? '' : 'hidden'}>
        ${ICON('x')}
      </button>
    </div>
    ${server ? '<button class="btn btn--ghost btn--sm" type="button" data-action="server-catalog">Поиск в каталоге</button>' : ''}

    <div class="filters" role="group" aria-label="Фильтр лекарств">
      ${['all', 'soon', 'low'].map((key) => `
        <button class="chip${key === 'soon' ? ' chip--soon' : (key === 'low' ? ' chip--low' : '')}${kitFilter === key ? ' is-active' : ''}"
          type="button" data-action="filter" data-filter="${key}" aria-pressed="${kitFilter === key}">
          ${filterMeta[key][0]} <span class="chip__count">${counts[key]}</span>
        </button>
      `).join('')}
    </div>

    <div class="kit-meta">
      <span>${E(activeMeta[1])}</span>
      <span class="mono" id="kit-count-label">${visibleCount} шт.</span>
    </div>

    <div class="med-list" id="kit-list">${renderKitList(user)}</div>
  `;
}

function filteredMeds(user) {
  let meds = filterMedications(user.meds, kitQuery);
  if (kitFilter === 'soon') meds = meds.filter((med) => daysLeft(med.exp) <= EXPIRY_WINDOW);
  if (kitFilter === 'low') meds = meds.filter((med) => med.qty <= LOW_STOCK);
  return sortMeds(meds);
}

function renderKitList(user) {
  const query = kitQuery.trim().toLowerCase();
  const meds = filteredMeds(user);

  const label = $('#kit-count-label');
  if (label) label.textContent = `${meds.length} шт.`;

  if (!meds.length) {
    return `<div class="search-empty">
      <b>${query ? 'Ничего не нашли' : 'Здесь пока пусто'}</b>
      ${query ? `По запросу «${E(kitQuery.trim())}» лекарств нет.` : 'В этой категории лекарств нет.'}
      <button class="btn btn--ghost btn--sm" type="button" data-action="reset-filters" style="margin:14px auto 0">Показать все</button>
    </div>`;
  }

  return meds.map((med, index) => {
    const status = statusOf(med);
    const place = placeOf(user, med);
    const stock = med.qty <= 0 ? 0 : Math.max(7, Math.min(100, (med.qty / 30) * 100));
    return `
      <article class="med-card in${status.key === 'low' ? ' is-low' : ''}${status.key === 'expired' ? ' is-expired' : ''}"
        role="button" tabindex="0" data-action="open-med" data-id="${E(med.id)}" style="--i:${index}"
        aria-label="${E(med.name)} — открыть карточку">
        <span class="med-card__icon">${ICON(medIcon(med))}</span>
        <div class="med-card__main">
          <div class="med-card__top">
            <h3>${E(med.name)}</h3>
            ${tagFor(med)}
          </div>
          <div class="med-card__meta">
            <span>${ICON('pill')}${E(med.qty)} ${E(med.unit)}</span>
            <span>${ICON('calendar')}${med.exp ? 'до ' : ''}${E(expiryLabel(med))}</span>
          </div>
          <div class="med-card__foot">
            <span class="med-card__place">${ICON('pin')}${E(place ? place.name : 'Без места')}</span>
            <span class="stock" aria-hidden="true"><span style="width:${stock}%"></span></span>
          </div>
        </div>
      </article>
    `;
  }).join('');
}

/* ------------------------- Places ------------------------- */
function renderPlaces(user) {
  return `
    <header class="page-head">
      <div class="page-head__row">
        <div>
          <p class="page-head__eyebrow">География</p>
          <h1>Места хранения</h1>
          <p class="page-head__sub">${user.places.length} ${plural(user.places.length, 'место', 'места', 'мест')} · ${user.meds.length} ${plural(user.meds.length, 'препарат', 'препарата', 'препаратов')}</p>
        </div>
        <button class="icon-btn" type="button" data-action="add-place" aria-label="Добавить место">${ICON('plus')}</button>
      </div>
    </header>

    <div class="places-grid">
      ${user.places.map((place, index) => {
        const count = user.meds.filter((med) => med.placeId === place.id).length;
        const first = user.meds.find((med) => med.placeId === place.id);
        const caption = count ? `${first ? first.name : ''}${count > 1 ? ` +${count - 1}` : ''}` : 'Пока пусто';
        return `
          <article class="place-card in" role="button" tabindex="0" data-tone="${E(place.tone)}"
            data-action="open-place" data-id="${E(place.id)}" style="--i:${index}"
            aria-label="${E(place.name)} — открыть место хранения">
            <span class="place-card__icon">${ICON(place.icon)}</span>
            <h3>${E(place.name)}</h3>
            <p>${count} ${plural(count, 'препарат', 'препарата', 'препаратов')}</p>
            <p class="place-card__names">${E(caption)}</p>
          </article>
        `;
      }).join('')}
      <button class="place-card place-card--add in" type="button" data-action="add-place" style="--i:${user.places.length}">
        <span class="place-card__icon">${ICON('plus')}</span>
        <span class="place-card__body"><b>Новое место</b><small>Добавить полку или сумку</small></span>
      </button>
    </div>
  `;
}

/* ------------------------- More ------------------------- */
function renderMore(user) {
  const role = roleById(user.role);
  const goal = goalById(user.goal);
  const taken = takenToday(user).length;
  const total = user.reminders.length;
  const expiring = expiringMeds(user).length;

  return `
    <header class="page-head">
      <div class="page-head__row">
        <div>
          <p class="page-head__eyebrow">Ещё</p>
          <h1>Профиль</h1>
          <p class="page-head__sub">Настройки, журнал и доступ для семьи</p>
        </div>
        <button class="icon-btn" type="button" data-action="edit-profile" aria-label="Изменить ответы опроса">${ICON('edit')}</button>
      </div>
    </header>

    <section class="profile-card in">
      <div class="profile-top">
        <span class="avatar-lg">${E(initials(user.name))}</span>
        <div>
          <h1>${E(user.name)}</h1>
          <p class="profile-card__mail">${user.guest ? 'Гостевой режим · данные только на устройстве' : E(user.email)}</p>
          <span class="profile-badge">${user.guest ? 'Гостевой профиль' : 'Аккаунт TiMed'}</span>
        </div>
      </div>
      <div class="answers">
        <div class="answer">
          <span>Кто вы</span>
          <b>${E(role ? role.label : 'Не выбран')}</b>
        </div>
        <div class="answer">
          <span>Главная цель</span>
          <b>${E(goal ? goal.label : 'Не выбрана')}</b>
        </div>
      </div>
      <button class="link-btn answers__edit" type="button" data-action="edit-profile">
        Изменить ответы ${ICON('chevron-right')}
      </button>
    </section>

    <div class="stats-row">
      <div class="stat-card"><b>${user.meds.length}</b><span>препаратов</span></div>
      <div class="stat-card"><b>${expiring}</b><span>истекает</span></div>
      <div class="stat-card"><b>${taken}/${total}</b><span>приёмов сегодня</span></div>
    </div>

    <div class="menu">
      <p class="menu__label">Данные и доступ</p>
      ${migrationMenu()}
      <button class="menu-item" type="button" data-action="open-journal">
        <span class="menu-item__icon">${ICON('book')}</span>
        <span class="menu-item__body"><b>Журнал покупок</b><small>Покупки и пополнения запасов</small></span>
        ${ICON('chevron-right')}
      </button>
      <button class="menu-item menu-item--accent" type="button" data-action="open-family">
        <span class="menu-item__icon">${ICON('share')}</span>
        <span class="menu-item__body"><b>Семейный доступ</b><small>Демо-ссылка для близких</small></span>
        ${ICON('chevron-right')}
      </button>
      ${!user.meds.length ? `
        <button class="menu-item" type="button" data-action="seed-demo">
          <span class="menu-item__icon">${ICON('sparkles')}</span>
          <span class="menu-item__body"><b>Загрузить примеры</b><small>Демо-аптечка для знакомства</small></span>
          ${ICON('chevron-right')}
        </button>
      ` : ''}

      <p class="menu__label">Аккаунт</p>
      <button class="menu-item" type="button" data-action="switch-user">
        <span class="menu-item__icon">${ICON('logout')}</span>
        <span class="menu-item__body"><b>Сменить пользователя</b><small>Выйти из текущего профиля</small></span>
        ${ICON('chevron-right')}
      </button>
      <button class="menu-item menu-item--danger" type="button" data-action="reset-all">
        <span class="menu-item__icon">${ICON('trash')}</span>
        <span class="menu-item__body"><b>Сбросить все данные</b><small>Удалить аккаунты, лекарства и настройки</small></span>
        ${ICON('chevron-right')}
      </button>
    </div>

    <p class="profile-footer">TiMed MVP · данные только на этом устройстве</p>
  `;
}

function renderServerToday() {
  if (web.scheduleVisible) return web.renderSchedule();
  // After the switch the local schedule is closed too, so nothing here may point to it.
  const [title, text] = web.movedToServer
    ? ['Расписание временно выключено', 'Планы и история приёмов сохранены на сервере. Запасы работают как обычно.']
    : ['Серверное расписание выключено', 'Запасы работают как обычно. Если вы создавали планы на сервере, они сохранены и вернутся после включения. Расписание гостевого режима ведётся отдельно и не изменяет серверные остатки.'];
  return `<header class="page-head"><p class="page-head__eyebrow">TiMed</p><h1>Сегодня</h1>
    <p class="page-head__sub">Серверная аптечка</p></header>
    <div class="empty in"><span class="empty__leaf">${ICON('calendar')}</span><h3>${title}</h3>
      <p>${text}</p>
      <button class="btn btn--primary" type="button" data-action="go-kit">Открыть аптечку</button>
    </div>`;
}

function migrationMenu() {
  return `<button class="menu-item" type="button" data-action="migration-open">
    <span class="menu-item__icon">${ICON('book')}</span>
    <span class="menu-item__body"><b>Резервная копия и сверка</b><small>Проверка локальных данных перед переносом</small></span>
    ${ICON('chevron-right')}</button>`;
}

function renderServerProfile(user) {
  return `<header class="page-head"><p class="page-head__eyebrow">Ещё</p><h1>Профиль</h1></header>
    <section class="profile-card in"><div class="profile-top"><span class="avatar-lg">${E(initials(user.name))}</span>
       <div><h1>${E(user.name)}</h1><p class="profile-card__mail">${web?.readOnly ? 'Серверная аптечка · только чтение' : 'Серверная аптечка'}</p>
        <span class="profile-badge">Аккаунт TiMed</span></div></div></section>
    <div class="menu"><p class="menu__label">Данные и доступ</p>
      ${migrationMenu()}
      <p class="menu__label">Аккаунт</p>
      <button class="menu-item" type="button" data-action="server-refresh">
        <span class="menu-item__icon">${ICON('kit')}</span><span class="menu-item__body"><b>Обновить аптечку</b></span></button>
      <button class="menu-item" type="button" data-action="server-signout">
        <span class="menu-item__icon">${ICON('logout')}</span>
        <span class="menu-item__body"><b>Выйти / сменить аккаунт</b><small>Завершить защищённую сессию</small></span>
        ${ICON('chevron-right')}</button></div>
    <p class="profile-footer">${web?.scheduleVisible || web?.movedToServer ? 'Чеки остаются' : 'Чеки и местное расписание остаются'} в гостевом режиме.</p>`;
}

/* ============================================================
   Modals: add medicine, details, places, journal, family, reset
   ============================================================ */
function openAddChoice() {
  openSheet(`
    ${sheetHead('Что добавить?', 'Выберите способ — данные можно изменить позже')}
    <button class="choice-card" type="button" data-action="scan-start" style="margin-top:0">
      <span class="choice-card__icon">${ICON('camera')}</span>
      <span class="choice-card__body"><b>Сканировать штрих-код</b><small>${web?.user ? 'Проверить код и подтвердить упаковку' : 'Проверенные данные подставятся при совпадении'}</small></span>
      ${ICON('chevron-right')}
    </button>
    ${web?.user ? `<button class="choice-card" type="button" data-action="server-catalog">
      <span class="choice-card__icon">${ICON('search')}</span>
      <span class="choice-card__body"><b>Найти в серверном каталоге</b><small>Выбрать подтверждённую упаковку</small></span>
      ${ICON('chevron-right')}
    </button>` : `<button class="choice-card" type="button" data-action="receipt-open">
      <span class="choice-card__icon">${ICON('camera')}</span>
      <span class="choice-card__body"><b>Добавить по чеку</b><small>Фото, файл или текст чека — с проверкой перед сохранением</small></span>
      ${ICON('chevron-right')}
    </button>`}
    <button class="choice-card" type="button" data-action="manual-add">
      <span class="choice-card__icon">${ICON('edit')}</span>
      <span class="choice-card__body"><b>Ввести вручную</b><small>Название, количество, срок и место</small></span>
      ${ICON('chevron-right')}
    </button>
    <div class="sheet__note">${web?.user ? 'Срок можно оставить неизвестным. Чеки доступны только в гостевом режиме.'
      : '<strong>Совет.</strong> Укажите срок годности сразу — TiMed напомнит за 60 дней до окончания.'}</div>
  `);
}

function rememberBarcode(user, med) {
  user.confirmedBarcodes = Array.isArray(user.confirmedBarcodes) ? user.confirmedBarcodes : [];
  const index = user.confirmedBarcodes.findIndex((entry) => entry.barcode === med.barcode);
  const record = { barcode: med.barcode, name: med.name, unit: med.unit, source: 'user-confirmed' };
  if (index < 0) user.confirmedBarcodes.push(record);
  else user.confirmedBarcodes[index] = record;
}

function openMedForm(medOrOptions = null, options = {}) {
  const user = me();
  if (!user) return;
  const med = medOrOptions && medOrOptions.id ? medOrOptions : null;
  if (web?.user) return web.openBatchForm(med, options);
  const prefill = options || {};
  editingMedId = med ? med.id : null;

  const placeId = prefill.placeId || (med ? med.placeId : user.places[0]?.id) || '';
  const name = prefill.name || (med ? med.name : '');
  const qty = prefill.qty !== undefined ? prefill.qty : (med ? med.qty : '');
  const unit = prefill.unit || (med ? med.unit : 'таб.');
  const barcode = prefill.barcode || (med && med.barcode) || '';
  const expMonth = prefill.exp
    ? prefill.exp.slice(0, 7)
    : (med && med.exp ? med.exp.slice(0, 7) : '');

  openSheet(`
    ${sheetHead(med ? 'Изменить лекарство' : 'Новое лекарство', med ? 'Обновите данные упаковки' : 'Заполните то, что указано на упаковке')}
    <form id="med-form" novalidate>
       <label class="field" style="margin-top:0"><span class="field__label">Штрих-код <span class="mono">НЕОБЯЗАТЕЛЬНО</span></span>
         <input id="med-barcode" type="text" inputmode="numeric" value="${E(barcode)}" placeholder="Введите или сканируйте код" autocomplete="off"></label>
       ${barcode ? '<label class="form-hint"><input id="remember-barcode" type="checkbox"> Запомнить подтверждённое соответствие кода и названия локально</label>' : ''}
      <label class="field" style="margin-top:0">
        <span class="field__label">Название <span class="mono">ОБЯЗАТЕЛЬНО</span></span>
        <input id="med-name" name="name" type="text" value="${E(name)}" placeholder="Например, Ибупрофен 200 мг" maxlength="70" autocomplete="off">
      </label>
      <div class="field-row">
        <label class="field">
          <span class="field__label">Количество</span>
          <input id="med-qty" name="qty" type="number" inputmode="decimal" min="0" step="1" value="${E(qty)}" placeholder="0">
        </label>
        <label class="field">
          <span class="field__label">Единица</span>
          <select id="med-unit" name="unit">
            ${UNITS.map((item) => `<option value="${E(item)}"${item === unit ? ' selected' : ''}>${E(item)}</option>`).join('')}
          </select>
        </label>
      </div>
      <label class="field">
        <span class="field__label">Срок годности</span>
        <input id="med-exp" name="exp" type="month" placeholder="ГГГГ-ММ" value="${E(expMonth)}">
      </label>
      <label class="field">
        <span class="field__label">Место хранения</span>
        <select id="med-place" name="place">
          ${user.places.map((place) => `<option value="${E(place.id)}"${place.id === placeId ? ' selected' : ''}>${E(place.name)}</option>`).join('')}
        </select>
      </label>
      ${med ? '' : `
        <label class="field">
          <span class="field__label">Напоминание <span class="mono">НЕОБЯЗАТЕЛЬНО</span></span>
          <input id="med-time" name="time" type="time" value="">
        </label>
        <p class="form-hint">Если оставить поле пустым, лекарство просто появится в аптечке.</p>
      `}
      <div class="form-error" id="med-error" role="alert"></div>
      <button class="btn btn--primary" type="submit" style="margin-top:4px">
        ${med ? 'Сохранить изменения' : 'Добавить в аптечку'}
      </button>
      <button class="btn btn--ghost" type="button" data-action="close-sheet">Отмена</button>
    </form>
  `);
}

function saveMed() {
  if (!localWorkspace()) return;
  const user = me();
  const form = $('#med-form');
  if (!user || !form) return;
  const nameInput = $('#med-name');
  const qtyInput = $('#med-qty');
  const expInput = $('#med-exp');
  const placeInput = $('#med-place');
  const error = $('#med-error');
  const name = nameInput.value.trim();
  const qtyRaw = qtyInput.value.trim();
  const expMonth = expInput.value;
  const placeId = placeInput.value;
  const barcodeInput = $('#med-barcode');
  const barcode = barcodeInput ? barcodeInput.value.trim() : '';

  error.textContent = '';
  const validation = validateMedication({ name, qty: qtyRaw, expMonth, placeId }, user.places);
  if (validation) {
    error.textContent = validation;
    (name ? qtyRaw === '' ? qtyInput : expMonth ? placeInput : expInput : nameInput).focus();
    return;
  }

  const editing = Boolean(editingMedId);
  const med = local.saveMedication(user, { name, qty: qtyRaw, unit: $('#med-unit').value,
    expMonth, placeId, barcode }, editingMedId);
  if (barcode && $('#remember-barcode')?.checked) rememberBarcode(user, med);
  const timeInput = $('#med-time');
  if (timeInput?.value) addReminder(user, med.id, timeInput.value, 1);
  save();
  closeSheet();
  if (!editing) currentTab = 'kit';
  renderView();
  toast(editing ? 'Карточка обновлена' : `«${med.name}» добавлено в аптечку`);
}

function medDetailBody(user, med) {
  const status = statusOf(med);
  const place = placeOf(user, med);
  const reminders = sortedReminders(user).filter((reminder) => reminder.medId === med.id);
  const now = new Date();
  const nextHour = `${pad((now.getHours() + 1) % 24)}:00`;

  return `
    ${sheetHead(med.name, `${E(place ? place.name : 'Без места')} · до ${E(fmtExpiry(med.exp))}`)}
    <div class="detail-tagline">
      <span class="tag tag--${status.tag}">${status.label}</span>
      <span>${E(lostDaysText(med.exp))}</span>
    </div>

    <div class="stepper">
      <div class="stepper__value">
        <b>${med.qty}</b>
        <span>${E(med.unit)} в запасе</span>
      </div>
      <div class="stepper__controls">
        <button class="step-btn" type="button" data-action="qty-dec" data-id="${E(med.id)}" aria-label="Уменьшить количество">${ICON('minus')}</button>
        <button class="step-btn" type="button" data-action="qty-inc" data-id="${E(med.id)}" aria-label="Увеличить количество">${ICON('plus')}</button>
      </div>
    </div>

    <div class="detail-grid">
      <div class="info-tile">
        <span>Срок годности</span>
        <b>${E(fmtExpiry(med.exp))}</b>
      </div>
      <div class="info-tile">
        <span>Место</span>
        <b>${E(place ? place.name : 'Без места')}</b>
      </div>
    </div>

    <div class="field" style="margin-top:16px">
      <span class="field__label">Напоминания <span class="mono">${reminders.length ? reminders.length + ' шт.' : 'НЕТ'}</span></span>
      ${reminders.length ? `
        <div class="rem-list">
          ${reminders.map((reminder) => `
             <span class="rem">${E(reminder.time)} · ${E(reminder.dose)} ${E(med.unit)}
              <button type="button" data-action="remove-reminder" data-id="${E(reminder.id)}" data-med="${E(med.id)}" aria-label="Удалить напоминание на ${E(reminder.time)}">${ICON('x')}</button>
            </span>
          `).join('')}
        </div>
      ` : '<p class="form-hint" style="margin-top:2px">Пока нет — добавьте время, чтобы приём появился в расписании.</p>'}
    </div>

    <form class="rem-add" id="detail-reminder-form" data-med="${E(med.id)}" novalidate>
      <label class="field">
        <span class="field__label">Добавить время</span>
        <input type="time" name="time" value="${nextHour}" required>
      </label>
      <label class="field"><span class="field__label">Количество приёма (${E(med.unit)})</span>
        <input type="number" name="dose" min="0.001" step="any" value="1" required></label>
      <button class="btn btn--primary btn--sm" type="submit" style="min-height:49px">${ICON('plus')}</button>
    </form>

    <div class="detail-actions">
      <button class="btn btn--ghost" type="button" data-action="edit-med" data-id="${E(med.id)}">
        ${ICON('edit')} Изменить данные
      </button>
      <button class="btn btn--coral" type="button" data-action="delete-med" data-id="${E(med.id)}">
        ${ICON('trash')} Удалить лекарство
      </button>
    </div>
  `;
}

function openMedDetail(id) {
  const user = me();
  if (!user) return;
  const med = user.meds.find((item) => item.id === id);
  if (!med) return;
  if (web?.user) return web.openBatch(med);
  openSheet(medDetailBody(user, med));
}

function refreshDetail(id) {
  const user = me();
  if (!user) return;
  const med = user.meds.find((item) => item.id === id);
  const body = $('#sheet-root .sheet__body');
  if (!med || !body) return;
  body.innerHTML = medDetailBody(user, med);
}

function changeQty(id, delta) {
  const user = me();
  if (!user?.meds.some((med) => med.id === id)) return;
  if (web?.user) return web.stock(id, delta > 0 ? 'stock.credit' : 'stock.debit', Math.abs(delta));
  const med = local.adjustQuantity(user, id, delta);
  save();
  refreshDetail(id);
  if (delta > 0) toast(`Запас пополнен: ${med.qty} ${med.unit}`);
}

function removeReminder(reminderId) {
  if (!localWorkspace()) return;
  const user = me();
  if (!user) return;
  removeReminderRecord(user, reminderId);
  save();
  refreshDetail(medId);
  renderView();
  toast('Напоминание удалено');
}

function openDeleteMedConfirm(id) {
  if (!localWorkspace()) return toast('Удаление серверного лекарства пока недоступно');
  const user = me();
  const med = user ? user.meds.find((item) => item.id === id) : null;
  if (!med) return;
  openSheet(`
    ${sheetHead('Удалить лекарство?', 'Это действие нельзя отменить')}
    <div class="confirm-hero">${ICON('trash')}</div>
    <p style="font-size:13px;line-height:1.5;color:var(--muted)">
      «${E(med.name)}» исчезнет из аптечки, расписания и отметок приёма. Записи в журнале покупок останутся.
    </p>
    <div class="sheet__actions">
      <button class="btn btn--danger" type="button" data-action="confirm-delete-med" data-id="${E(med.id)}">Да, удалить</button>
      <button class="btn btn--ghost" type="button" data-action="close-sheet">Отмена</button>
    </div>
  `);
}

function deleteMed(id) {
  if (!localWorkspace()) return toast('Удаление серверного лекарства пока недоступно');
  const user = me();
  if (!user) return;
  if (!user.meds.some((med) => med.id === id)) return;
  const med = local.removeMedication(user, id);
  save();
  closeSheet();
  renderView();
  toast(`«${med.name}» удалено`);
}

function openReminderSheet() {
  if (!localWorkspace()) return;
  const user = me();
  if (!user) return;
  if (!user.meds.length) {
    toast('Сначала добавьте лекарство');
    openMedForm();
    return;
  }
  const now = new Date();
  const nextHour = `${pad((now.getHours() + 1) % 24)}:00`;
  openSheet(`
    ${sheetHead('Новое напоминание', 'Каждый день в выбранное время')}
    <form id="reminder-form" novalidate>
      <label class="field" style="margin-top:0">
        <span class="field__label">Лекарство</span>
        <select name="medId">
          ${user.meds.map((med) => `<option value="${E(med.id)}">${E(med.name)}</option>`).join('')}
        </select>
      </label>
      <label class="field">
        <span class="field__label">Время приёма</span>
        <input type="time" name="time" value="${nextHour}" required>
      </label>
      <label class="field"><span class="field__label">Количество учётных единиц за приём</span>
        <input type="number" name="dose" min="0.001" step="any" value="1" required></label>
      <div class="form-error" id="reminder-error" role="alert"></div>
      <button class="btn btn--primary" type="submit">Добавить в расписание</button>
    </form>
  `);
}

function saveReminder() {
  if (!localWorkspace()) return;
  const user = me();
  const form = $('#reminder-form');
  if (!user || !form) return;
  const medId = form.elements.medId.value;
  const time = form.elements.time.value;
  const error = $('#reminder-error');
  error.textContent = '';
  try {
    addReminder(user, medId, time, form.elements.dose.value);
  } catch (issue) {
    error.textContent = issue.message;
    return;
  }
  save();
  closeSheet();
  renderView();
  toast('Напоминание добавлено');
}

function openAddPlace(place = null) {
  openSheet(`
    ${sheetHead(place ? 'Изменить место' : 'Новое место', 'Где хранятся лекарства?')}
    <form id="place-form" novalidate>
      <input type="hidden" name="placeId" value="${E(place?.id || '')}">
      <input type="hidden" name="placeVersion" value="${E(place?.version ?? '')}">
      <label class="field" style="margin-top:0">
        <span class="field__label">Название места</span>
        <input id="place-name" name="name" type="text" value="${E(place?.name || '')}" placeholder="Например, Рабочий стол" maxlength="40" autocomplete="off">
      </label>
      <p class="form-hint">Например: дача, машина, спортивная сумка или ящик на работе.</p>
      <div class="form-error" id="place-error" role="alert"></div>
      <button class="btn btn--primary" type="submit">Сохранить место</button>
    </form>
  `);
}

function savePlace() {
  const user = me();
  const form = $('#place-form');
  if (!user || !form) return;
  const input = $('#place-name');
  const error = $('#place-error');
  const name = input.value.trim();
  const placeId = form.elements.placeId.value;
  error.textContent = '';
  const validation = validatePlace(name, user.places, placeId);
  if (validation) {
    error.textContent = validation;
    input.focus();
    return;
  }
  if (web?.user) {
    // The version of the name in the form: the list behind it may have been updated since.
    const place = placeId ? { id: placeId, version: Number(form.elements.placeVersion.value) } : null;
    return web.savePlace(name, place, error);
  }
  local.upsertPlace(user, name, placeId);
  save();
  closeSheet();
  currentTab = 'places';
  renderView();
  toast(`Место «${name}» добавлено`);
}

function openPlaceSheet(id) {
  const user = me();
  if (!user) return;
  const place = user.places.find((item) => item.id === id);
  if (!place) return;
  const meds = sortMeds(user.meds.filter((med) => med.placeId === place.id));
  openSheet(`
    ${sheetHead(place.name, `${meds.length} ${plural(meds.length, 'препарат', 'препарата', 'препаратов')} в этом месте`)}
    ${meds.length ? meds.map((med) => `
      <button class="choice-card" type="button" data-action="open-med" data-id="${E(med.id)}" style="margin-top:0">
        <span class="choice-card__icon">${ICON(medIcon(med))}</span>
        <span class="choice-card__body">
          <b>${E(med.name)}</b>
          <small>${E(med.qty)} ${E(med.unit)} · ${med.exp ? 'до ' : ''}${E(expiryLabel(med))}</small>
        </span>
        ${ICON('chevron-right')}
      </button>
    `).join('') : `
      <div class="search-empty" style="padding:22px 0">
        <b>Здесь пока пусто</b>
        Добавьте лекарство — и оно появится в этом месте.
      </div>
    `}
    <div class="sheet__actions">
      <button class="btn btn--primary" type="button" data-action="place-add-med" data-id="${E(place.id)}">
        ${ICON('plus')} Добавить сюда
      </button>
      <button class="btn btn--ghost" type="button" data-action="place-edit" data-id="${E(place.id)}">Изменить название</button>
      <button class="btn btn--ghost" type="button" data-action="place-delete" data-id="${E(place.id)}">Удалить место</button>
    </div>
  `);
}

function deletePlace(id) {
  const user = me();
  if (!user) return;
  if (!web?.user && !canDeletePlace(user, id)) {
    toast('Перенесите лекарства в другое место; последнее место удалить нельзя');
    return;
  }
  const place = user.places.find((item) => item.id === id);
  if (!place || !window.confirm(`Удалить пустое место «${place.name}»?`)) return;
  if (web?.user) return web.deletePlace(place);
  local.removePlace(user, id);
  save();
  closeSheet();
  renderView();
  toast('Место удалено');
}
function openJournal() {
  if (!localWorkspace()) return;
  const user = me();
  if (!user) return;
  const entries = user.purchases.slice().sort((a, b) => String(b.at).localeCompare(String(a.at)));
  const labels = { purchase: 'Покупка', refill: 'Пополнение', seed: 'Добавлено' };
  const icons = { purchase: 'kit', refill: 'plus', seed: 'sparkles' };
  openSheet(`
    ${sheetHead('Журнал покупок', `${entries.length} ${plural(entries.length, 'запись', 'записи', 'записей')} о пополнениях`)}
    ${entries.length ? `<div class="journal">
      ${entries.map((entry) => `
        <div class="journal__item">
          <span class="journal__icon">${ICON(icons[entry.kind] || 'kit')}</span>
          <div class="journal__body">
            <b>${E(entry.name)}</b>
            <small>${labels[entry.kind] || 'Пополнение'} · ${E(fmtShortDate(entry.date))}</small>
          </div>
          <span class="journal__qty journal__qty--plus">+${entry.qty} ${E(entry.unit)}</span>
        </div>
      `).join('')}
    </div>` : `<div class="search-empty"><b>Журнал пока пуст</b>Он заполнится, когда вы добавите лекарство или пополните запас.</div>`}
    <div class="sheet__note">Журнал хранится локально и помогает помнить, когда закончилась упаковка.</div>
  `);
}

function openFamily() {
  openSheet(`
    ${sheetHead('Семейный доступ', 'Планируется в будущих версиях')}
    <div class="family-illustration" aria-hidden="true">
      <span>${ICON('users')}</span><span>${ICON('heart')}</span><span>${ICON('users')}</span>
    </div>
    <p style="font-size:12.5px;line-height:1.55;color:var(--muted)">
      Сейчас данные хранятся только в этом браузере. Пригласительная ссылка и синхронизация не реализованы.
    </p>
  `);
}

function openResetConfirm() {
  if (!localWorkspace()) return;
  openSheet(`
    ${sheetHead('Сбросить всё?', 'Это действие нельзя отменить')}
    <div class="confirm-hero">${ICON('alert')}</div>
    <p style="font-size:12.5px;line-height:1.55;color:var(--muted)">
      Будут удалены все аккаунты, лекарства, напоминания, покупки и настройки на этом устройстве. Приложение начнётся с чистого листа.
    </p>
    <div class="sheet__actions">
      <button class="btn btn--danger" type="button" data-action="confirm-reset">Да, удалить всё</button>
      <button class="btn btn--ghost" type="button" data-action="close-sheet">Оставить как есть</button>
    </div>
  `);
}

function resetAll() {
  if (!localWorkspace()) return;
  try {
    if (!legacyFence.writable()) throw new Error('Local inventory is read-only');
    local.reset();
  } catch (error) {
    toast('Не удалось удалить данные на устройстве');
    return;
  }
  state = freshState();
  lastSavedState = JSON.stringify(state);
  currentTab = 'today';
  kitFilter = 'all';
  kitQuery = '';
  authMode = 'register';
  onboarding = null;
  editingMedId = null;
  const root = $('#sheet-root');
  if (root) {
    root.hidden = true;
    root.innerHTML = '';
  }
  const view = $('#view');
  if (view) view.innerHTML = '';
  if (web) web.exitLocal();
  else renderAuth();
  toast('Все данные удалены');
}

function switchUser() {
  if (web?.user) return web.signOut();
  state.session = null;
  authMode = 'login';
  save();
  closeSheet(false);
  if (web) web.exitLocal();
  else renderAuth();
  toast('Вы вышли из профиля');
}

function loadDemo() {
  if (!localWorkspace()) return;
  const user = me();
  if (!user) return;
  if (user.meds.length) {
    toast('В аптечке уже есть лекарства');
    return;
  }
  if (seedDemo(user)) {
    save();
    currentTab = 'today';
    kitFilter = 'all';
    renderView();
    toast('Примеры загружены — можно пробовать');
  }
}

/* ============================================================
   Auth
   ============================================================ */
function setAppInert(value) {
  const app = $('#app');
  if (!app) return;
  app.inert = Boolean(value);
  app.toggleAttribute('inert', Boolean(value));
  if (value) app.setAttribute('aria-hidden', 'true');
  else app.removeAttribute('aria-hidden');
}

function renderAuth() {
  if (web) return web.renderEntry();
  const auth = $('#auth');
  const onboardingNode = $('#onboarding');
  if (!auth) return;
  if (onboardingNode) onboardingNode.hidden = true;
  onboarding = null;
  authMode = state.users.length ? authMode : 'register';
  const isRegister = authMode === 'register';
  setAppInert(true);
  auth.hidden = false;

  auth.innerHTML = `
    <div class="auth__inner">
      <div class="auth__brand">
        <span class="auth__logo">${ICON('leaf')}</span>
        <h1>Ti<em>Med</em></h1>
        <p>Аптечка под контролем:<br>количество, места и сроки</p>
      </div>

      <div class="auth__card">
        <div class="segmented" role="tablist" aria-label="Вход или регистрация">
          <button class="${isRegister ? '' : 'is-active'}" type="button" role="tab"
            aria-selected="${!isRegister}" data-action="auth-mode" data-mode="login">Вход</button>
          <button class="${isRegister ? 'is-active' : ''}" type="button" role="tab"
            aria-selected="${isRegister}" data-action="auth-mode" data-mode="register">Регистрация</button>
        </div>

        <form id="auth-form" novalidate>
          ${isRegister ? `
            <label class="field" style="margin-top:0">
              <span class="field__label">Имя</span>
              <input id="auth-name" name="name" type="text" autocomplete="name" placeholder="Как к вам обращаться?" maxlength="40">
            </label>
          ` : ''}
          <label class="field" style="margin-top:${isRegister ? '11px' : '0'}">
            <span class="field__label">Почта</span>
            <input id="auth-email" name="email" type="email" autocomplete="email" placeholder="you@example.com">
          </label>
          <label class="field">
            <span class="field__label">Пароль <span class="mono">МИНИМУМ 6 СИМВОЛОВ</span></span>
            <span class="password-wrap">
              <input id="auth-pass" name="password" type="password" autocomplete="${isRegister ? 'new-password' : 'current-password'}" placeholder="••••••">
              <button class="password-toggle" type="button" data-action="toggle-password" aria-label="Показать пароль">
                ${ICON('eye')}
              </button>
            </span>
          </label>
          <div class="auth__error" id="auth-error" role="alert"></div>
          <button class="btn btn--primary auth__submit" type="submit">
            ${isRegister ? 'Создать аккаунт' : 'Войти'}
            ${ICON('arrow-right')}
          </button>
        </form>

        <div class="auth__divider">или</div>
        <button class="btn btn--ghost" type="button" data-action="auth-guest">
          ${ICON('leaf')} Продолжить как гость
        </button>
        ${migrationEntry}
      </div>

      <p class="auth__note">
        ${ICON('lock')}
        <span>Данные и пароль остаются только на этом устройстве.<br>Это MVP без сервера и реальной синхронизации.</span>
      </p>
    </div>
  `;
}

function switchAuthMode(mode) {
  if (!['login', 'register'].includes(mode) || mode === authMode) return;
  const email = $('#auth-email') ? $('#auth-email').value : '';
  authMode = mode;
  renderAuth();
  const emailInput = $('#auth-email');
  if (emailInput && email) emailInput.value = email;
  const first = authMode === 'register' ? $('#auth-name') : $('#auth-email');
  if (first) setTimeout(() => first.focus({ preventScroll: true }), 60);
}

function submitAuth() {
  const error = $('#auth-error');
  if (!error) return;
  const isRegister = authMode === 'register';
  const name = isRegister && $('#auth-name') ? $('#auth-name').value.trim() : '';
  const email = $('#auth-email') ? $('#auth-email').value.trim().toLowerCase() : '';
  const password = $('#auth-pass') ? $('#auth-pass').value : '';
  const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

  error.textContent = '';
  if (isRegister && name.length < 2) {
    error.textContent = 'Введите имя — хотя бы 2 символа';
    $('#auth-name').focus();
    return;
  }
  if (!emailPattern.test(email)) {
    error.textContent = 'Введите корректную почту';
    $('#auth-email').focus();
    return;
  }
  if (password.length < 6) {
    error.textContent = 'Пароль должен содержать минимум 6 символов';
    $('#auth-pass').focus();
    return;
  }

  if (isRegister) {
    if (findLocalProfile(state.users, email)) {
      error.textContent = 'Эта почта уже зарегистрирована. Войдите в аккаунт.';
      return;
    }
    const user = createUser({ name, email, password });
    state.session = user.id;
    save();
    $('#auth').hidden = true;
    startOnboarding(user);
    return;
  }

  const user = findLocalProfile(state.users, email);
  if (!user) {
    error.textContent = 'Аккаунт не найден. Сначала зарегистрируйтесь.';
    return;
  }
  if (user.pass !== hashPassword(password)) {
    error.textContent = 'Неверный пароль. Попробуйте ещё раз.';
    $('#auth-pass').select();
    return;
  }
  state.session = user.id;
  currentTab = 'today';
  kitFilter = 'all';
  kitQuery = '';
  save();
  $('#auth').hidden = true;
  if (!user.onboarded || !roleById(user.role) || !goalById(user.goal)) startOnboarding(user);
  else showApp();
}

async function enterGuest() {
  if (web && web.mode !== 'guest') web.openLocal();
  if (!await legacyFence.enter() || !legacyFence.writable()) {
    if (web?.mode === 'guest') web.exitLocal();
    toast('Локальные данные доступны в разделе «Резервная копия и сверка».');
    return;
  }
  if (web && web.mode !== 'guest') {
    legacyFence.leave();
    return;
  }
  if (cutoverEnabled) reloadLocalState();
  guestLogin();
}

function guestLogin() {
  let guest = state.users.find((user) => user.guest);
  if (!guest) {
    guest = createUser({ name: 'Гость', email: '', password: uid(), guest: true });
  }
  state.session = guest.id;
  currentTab = 'today';
  kitFilter = 'all';
  kitQuery = '';
  save();
  const auth = $('#auth');
  if (auth) auth.hidden = true;
  if (!guest.onboarded || !roleById(guest.role) || !goalById(guest.goal)) startOnboarding(guest);
  else showApp();
}

/* ============================================================
   Onboarding survey
   ============================================================ */
function startOnboarding(user, edit = false) {
  if (!user) return;
  onboarding = {
    mode: edit ? 'edit' : 'new',
    step: 0,
    role: roleById(user.role) ? user.role : null,
    goal: goalById(user.goal) ? user.goal : null,
    demo: !edit
  };
  const auth = $('#auth');
  if (auth) auth.hidden = true;
  setAppInert(true);
  renderOnboarding();
}

function onboardingOptions(items, selectedId, action) {
  return items.map((item) => `
    <button class="onb-option${selectedId === item.id ? ' is-selected' : ''}" type="button"
      data-action="${action}" data-value="${item.id}" aria-pressed="${selectedId === item.id}">
      <span class="onb-option__icon">${ICON(item.icon)}</span>
      <b>${E(item.label)}</b>
      <small>${E(item.hint)}</small>
    </button>
  `).join('');
}

function renderOnboarding() {
  const node = $('#onboarding');
  const user = me();
  if (!node || !onboarding || !user) return;
  const isEdit = onboarding.mode === 'edit';
  const step = onboarding.step;
  const selectedRole = roleById(onboarding.role);
  const selectedGoal = goalById(onboarding.goal);

  let content = '';
  let foot = '';

  if (step === 0) {
    content = `
      <span class="onb__eyebrow">Шаг 1 из 2 · знакомство</span>
      <h1>Кто вы?</h1>
      <p class="onb__sub">Подберём порядок экранов и подсказки под ваш ритм. Это займёт меньше минуты.</p>
      <div class="onb__options" role="group" aria-label="Кто вы">
        ${onboardingOptions(ROLES, onboarding.role, 'onb-role')}
      </div>
    `;
    foot = `
      <button class="btn btn--primary" type="button" data-action="onb-next" ${onboarding.role ? '' : 'disabled'}>
        Дальше ${ICON('arrow-right')}
      </button>
      <p class="onb__hint">${onboarding.role ? 'Можно изменить позже в профиле' : 'Выберите один вариант, чтобы продолжить'}</p>
    `;
  } else if (step === 1) {
    content = `
      <button class="onb__back" type="button" data-action="onb-back">${ICON('arrow-left')} Назад</button>
      <span class="onb__eyebrow">Шаг 2 из 2 · цель</span>
      <h1>Что должно стать <span>проще?</span></h1>
      <p class="onb__sub">Выберите главную цель — TiMed будет чаще показывать то, что важно именно вам.</p>
      <div class="onb__options" role="group" aria-label="Главная цель">
        ${onboardingOptions(GOALS, onboarding.goal, 'onb-goal')}
      </div>
    `;
    foot = `
      <button class="btn btn--primary" type="button" data-action="onb-next" ${onboarding.goal ? '' : 'disabled'}>
        Готово ${ICON('arrow-right')}
      </button>
      <p class="onb__hint">${onboarding.goal ? 'Остался последний шаг' : 'Выберите одну цель, чтобы продолжить'}</p>
    `;
  } else {
    content = `
      <button class="onb__back" type="button" data-action="onb-back">${ICON('arrow-left')} Назад</button>
      <span class="onb__eyebrow">${isEdit ? 'Профиль' : 'Всё готово'}</span>
      <div class="onb-done-hero">${ICON('leaf')}</div>
      <h1>${isEdit ? 'Проверьте ответы' : 'Аптечка готова <span>к старту</span>'}</h1>
      <p class="onb__sub">${isEdit ? 'Обновите то, что изменилось. Остальные данные останутся на месте.' : `Приятно познакомиться, ${E(firstName(user.name))}. Вот что мы запомнили:`}</p>

      <div class="onb-summary">
        <div class="onb-summary__row">
          <span class="onb-option__icon">${ICON(selectedRole ? selectedRole.icon : 'users')}</span>
          <div class="onb-summary__body"><span>Кто вы</span><b>${E(selectedRole ? selectedRole.label : 'Не выбран')}</b></div>
          <button class="onb-summary__edit" type="button" data-action="onb-edit" data-step="0" aria-label="Изменить ответ «Кто вы»">${ICON('edit')}</button>
        </div>
        <div class="onb-summary__row">
          <span class="onb-option__icon">${ICON(selectedGoal ? selectedGoal.icon : 'sparkles')}</span>
          <div class="onb-summary__body"><span>Главная цель</span><b>${E(selectedGoal ? selectedGoal.label : 'Не выбрана')}</b></div>
          <button class="onb-summary__edit" type="button" data-action="onb-edit" data-step="1" aria-label="Изменить цель">${ICON('edit')}</button>
        </div>
      </div>

      ${isEdit ? '' : `
        <label class="switch">
          <input type="checkbox" id="onb-demo" ${onboarding.demo ? 'checked' : ''}>
          <span class="switch__track"></span>
          <span class="switch__body"><b>Заполнить демо-аптечкой</b><small>8 лекарств, расписание и журнал для знакомства</small></span>
        </label>
      `}
    `;
    foot = `
      <button class="btn btn--primary" type="button" data-action="onb-finish">
        ${isEdit ? 'Сохранить ответы' : 'Открыть аптечку'} ${ICON('arrow-right')}
      </button>
      <p class="onb__hint">${isEdit ? 'Изменения сохранятся в профиле' : 'Всё можно изменить в разделе «Ещё»'}</p>
    `;
  }

  node.hidden = false;
  node.innerHTML = `
    <div class="onb__inner">
      <header class="onb__top">
        <div class="brand">
          <span class="brand__mark">${ICON('leaf')}</span>
          <span>Ti<em>Med</em></span>
        </div>
        <div class="onb__steps" aria-hidden="true">
          ${[0, 1, 2].map((index) => `<span class="onb__step${index < step ? ' is-done' : ''}${index === step ? ' is-current' : ''}"></span>`).join('')}
        </div>
        ${isEdit ? `<button class="icon-btn icon-btn--plain onb__close" type="button" data-action="onb-close" aria-label="Закрыть">${ICON('x')}</button>` : ''}
      </header>
      <div class="onb__content">${content}</div>
      <footer class="onb__foot">${foot}</footer>
    </div>
  `;
  node.scrollTop = 0;
}

function finishOnboarding() {
  const user = me();
  if (!user || !onboarding) return;
  if (!onboarding.role || !onboarding.goal) {
    onboarding.step = !onboarding.role ? 0 : 1;
    renderOnboarding();
    toast('Ответьте на оба вопроса');
    return;
  }
  const wasEdit = onboarding.mode === 'edit';
  const withDemo = !wasEdit && Boolean($('#onb-demo') ? $('#onb-demo').checked : onboarding.demo);
  user.role = onboarding.role;
  user.goal = onboarding.goal;
  user.onboarded = true;
  let seeded = false;
  if (!wasEdit && withDemo) seeded = seedDemo(user);
  save();
  onboarding = null;
  const node = $('#onboarding');
  if (node) node.hidden = true;
  currentTab = wasEdit ? 'more' : 'today';
  kitFilter = 'all';
  showApp();
  toast(wasEdit ? 'Ответы профиля обновлены' : (seeded ? 'Добро пожаловать! Примеры уже внутри' : 'Добро пожаловать в TiMed'));
}

function closeOnboardingEdit() {
  if (!onboarding || onboarding.mode !== 'edit') return;
  onboarding = null;
  const node = $('#onboarding');
  if (node) node.hidden = true;
  currentTab = 'more';
  showApp();
}

function showApp() {
  const user = me();
  if (!user) {
    renderAuth();
    return;
  }
  const auth = $('#auth');
  const onboardingNode = $('#onboarding');
  if (auth) auth.hidden = true;
  if (onboardingNode) onboardingNode.hidden = true;
  setAppInert(false);
  renderView();
}

/* Receipt images and text stay on this device. No medicine is saved until review. */
function cleanupReceipt() {
  if (scannerForReceipt) stopScanner();
  cancelReceiptJob();
  stopReceiptCamera();
  if (receiptPreviewUrl) URL.revokeObjectURL(receiptPreviewUrl);
  receiptPreviewUrl = null;
  receiptFile = null;
  receiptImage = null;
  receiptRotation = 0;
  receiptText = '';
  receiptPendingRows = [];
  fiscalReceipt = null;
}

function openReceipt() {
  if (web?.user) {
    toast('Чеки доступны только в гостевом режиме');
    return;
  }
  cleanupReceipt();
  renderReceiptInput();
}

function renderReceiptInput() {
  receiptPendingRows = [];
  fiscalReceipt = null;
  openSheet(`
    ${sheetHead('Аптечный чек', 'Сканируйте фискальный QR-код ГНС, выберите фото или вставьте ссылку')}
    <button class="btn btn--primary" type="button" data-action="receipt-scan">Сканировать QR-код чека</button>
    <form id="receipt-link-form" novalidate>
      <label class="field"><span class="field__label">Ссылка на электронный чек ГНС</span>
        <input name="url" type="url" maxlength="512" autocomplete="off" spellcheck="false" placeholder="https://tax.salyk.kg/…"></label>
      <button class="btn btn--ghost" type="submit">Получить чек по ссылке</button>
    </form>
    <label class="field"><span class="field__label">Фото из галереи</span>
      <input id="receipt-file" type="file" accept="image/*,.heic,.heif" data-receipt-file></label>
    <label class="btn btn--ghost receipt-capture">
      <input type="file" accept="image/*,.heic,.heif" capture="environment" data-receipt-file>
      Сделать фото камерой телефона
    </label>
    <button class="btn btn--ghost" id="receipt-camera" type="button" data-action="receipt-camera">Открыть камеру в приложении</button>
    <video id="receipt-video" class="receipt-media" autoplay playsinline muted hidden></video>
    <button class="btn btn--ghost" id="receipt-shot" type="button" data-action="receipt-shot" hidden>Сделать снимок</button>
    <img id="receipt-preview" class="receipt-media" alt="Предпросмотр чека" hidden>
    <button class="btn btn--ghost" id="receipt-rotate" type="button" data-action="receipt-rotate" hidden>Повернуть на 90°</button>
    <button class="btn btn--ghost" id="receipt-recognize" type="button" data-action="receipt-recognize" hidden>Распознать текст (OCR)</button>
    <button class="btn btn--ghost" id="receipt-cancel" type="button" data-action="receipt-cancel" hidden>Отменить обработку</button>
    <p id="receipt-progress" class="form-hint" role="status"></p>
    <label class="field"><span class="field__label">Или введите текст чека вручную</span>
      <textarea id="receipt-text" rows="5" maxlength="25000" placeholder="Перепишите строки с лекарствами">${E(receiptText)}</textarea></label>
    <button class="btn btn--ghost" type="button" data-action="receipt-parse">Проверить текст</button>
    <button class="btn btn--ghost" type="button" data-action="receipt-manual-row">Добавить позицию вручную</button>
    <p class="form-hint">Фото обрабатывается в браузере. Для электронного чека ссылка передаётся в ГНС; для OCR могут загружаться языковые модели.</p>
  `);
  showReceiptPreview();
}

function showReceiptPreview(showImage = true) {
  if (receiptPreviewUrl) URL.revokeObjectURL(receiptPreviewUrl);
  receiptPreviewUrl = showImage && receiptImage ? URL.createObjectURL(receiptImage) : null;
  const image = $('#receipt-preview');
  if (!image) return;
  if (receiptPreviewUrl) image.src = receiptPreviewUrl;
  else image.removeAttribute('src');
  image.hidden = $('#receipt-recognize').hidden = $('#receipt-rotate').hidden = !receiptPreviewUrl;
}

function setReceiptBusy(busy) {
  if (!$('#receipt-cancel')) return;
  $('#receipt-cancel').hidden = !busy;
  $('#receipt-recognize').disabled = $('#receipt-rotate').disabled = busy;
}

function cancelReceiptJob(message) {
  receiptJob?.abort();
  receiptJob = null;
  setReceiptBusy(false);
  if (message && $('#receipt-progress')) $('#receipt-progress').textContent = message;
}

function stopReceiptCamera() {
  photoCamera?.abort();
  photoCamera = null;
  const video = $('#receipt-video');
  if (!video) return;
  video.hidden = $('#receipt-shot').hidden = true;
  $('#receipt-camera').disabled = false;
}

async function openReceiptCamera() {
  const video = $('#receipt-video');
  if (!video) return;
  cancelReceiptJob();
  stopReceiptCamera();
  showReceiptPreview();
  const camera = new AbortController();
  photoCamera = camera;
  const status = $('#receipt-progress');
  status.textContent = 'Запрашиваем доступ к камере…';
  $('#receipt-camera').disabled = true;
  try {
    stopScanner();
    video.hidden = false;
    video.muted = true;
    await capturePhoto(video, camera.signal);
    if (photoCamera !== camera || !video.isConnected) return;
    $('#receipt-shot').hidden = false;
    status.textContent = '';
  } catch (error) {
    if (photoCamera !== camera || !status.isConnected) return;
    stopReceiptCamera();
    status.textContent = `Камера недоступна: ${error.message}. Сделайте фото камерой телефона, выберите файл или введите текст.`;
  }
}

async function takeReceiptPhoto() {
  const camera = photoCamera;
  if (!camera) return;
  const button = $('#receipt-shot');
  button.disabled = true;
  try {
    const file = await photoToBlob($('#receipt-video'));
    if (photoCamera === camera) await loadReceiptPhoto(file);
  } catch (error) {
    if (photoCamera === camera) $('#receipt-progress').textContent = error.message;
  } finally {
    button.disabled = false;
  }
}

async function loadReceiptPhoto(file, rotation = 0) {
  cancelReceiptJob();
  stopReceiptCamera();
  showReceiptPreview(false);
  const job = new AbortController();
  receiptJob = job;
  const status = $('#receipt-progress');
  setReceiptBusy(true);
  status.textContent = 'Подготовка изображения…';
  try {
    const image = await prepareReceiptImage(file, rotation, job.signal);
    if (receiptJob !== job || !status.isConnected) return;
    receiptFile = file;
    receiptImage = image;
    receiptRotation = rotation;
    showReceiptPreview();
    status.textContent = 'Ищем фискальный QR-код на фото…';
  } catch (error) {
    if (receiptJob === job && status.isConnected) {
      status.textContent = receiptImage ? `${error.message} Предыдущее фото сохранено.` : error.message;
      cancelReceiptJob();
      showReceiptPreview();
    }
    return;
  }

  try {
    const result = await decodeBarcodeFile(new File([receiptImage], 'receipt.jpg', { type: receiptImage.type }), true);
    if (receiptJob === job && status.isConnected) await showFiscalReceipt(result.decodedText, job, status);
  } catch {
    if (receiptJob === job && status.isConnected) {
      status.textContent = 'QR-код на фото не найден. Распознайте текст (OCR) или вставьте ссылку на чек.';
    }
  } finally {
    if (receiptJob === job) cancelReceiptJob();
  }
}

async function showFiscalReceipt(input, job, status) {
  status.textContent = 'Получаем электронный чек у ГНС…';
  try {
    const ticket = await fetchFiscalTicket(input, job.signal);
    if (receiptJob !== job || !status.isConnected) return;
    fiscalReceipt = ticket;
    receiptText = $('#receipt-text').value;
    renderReceiptReview(fiscalReceiptRows(ticket));
  } catch (error) {
    if (receiptJob === job && status.isConnected) {
      status.textContent = `${error.message} ${receiptImage ? 'Распознайте текст (OCR)' : 'Выберите фото для OCR'} или введите текст вручную.`;
    }
  }
}

async function importFiscalReceipt(input) {
  const status = $('#receipt-progress');
  if (!status) return;
  cancelReceiptJob();
  stopReceiptCamera();
  if ($('#receipt-preview').hidden) showReceiptPreview();
  const job = new AbortController();
  receiptJob = job;
  setReceiptBusy(true);
  try {
    await showFiscalReceipt(input, job, status);
  } finally {
    if (receiptJob === job) cancelReceiptJob();
  }
}

async function runReceiptOcr() {
  if (!receiptImage || receiptJob) return;
  stopReceiptCamera();
  const job = new AbortController();
  receiptJob = job;
  const status = $('#receipt-progress');
  setReceiptBusy(true);
  status.textContent = 'Запуск распознавания…';
  try {
    const result = await recognizeReceipt(receiptImage, {
      workerPath, corePath: `${import.meta.env.BASE_URL}ocr/core`, signal: job.signal,
      onProgress: (stage, progress) => {
        if (receiptJob !== job || !status.isConnected) return;
        const label = stage === 'recognizing text' ? 'Распознавание текста' : 'Подготовка OCR';
        status.textContent = `${label}: ${Math.round((progress || 0) * 100)}%`;
      },
    });
    if (receiptJob !== job || !status.isConnected) return;
    if (!result.text?.trim() || !(result.confidence >= MIN_RECEIPT_CONFIDENCE)) {
      status.textContent = 'Низкая разборчивость чека. Переснимите его при хорошем освещении или введите текст вручную.';
      return;
    }
    reviewReceipt(result.text, result.lines);
  } catch (error) {
    if (receiptJob === job && status.isConnected)
      status.textContent = `Ошибка OCR: ${error.message || error}. Повторите или введите текст вручную.`;
  } finally {
    if (receiptJob === job) cancelReceiptJob();
  }
}

function reviewReceipt(text, ocrLines) {
  const rows = parseReceipt(text, undefined, { ocrLines });
  if (!rows.length) {
    $('#receipt-progress').textContent = 'Товарные строки не найдены. Переснимите чек, исправьте текст или добавьте позицию вручную.';
    return;
  }
  receiptText = ocrLines ? text : $('#receipt-text').value;
  cancelReceiptJob();
  stopReceiptCamera();
  renderReceiptReview(rows);
}

function receiptRowValues(form) {
  return $$('[data-receipt-row]', form).map((row) => ({
    name: row.querySelector('[name="name"]').value,
    count: row.querySelector('[name="count"]').value,
    qty: row.querySelector('[name="qty"]').value,
    unit: row.querySelector('[name="unit"]').value,
    expMonth: row.querySelector('[name="exp"]').value,
    placeId: row.querySelector('[name="place"]').value,
    target: row.querySelector('[name="target"]').value,
    selected: row.querySelector('[name="selected"]').checked,
  }));
}

const receiptMoney = (minor) => `${(minor / 100).toLocaleString('ru', { minimumFractionDigits: 2 })} сом`;

function receiptRow(item, user, expanded = false) {
  return `<section class="receipt-row" data-receipt-row ${item.packSize ? `data-pack-size="${E(item.packSize)}" data-pack-unit="${E(item.unit)}"` : ''}>
    <div class="receipt-row__actions">
      <label><input type="checkbox" name="selected" aria-label="Добавить: ${E(item.name || 'новая позиция')}"> Добавить</label>
      <button class="btn btn--ghost btn--sm" type="button" data-action="receipt-remove">Отклонить</button>
    </div>
    <details ${expanded ? 'open' : ''}>
      <summary><strong>${E(item.name || 'Новая позиция')}</strong>
        ${item.uncertain ? '<span class="form-hint">Требуется проверка</span>' : ''}
        <span class="form-hint" data-pack-count ${item.count ? '' : 'hidden'}>Упаковок: ${E(item.count)}</span></summary>
      ${item.raw ? `<p class="form-hint">Строка: ${E(item.raw)}</p>` : ''}
      ${item.catalogName ? `<p class="form-hint">Совпадение в каталоге: ${E(item.catalogName)}</p>` : ''}
      ${item.suggestion ? `<p class="form-hint">Похожее название в каталоге: ${E(item.suggestion)}</p>` : ''}
      ${item.unitPriceMinor != null ? `<p class="form-hint">Цена: ${E(receiptMoney(item.unitPriceMinor))} · Сумма: ${E(receiptMoney(item.totalMinor))}</p>` : ''}
      ${item.fiscalQuantity != null && item.count == null ? `<p class="form-hint">Количество по данным ГНС: ${E(item.fiscalQuantity)}. Уточните единицу и запас вручную.</p>` : ''}
      ${item.dosage ? `<p class="form-hint">Дозировка по чеку: ${E(item.dosage)}</p>` : ''}
      ${item.form ? `<p class="form-hint">Форма выпуска: ${E(item.form)}</p>` : ''}
      ${item.packSize ? `<p class="form-hint">В упаковке: ${E(item.packSize)} ${E(item.unit)}. Проверьте количество в запасе.</p>` : ''}
      <label class="field"><span class="field__label">Название</span><input name="name" value="${E(item.name || '')}" required></label>
      <div class="field-row">
        <label class="field"><span class="field__label">Упаковок по чеку</span><input name="count" value="${E(item.count ?? '')}" type="number" min="1" placeholder="Не указано"></label>
        <label class="field"><span class="field__label">Количество в запасе</span><input name="qty" value="${E(item.qty ?? '')}" data-from-packs="${E(item.qty ?? '')}" type="number" min="0" step="any" placeholder="Укажите" required></label>
      </div>
      <div class="field-row">
        <label class="field"><span class="field__label">Единица запаса</span><select name="unit">${UNITS.map((unit) =>
          `<option value="${E(unit)}" ${unit === (item.unit || 'шт.') ? 'selected' : ''}>${E(unit)}</option>`).join('')}</select></label>
        <label class="field"><span class="field__label">Срок годности</span><input name="exp" type="month" placeholder="ГГГГ-ММ" required></label>
      </div>
      <label class="field"><span class="field__label">Место</span><select name="place" required>
        <option value="">Выберите место</option>${user.places.map((place) =>
          `<option value="${E(place.id)}">${E(place.name)}</option>`).join('')}
      </select></label>
      <label class="field"><span class="field__label">Повторная покупка</span><select name="target">
        <option value="new">Новая партия</option>${receiptRefillOptions(item.name || '', user)}
      </select></label>
    </details>
  </section>`;
}

function receiptRefillOptions(name, user) {
  return user.meds.filter((med) => med.name.toLocaleLowerCase('ru') === name.trim().toLocaleLowerCase('ru')).map((med) =>
    `<option value="${E(med.id)}">Пополнить: ${E(med.name)} · до ${E(fmtExpiry(med.exp))}</option>`).join('');
}

function updateReceiptSelection() {
  const selected = $$('#receipt-review [name="selected"]:checked').length;
  const submit = $('#receipt-submit');
  const remaining = receiptPendingRows.length;
  const next = $('#receipt-next');
  next.hidden = !remaining;
  if (remaining) {
    next.textContent = `Показать ещё ${Math.min(remaining, RECEIPT_PAGE_SIZE)} · осталось ${remaining}`;
    submit.disabled = true;
    submit.textContent = 'Сначала покажите все позиции';
    return;
  }
  submit.disabled = !selected || Boolean($('#receipt-duplicate:not(:checked)'));
  submit.textContent = selected ? `Подтвердить и добавить (${selected})` : 'Выберите позиции для добавления';
}

function renderReceiptReview(rows, manual = false) {
  const user = me();
  if (!user) return;
  receiptPendingRows = rows.slice(RECEIPT_PAGE_SIZE);
  openSheet(`
    ${sheetHead('Проверьте чек', 'Откройте нужные строки, заполните данные по упаковке и отметьте их для добавления')}
    <form id="receipt-review" novalidate>
      ${fiscalReceipt ? `<p class="form-hint">Электронный чек ГНС · ${E(fiscalPurchase(fiscalReceipt).date)} · Итого: ${E(receiptMoney(fiscalReceipt.totalMinor))}</p>` : ''}
      ${hasFiscalReceipt(user, fiscalReceipt?.fingerprint) ? `<p class="form-error" role="alert">Позиции из этого чека уже добавлялись.</p>
        <label><input type="checkbox" id="receipt-duplicate"> Подтвердить повторное добавление</label>` : ''}
      ${receiptPendingRows.length ? `<p class="form-hint">Найдено позиций: ${rows.length}. Открывайте их частями по ${RECEIPT_PAGE_SIZE}; уже заполненные поля сохраняются.</p>` : ''}
      <div id="receipt-rows">${rows.slice(0, RECEIPT_PAGE_SIZE).map((item) => receiptRow(item, user, manual)).join('')}</div>
      <div class="form-error" id="receipt-error" role="alert"></div>
      <button class="btn btn--ghost" type="button" id="receipt-next" data-action="receipt-next" hidden></button>
      <button class="btn btn--ghost" type="button" data-action="receipt-add-row">Добавить пропущенную позицию</button>
      <button class="btn btn--primary" type="submit" id="receipt-submit" disabled>Выберите позиции для добавления</button>
      <button class="btn btn--ghost" type="button" data-action="receipt-back">Вернуться к фото или тексту</button>
    </form>
  `);
  updateReceiptSelection();
}

function confirmReceipt(form) {
  if (!localWorkspace()) return;
  const user = me();
  const error = $('#receipt-error');
  if (receiptPendingRows.length) {
    error.textContent = 'Перед сохранением покажите оставшиеся позиции чека.';
    return;
  }
  let count;
  try {
    count = applyReceiptRows(user, receiptRowValues(form), {
      ticket: fiscalReceipt, allowDuplicate: $('#receipt-duplicate')?.checked,
    });
  } catch (issue) {
    error.textContent = issue.message;
    return;
  }
  try {
    save();
  } catch {
    error.textContent = 'Не удалось сохранить позиции на устройстве.';
    return;
  }
  closeSheet();
  currentTab = 'kit';
  renderView();
  toast(`Добавлено позиций: ${count}`);
}

/* ============================================================
   Scanner (real camera: html5-qrcode + native BarcodeDetector when available)
   ============================================================ */
function setScanStatus(text, kind) {
  const status = $('#scanner-status');
  if (!status) return;
  status.textContent = text;
  status.classList.toggle('is-error', kind === 'error');
  status.classList.toggle('is-ok', kind === 'ok');
}

function scanErrorMessage(error) {
  switch (error?.name) {
  case 'NotAllowedError':
  case 'SecurityError':
    return 'Доступ к камере запрещён. Разрешите его в настройках браузера или введите вручную';
  case 'NotFoundError':
  case 'OverconstrainedError':
    return 'Выбранная камера недоступна. Переключите камеру или загрузите фото кода';
  case 'NotReadableError':
  case 'AbortError':
    return 'Камера не запустилась или занята. Повторите попытку или загрузите фото';
  case 'TimeoutError':
    return 'Камера открылась, но не передаёт видео. Повторите попытку или загрузите фото';
  case 'NotSupportedError':
    return 'Камера требует HTTPS или браузер с поддержкой getUserMedia';
  default:
    return 'Не удалось запустить сканер. Загрузите фото кода или введите данные вручную';
  }
}

function scanDiagnostic({ stage, method, label, detail, error }) {
  const log = $('#scanner-log');
  const reason = error && [error.name || 'Error', error.constraint].filter(Boolean).join(' — ');
  const line = [stage, method, label, detail, reason].filter(Boolean).join(' · ');
  const lines = log.textContent.trimEnd().split('\n');
  if (lines.at(-1) !== line) log.textContent = [...lines.slice(-23), line].join('\n') + '\n';
}

function renderScannerZoom(camera, { disabled = false, keepThumb = false } = {}) {
  const range = camera?.getZoom();
  $('#scanner-zoom').hidden = !range;
  if (!range) return;
  const input = $('#scanner-zoom-range');
  if (!keepThumb) {
    input.min = range.min;
    input.max = range.max;
    input.step = range.step ?? 'any';
    input.value = range.current ?? range.min;
  }
  input.disabled = disabled;
  $('#scanner-zoom-value').textContent = range.current === null ? '—' : `${Number(range.current.toFixed(3))}×`;
}

const SCANNER_AIM_HINT = 'Наведите камеру на код. Если он размыт, отодвиньте упаковку.';
const SCANNER_ZOOM_ERROR = 'Камера не подтвердила изменение зума. Сканирование продолжается.';

async function changeScannerZoom(level) {
  const camera = scannerCamera;
  if (!camera || !Number.isFinite(level)) return;
  if (scannerZoomRequest?.camera === camera) {
    scannerZoomRequest.level = level;
    return;
  }
  const request = { camera, level };
  scannerZoomRequest = request;
  // Keep only the latest position while the camera is busy or cooling down.
  const ZOOM_INTERVAL_MS = 120;
  while (scannerCamera === camera && request.level !== null) {
    const requested = request.level;
    request.level = null;
    const applied = await camera.setZoom(requested);
    if (scannerCamera !== camera) break;
    renderScannerZoom(camera, { keepThumb: request.level !== null });
    if (!applied && request.level === null) {
      setScanStatus(SCANNER_ZOOM_ERROR, 'error');
    } else if (applied && $('#scanner-status').textContent === SCANNER_ZOOM_ERROR) {
      setScanStatus(SCANNER_AIM_HINT);
    }
    await new Promise((resolve) => setTimeout(resolve, ZOOM_INTERVAL_MS));
  }
  if (scannerZoomRequest === request) scannerZoomRequest = null;
}

async function startScanner(facing = 'environment', tryAnother = false) {
  const scanner = $('#scanner');
  const frame = $('#scanner-frame');
  const video = $('#scanner-video');
  const previousDeviceId = tryAnother && lastScannerDevice?.facing === facing ? lastScannerDevice.id : undefined;
  scannerJob?.abort();
  const job = new AbortController();
  scannerJob = job;
  scanHandled = false;
  lastScannerDevice = null;
  scannerCamera = null;
  renderScannerZoom(null);

  scanner.hidden = false;
  scanner.setAttribute('aria-hidden', 'false');
  $('#scanner-title').textContent = scannerForReceipt ? 'Наведите камеру на QR-код чека' : 'Наведите камеру на упаковку';
  $('.scanner__demo', scanner).textContent = scannerForReceipt ? 'Электронный чек ГНС' : 'Сканер штрих-кода';
  $('[data-action="scan-manual"]', scanner).hidden = scannerForReceipt;
  $('label[for="scanner-file"]', scanner).hidden = scannerForReceipt;
  if (scannerForReceipt) {
    $('#sheet-root').inert = true;
    if (!scanner.contains(document.activeElement)) $('[data-action="scan-cancel"]', scanner).focus();
  }
  frame.classList.remove('is-live');
  $('#scanner-camera').value = facing;
  $('#scanner-log').textContent = `Камера: ${facing === 'user' ? 'передняя' : 'задняя'}\n`;
  setScanStatus('Запрос доступа к камере…');

  try {
    const camera = await startBarcode(video, onScanSuccess, facing, {
      signal: job.signal, previousDeviceId, qrOnly: scannerForReceipt,
      diagnostics: (entry) => { if (scannerJob === job) scanDiagnostic(entry); },
      onEnded() {
        if (scannerJob !== job) return;
        scannerCamera = null;
        renderScannerZoom(null);
        frame.classList.remove('is-live');
        scanDiagnostic({ stage: 'preview', detail: 'track ended' });
        setScanStatus('Камера отключилась. Повторите попытку или загрузите фото', 'error');
        job.abort();
      },
    });
    if (scannerJob !== job || job.signal.aborted) return;
    scannerCamera = camera;
    lastScannerDevice = { facing, id: camera.deviceId };
    frame.classList.add('is-live');
    setScanStatus(SCANNER_AIM_HINT);
    renderScannerZoom(camera, { disabled: true });
    await camera.ready;
    if (scannerCamera === camera) renderScannerZoom(camera);
  } catch (error) {
    if (scannerJob !== job || job.signal.aborted) return;
    scanDiagnostic({ stage: 'scanner', error });
    setScanStatus(scanErrorMessage(error), 'error');
  }
}

function stopScanner() {
  const returnToReceipt = scannerForReceipt;
  scannerForReceipt = false;
  scannerJob?.abort();
  scannerJob = null;
  scannerCamera = null;
  renderScannerZoom(null);
  const scanner = $('#scanner');
  const frame = $('#scanner-frame');
  if (frame) frame.classList.remove('is-live');
  if (scanner) {
    scanner.hidden = true;
    scanner.setAttribute('aria-hidden', 'true');
  }
  if (returnToReceipt) {
    $('#sheet-root').inert = false;
    $('[data-action="receipt-scan"]')?.focus({ preventScroll: true });
  }
}

async function scanFile(file) {
  stopScanner();
  const job = new AbortController();
  scannerJob = job;
  scanHandled = false;
  const scanner = $('#scanner');
  scanner.hidden = false;
  scanner.setAttribute('aria-hidden', 'false');
  $('#scanner-log').textContent = '';
  setScanStatus('Читаем код на фото…');
  try {
    const result = await decodeBarcodeFile(file);
    if (scannerJob === job) onScanSuccess(result.decodedText, { result });
  } catch {
    if (scannerJob === job) setScanStatus('Код на фото не найден. Выберите более чёткий снимок или введите код вручную', 'error');
  }
}

function onScanSuccess(decodedText, result) {
  if (scanHandled) return;
  const code = String(decodedText || '').trim();
  if (!code) return;
  if (scannerForReceipt) {
    try {
      fiscalTicketUrl(code);
    } catch (error) {
      setScanStatus(error.message, 'error');
      return;
    }
    scanHandled = true;
    stopScanner();
    importFiscalReceipt(code);
    return;
  }
  const format = String(result?.result?.format?.formatName || '').toUpperCase();
  const gs1 = gs1Fields(code);
  if (!gs1 && (format === 'QR_CODE' || /^(?:[a-z][a-z\d+.-]*:|www\.)/i.test(code))) {
    setScanStatus('Произвольный QR-код не является данными о лекарстве. Сканируйте штрихкод или введите данные вручную', 'error');
    return;
  }
  scanHandled = true;

  if (navigator.vibrate) navigator.vibrate(200);
  setScanStatus('Код считан', 'ok');
  stopScanner();

  const user = me();
  if (!user) return;

  if (web?.user) {
    web.scan(gs1?.gtin || code, gs1 ? 'gs1' : format === 'EAN_8' ? 'ean8' : 'gtin');
    return;
  }
  const prefill = barcodePrefill(gs1?.gtin || code, user.meds, user.confirmedBarcodes || []);
  toast(prefill.name ? `Найдено: ${prefill.name}` : 'Код считан. Укажите название');
  openMedForm(null, prefill);
}

document.addEventListener('visibilitychange', () => {
  const scanner = $('#scanner');
  if (document.hidden && scanner && !scanner.hidden) stopScanner();
  if (document.hidden && photoCamera) stopReceiptCamera();
});
window.addEventListener('pagehide', () => {
  if ($('#migration-source')) closeSheet(false);
  legacyFence.leave();
  web?.pagehide();
  stopScanner();
  stopReceiptCamera();
  cancelReceiptJob();
});
window.addEventListener('pageshow', (event) => {
  if (!event.persisted) return;
  if (cutoverEnabled && localWorkspace()) {
    void legacyFence.enter().then((writable) => {
      if (!writable || !legacyFence.writable()) {
        if (web) web.exitLocal();
        else renderAuth();
      } else if (localWorkspace()) {
        closeSheet(false);
        reloadLocalState();
        if (web && !me()) web.exitLocal();
        else boot();
      }
    });
  } else web?.pageshow();
});
document.addEventListener('visibilitychange', () => {
  web?.visibility(document.hidden);
  if (!document.hidden) migration.revalidate();
});
window.addEventListener('storage', (event) => migration.storageChanged(event));

/* ============================================================
   Event handling
   ============================================================ */
function handleAction(action, element) {
  const data = element.dataset;
  if (migration.action(action)) return;
  if (web?.action(action, data, element)) return;
  switch (action) {
    case 'tab':
      setTab(data.tab);
      break;
    case 'go-kit':
      kitFilter = data.filter || 'all';
      kitQuery = '';
      setTab('kit');
      break;
    case 'filter':
      kitFilter = data.filter || 'all';
      renderView();
      break;
    case 'clear-search':
      kitQuery = '';
      renderView();
      setTimeout(() => {
        const search = $('#kit-search');
        if (search) search.focus({ preventScroll: true });
      }, 50);
      break;
    case 'reset-filters':
      kitQuery = '';
      kitFilter = 'all';
      renderView();
      break;
    case 'add-med':
      openAddChoice();
      break;
    case 'manual-add':
      openMedForm();
      break;
    case 'receipt-open':
      openReceipt();
      break;
    case 'receipt-scan':
      cancelReceiptJob();
      stopReceiptCamera();
      scannerForReceipt = true;
      startScanner();
      break;
    case 'receipt-camera':
      openReceiptCamera();
      break;
    case 'receipt-shot':
      takeReceiptPhoto();
      break;
    case 'receipt-rotate':
      if (receiptFile && !receiptJob) loadReceiptPhoto(receiptFile, (receiptRotation + 90) % 360);
      break;
    case 'receipt-recognize':
      runReceiptOcr();
      break;
    case 'receipt-cancel':
      cancelReceiptJob('Обработка отменена. Можно повторить распознавание или выбрать фото.');
      if ($('#receipt-preview').hidden) showReceiptPreview();
      break;
    case 'receipt-parse':
      reviewReceipt($('#receipt-text')?.value || '');
      break;
    case 'receipt-manual-row':
      receiptText = $('#receipt-text').value;
      cancelReceiptJob();
      stopReceiptCamera();
      renderReceiptReview([{ uncertain: true }], true);
      break;
    case 'receipt-next': {
      const list = $('#receipt-rows');
      const firstIndex = list.children.length;
      const next = receiptPendingRows.splice(0, RECEIPT_PAGE_SIZE);
      list.insertAdjacentHTML('beforeend', next.map((item) => receiptRow(item, me())).join(''));
      updateReceiptSelection();
      list.children[firstIndex]?.querySelector('summary').focus();
      break;
    }
    case 'receipt-add-row':
      $('#receipt-rows').insertAdjacentHTML('beforeend', receiptRow({ uncertain: true }, me(), true));
      $('#receipt-rows').lastElementChild.querySelector('[name="name"]').focus();
      break;
    case 'receipt-remove':
      element.closest('[data-receipt-row]').remove();
      updateReceiptSelection();
      break;
    case 'receipt-back':
      renderReceiptInput();
      break;
    case 'scan-start':
      closeSheet(false);
      startScanner();
      break;
    case 'scan-manual':
      stopScanner();
      openMedForm();
      break;
    case 'scan-retry':
      startScanner($('#scanner-camera').value, true);
      break;
    case 'scan-cancel':
      if (scannerForReceipt) $('#receipt-progress').textContent = 'Сканирование отменено. Выберите фото или вставьте ссылку.';
      stopScanner();
      break;
    case 'open-med':
      openMedDetail(data.id);
      break;
    case 'qty-inc':
      changeQty(data.id, 1);
      break;
    case 'qty-dec':
      changeQty(data.id, -1);
      break;
    case 'remove-reminder':
      removeReminder(data.id);
      break;
    case 'edit-med': {
      const user = me();
      const med = user ? user.meds.find((item) => item.id === data.id) : null;
      if (med) openMedForm(med);
      break;
    }
    case 'delete-med':
      openDeleteMedConfirm(data.id);
      break;
    case 'confirm-delete-med':
      deleteMed(data.id);
      break;
    case 'add-place':
      openAddPlace();
      break;
    case 'open-place':
      openPlaceSheet(data.id);
      break;
    case 'place-edit':
      openAddPlace(me()?.places.find((place) => place.id === data.id));
      break;
    case 'place-delete':
      deletePlace(data.id);
      break;
    case 'place-add-med':
      openMedForm(null, { placeId: data.id });
      break;
    case 'open-journal':
      openJournal();
      break;
    case 'open-family':
      openFamily();
      break;
    case 'reset-all':
      openResetConfirm();
      break;
    case 'confirm-reset':
      resetAll();
      break;
    case 'switch-user':
      switchUser();
      break;
    case 'edit-profile':
      startOnboarding(me(), true);
      break;
    case 'seed-demo':
      loadDemo();
      break;
    case 'open-reminder-sheet':
      openReminderSheet();
      break;
    case 'close-sheet':
      closeSheet();
      break;
    case 'take': {
      const user = me();
      const reminder = user ? user.reminders.find((item) => item.id === data.id) : null;
      if (user && reminder) toggleIntake(user, reminder);
      break;
    }
    case 'auth-mode':
      switchAuthMode(data.mode);
      break;
    case 'toggle-password': {
      const input = $('#auth-pass');
      if (!input) break;
      const isPassword = input.type === 'password';
      input.type = isPassword ? 'text' : 'password';
      element.innerHTML = ICON(isPassword ? 'eye-off' : 'eye');
      element.setAttribute('aria-label', isPassword ? 'Скрыть пароль' : 'Показать пароль');
      break;
    }
    case 'auth-guest':
      void enterGuest();
      break;
    case 'onb-role':
      if (onboarding) {
        onboarding.role = data.value;
        renderOnboarding();
      }
      break;
    case 'onb-goal':
      if (onboarding) {
        onboarding.goal = data.value;
        renderOnboarding();
      }
      break;
    case 'onb-next':
      if (onboarding) {
        if (onboarding.step === 0 && !onboarding.role) return;
        if (onboarding.step === 1 && !onboarding.goal) return;
        onboarding.step = Math.min(2, onboarding.step + 1);
        renderOnboarding();
      }
      break;
    case 'onb-back':
      if (onboarding) {
        onboarding.step = Math.max(0, onboarding.step - 1);
        renderOnboarding();
      }
      break;
    case 'onb-edit':
      if (onboarding) {
        onboarding.step = Number(data.step) || 0;
        renderOnboarding();
      }
      break;
    case 'onb-finish':
      finishOnboarding();
      break;
    case 'onb-close':
      closeOnboardingEdit();
      break;
    default:
      break;
  }
}

function toggleIntake(user, reminder) {
  if (!localWorkspace()) return;
  const med = user.meds.find((item) => item.id === reminder.medId);
  if (!med) return;
  const result = intakeChange(user, reminder, dateKey(), () =>
    window.confirm('Срок хранения этой записи истёк. Отметить приём всё равно? Это не медицинская рекомендация.'));
  if (result.error) {
    toast(result.error);
    return;
  }
  save();
  renderView();
  if (result.canceled) {
    toast(`Отметка снята · ${med.qty} ${med.unit} в запасе`);
    return;
  }
  const total = user.reminders.length;
  const taken = takenToday(user).length;
  toast(taken >= total ? 'Все приёмы на сегодня выполнены' : `Принято · осталось ${med.qty} ${med.unit}`);
}

function saveDetailReminder(form) {
  if (!localWorkspace()) return;
  const user = me();
  if (!user || !form) return;
  const medId = form.dataset.med;
  try {
    addReminder(user, medId, form.elements.time.value, form.elements.dose.value);
  } catch (issue) {
    toast(issue.message);
    return;
  }
  save();
  refreshDetail(medId);
  renderView();
  toast('Напоминание добавлено');
}

document.addEventListener('click', (event) => {
  if (event.target.matches('[data-receipt-file]') && photoCamera) stopReceiptCamera();
  const element = event.target.closest('[data-action]');
  if (!element || element.disabled) return;
  try {
    handleAction(element.dataset.action, element);
  } catch (error) {
    console.warn('TiMed: действие не завершено', error);
  }
});

document.addEventListener('submit', (event) => {
  const form = event.target;
  if (!(form instanceof HTMLFormElement)) return;
  try {
  if (form.id.startsWith('server-')) {
    event.preventDefault();
    web?.submit(form);
    return;
  }
  if (form.id === 'auth-form') {
    event.preventDefault();
    submitAuth();
  } else if (form.id === 'med-form') {
    event.preventDefault();
    saveMed();
  } else if (form.id === 'place-form') {
    event.preventDefault();
    savePlace();
  } else if (form.id === 'reminder-form') {
    event.preventDefault();
    saveReminder();
  } else if (form.id === 'detail-reminder-form') {
    event.preventDefault();
    saveDetailReminder(form);
  } else if (form.id === 'receipt-review') {
    event.preventDefault();
    confirmReceipt(form);
  } else if (form.id === 'receipt-link-form') {
    event.preventDefault();
    importFiscalReceipt(form.elements.url.value);
  }
  } catch (error) {
    event.preventDefault();
    console.warn('TiMed: форма не сохранена', error);
  }
});

document.addEventListener('input', (event) => {
  if (event.target.id === 'scanner-zoom-range') {
    void changeScannerZoom(event.target.valueAsNumber);
  } else if (event.target.id === 'kit-search') {
    kitQuery = event.target.value;
    const user = me();
    const list = $('#kit-list');
    if (user && list) list.innerHTML = renderKitList(user);
    const clear = $('.search-clear');
    if (clear) clear.hidden = !kitQuery;
  } else if (['auth-email', 'auth-pass', 'auth-name'].includes(event.target.id)) {
    const error = $('#auth-error');
    if (error) error.textContent = '';
  }
});

document.addEventListener('change', (event) => {
  if (migration.change(event.target)) return;
  if (web?.change(event.target)) return;
  if (event.target.id === 'onb-demo' && onboarding) {
    onboarding.demo = event.target.checked;
  } else if (event.target.id === 'scanner-camera' && event.target.value) {
    startScanner(event.target.value);
  } else if (event.target.id === 'scanner-file' && event.target.files?.[0]) {
    const file = event.target.files[0];
    event.target.value = '';
    scanFile(file);
  } else if (event.target.matches('[data-receipt-file]') && event.target.files?.[0]) {
    const file = event.target.files[0];
    event.target.value = '';
    loadReceiptPhoto(file);
  } else if (event.target.matches('#receipt-review [name="selected"]')) {
    if (event.target.checked) event.target.closest('[data-receipt-row]').querySelector('details').open = true;
    updateReceiptSelection();
  } else if (event.target.id === 'receipt-duplicate') {
    updateReceiptSelection();
  } else if (event.target.matches('#receipt-review [name="count"]')) {
    const count = event.target;
    const row = count.closest('[data-receipt-row]');
    const summary = $('[data-pack-count]', row);
    summary.hidden = !count.value || !count.validity.valid;
    summary.textContent = `Упаковок: ${count.value}`;
    const qty = $('[name="qty"]', row);
    if (row.dataset.packSize && qty.value === qty.dataset.fromPacks && $('[name="unit"]', row).value === row.dataset.packUnit) {
      const stock = Number(row.dataset.packSize) * Number(count.value);
      qty.value = !summary.hidden && Number.isSafeInteger(stock) ? String(stock) : '';
      qty.dataset.fromPacks = qty.value;
    }
  } else if (event.target.matches('#receipt-review [name="name"]')) {
    const row = event.target.closest('[data-receipt-row]');
    const name = event.target.value.trim();
    $('summary strong', row).textContent = name || 'Новая позиция';
    $('[name="selected"]', row).setAttribute('aria-label', `Добавить: ${name || 'новая позиция'}`);
    const target = $('[name="target"]', row);
    const previous = target.value;
    target.innerHTML = `<option value="new">Новая партия</option>${receiptRefillOptions(name, me())}`;
    if (Array.from(target.options).some((option) => option.value === previous)) target.value = previous;
  }
});

document.addEventListener('keydown', (event) => {
  const roleButton = event.target.closest('[data-action][role="button"]');
  if (roleButton && (event.key === 'Enter' || event.key === ' ')) {
    event.preventDefault();
    roleButton.click();
    return;
  }

  const scanner = $('#scanner');
  if (event.key === 'Escape') {
    if (scanner && !scanner.hidden) {
      handleAction('scan-cancel', $('[data-action="scan-cancel"]', scanner));
      return;
    }
    const sheet = $('#sheet-root .sheet.is-open');
    if (sheet) {
      closeSheet();
      return;
    }
  }

  if (event.key === 'Tab') {
    const panel = scanner && !scanner.hidden ? scanner : $('#sheet-root .sheet.is-open .sheet__panel');
    if (!panel) return;
    const focusable = $$('button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), summary, [href]', panel)
      .filter((node) => node.offsetParent !== null);
    if (!focusable.length) return;
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  }
});

/* ============================================================
   Boot
   ============================================================ */
function boot() {
  const user = me();
  if (user) {
    if (!user.onboarded || !roleById(user.role) || !goalById(user.goal)) {
      startOnboarding(user);
    } else {
      showApp();
    }
  } else {
    authMode = state.users.length ? 'login' : 'register';
    renderAuth();
  }
}

if (web) web.boot();
else if (!cutoverEnabled) boot();
else void legacyFence.enter().then((writable) => {
  if (writable && legacyFence.writable()) {
    reloadLocalState();
    boot();
  }
  else renderAuth();
});
