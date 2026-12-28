import { createSessionGuard, stockAmount, ApiError } from './inventory-data.js';
import { expiryLabel } from './expiry-label.js';
import { escapeHtml as E } from './utils.js';
import { createScheduleUI, loadSchedule, mergeSchedule, scheduleMessages } from './web-schedule-ui.js';

const MODE_KEY = 'timed.web.mode.v1';
const conflictMessages = {
  ...scheduleMessages,
  stale_version: 'Данные уже изменились. Список обновлён — проверьте запись перед новой командой.',
  insufficient_stock: 'Недостаточно запаса для списания.',
  command_not_applied: 'Команда не была выполнена и больше не будет применена. При необходимости введите её заново.',
  place_in_use: 'Сначала перенесите все партии из этого места.',
  catalog_not_available: 'Упаковка больше недоступна на выбранном рынке. Выберите другую или введите данные вручную.',
  unknown_unit: 'Выберите доступную единицу.',
  command_id_conflict: 'Эта команда не совпадает с зарегистрированной. Проверьте текущие данные.',
  entity_conflict: 'Запись уже существует. Проверьте текущие данные.',
  stock_limit: 'Количество превышает предел хранения.',
  not_found: 'Запись не найдена или больше недоступна.',
  invalid_command: 'Сервер не принял заполненные поля. Проверьте данные и попробуйте снова.',
  no_pending: 'Эта команда уже обработана в другой вкладке. Данные обновлены.'
};

// The form is still right in front of the user and one answer away from being accepted.
const CORRECTABLE = ['manual_debits_changed', 'debit_not_countable', 'partial_count_unconfirmed', 'dose_marked_today', 'time_in_use',
  'expired_batch'];

export function createWebInventory({ api, store, ui, cutoverEnabled, fence }) {
  const guard = createSessionGuard();
  const channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel('timed.web.session.v1') : null;
  const $ = (selector) => document.querySelector(selector);
  let mode = 'entry';
  let session;
  let authNote = '';
  let commandNotice = '';
  let writing = false;
  let catalogChoice;
  let catalogSearch;
  let productPage;
  let journal;
  let suspended = false;
  let formHidden = false;
  const reads = new WeakMap();
  // The batch on the open sheet, as it was shown. A background update must not turn an answer about it into one
  // about newer data: with the version from the screen the server notices the change and refuses.
  let shown;
  const schedule = createScheduleUI({ api, ui, session: () => session, submitCommand, readInto,
    reload: () => reloadBehind(session) });
  // A page left open past midnight must not keep offering yesterday's doses. Open forms stay untouched.
  const freshen = (options) => { if (mode === 'server' && session && !writing) void schedule.rollover(options); };
  setInterval(freshen, 60000).unref?.();
  globalThis.addEventListener?.('online', () => freshen({ now: true }));

  function modeHint(value) {
    try {
      if (value !== undefined) store.setItem(MODE_KEY, value);
      return store.getItem(MODE_KEY);
    } catch {
      return null;
    }
  }

  function clear(next) {
    guard.clear();
    mode = next;
    session = undefined;
    journal = catalogChoice = catalogSearch = productPage = shown = undefined;
    commandNotice = '';
    schedule.clear();
    ui.clear();
    ui.hidePrivate(false);
  }

  function renderEntry(message = authNote) {
    ui.inert(true);
    const auth = $('#auth');
    auth.hidden = false;
    const busy = mode === 'checking';
    const blocked = mode === 'blocked';
    auth.innerHTML = `
      <div class="auth__inner">
        <div class="auth__brand"><span class="auth__logo">${ui.icon('leaf')}</span><h1>Ti<em>Med</em></h1>
          <p>Аптечка под контролем:<br>количество, места и сроки</p></div>
        <div class="auth__card">
          ${message ? `<p class="form-hint" role="status">${E(message)}</p>` : ''}
          ${busy ? '<p role="status">Проверяем серверную сессию…</p>' : blocked ? `
            <button class="btn btn--primary" type="button" data-action="server-refresh">Повторить проверку</button>
            <button class="btn btn--ghost" type="button" data-action="server-signout">Выйти из серверного аккаунта</button>
            ${modeHint() === 'server' ? '' : '<button class="btn btn--ghost" type="button" data-action="auth-guest">Открыть отдельный гостевой режим</button>'}
          ` : `
            <a class="btn btn--primary" href="/v1/auth/login" data-action="server-auth-start">Войти в TiMed ${ui.icon('arrow-right')}</a>
            <a class="btn btn--ghost" href="/v1/auth/register" data-action="server-auth-start">Создать аккаунт</a>
            <div class="auth__divider">или</div>
            <button class="btn btn--ghost" type="button" data-action="auth-guest">${ui.icon('leaf')} Продолжить как гость</button>
          `}
          ${busy ? '' : ui.migrationEntry}
        </div>
        <p class="auth__note">${ui.icon('lock')}<span>Для аккаунта используется защищённый вход. Гостевая аптечка, расписание и чеки работают отдельно на устройстве.</span></p>
      </div>`;
  }

  function destinationFor(profile, cabinet) {
    return {
      account: profile.display_name, accountId: profile.id, householdId: profile.personal_household_id,
      cabinet: cabinet.name, cabinetId: cabinet.id
    };
  }

  async function cutoverState(profile, cabinet, signal) {
    if (!cutoverEnabled || !cabinet) return { state: 'regular' };
    const result = await api.legacyCutover(profile, cabinet.id, 'status', undefined, signal,
      fence.browser(destinationFor(profile, cabinet)));
    if (result.state === 'active' && result.origin !== location.origin) return { ...result, state: 'read_only' };
    return result;
  }

  async function refresh({ notify = false, cabinet } = {}) {
    const previous = session?.cabinet?.id;
    clear('checking');
    renderEntry('');
    const signal = guard.start();
    try {
      const profile = await api.profile(signal);
      if (!guard.owns(signal)) return;
      modeHint('server');
      const cabinets = await api.cabinets(profile, signal);
      const selected = cabinets.find((entry) => entry.id === (cabinet || previous)) || cabinets[0];
      const inventory = selected ? await api.inventory(profile, selected.id, signal) : { places: [], meds: [], units: [], items: [] };
      const pending = await api.pending(profile);
      const cutover = await cutoverState(profile, selected, signal);
      const planned = await loadSchedule(api, profile, signal);
      if (!guard.owns(signal)) return;
      await api.verifyProfile(profile, signal);
      if (!guard.owns(signal)) return;
      session = { profile, cabinets, cabinet: selected, signal, pending, cutover, schedule: planned, user: {
        ...inventory, id: profile.id, name: profile.display_name, guest: false, reminders: [], intakes: [], purchases: []
      } };
      mode = 'server';
      if (notify) channel?.postMessage('session-changed');
      ui.show();
    } catch (error) {
      if (guard.owns(signal)) {
        if (notify && error.status === 401) channel?.postMessage('session-changed');
        showFailure(error);
      }
    }
  }

  function showFailure(error, message = '') {
    const expired = error?.status === 401;
    clear(expired ? 'entry' : 'blocked');
    authNote = message || (expired
      ? (modeHint() === 'server' ? 'Сеанс завершён. Войдите снова, чтобы открыть серверную аптечку.' : '')
      : 'Не удалось получить серверную аптечку. Локальные данные не используются.');
    renderEntry();
  }

  function clearIfUnauthorized(error, origin) {
    if (error.status !== 401 || session !== origin) return false;
    showFailure(error);
    return true;
  }

  async function verifyWorkspace(origin) {
    if (session !== origin) return;
    mode = 'checking';
    ui.hidePrivate(true);
    renderEntry('');
    try {
      await api.verifyProfile(origin.profile, origin.signal);
    } catch (error) {
      if (session === origin) showFailure(error);
      return;
    }
    if (session === origin) {
      mode = 'server';
      ui.show();
      ui.hidePrivate(false);
    }
  }

  function openLocal() {
    clear('guest');
    modeHint('guest');
  }

  function exitLocal() {
    clear('entry');
    modeHint('entry');
    authNote = '';
    renderEntry();
  }

  function signOut() {
    clear('checking');
    modeHint('entry');
    channel?.postMessage('invalidate');
    renderEntry();
    // A top-level POST follows the existing RP-initiated Keycloak logout redirect.
    const form = document.createElement('form');
    form.method = 'post';
    form.action = '/v1/auth/logout';
    form.hidden = true;
    document.body.append(form);
    form.submit();
  }

  async function reload(origin) {
    const [inventory, pending, planned] = await Promise.all([
      origin.cabinet ? api.inventory(origin.profile, origin.cabinet.id, origin.signal) : null,
      api.pending(origin.profile), loadSchedule(api, origin.profile, origin.signal)
    ]);
    if (!guard.owns(origin.signal) || session !== origin) return false;
    await api.verifyProfile(origin.profile, origin.signal);
    if (!guard.owns(origin.signal) || session !== origin) return false;
    if (inventory) Object.assign(origin.user, inventory);
    origin.pending = pending;
    origin.schedule = mergeSchedule(origin.schedule, planned);
    ui.render();
    return true;
  }

  /** Updates the data behind an open sheet. A failure leaves everything on screen, marked as old. */
  async function reloadBehind(origin) {
    if (!origin) return false;
    try {
      return await reload(origin);
    } catch (error) {
      if (!clearIfUnauthorized(error, origin) && session === origin) {
        origin.schedule = mergeSchedule(origin.schedule, { state: 'error' });
        ui.render();
      }
      return false;
    }
  }

  async function submitCommand(fields, errorNode = null, resolveOnly = false, refused = null) {
    if (!session || (fields && !session.cabinet) || writing) return;
    const origin = session;
    const browser = origin.cutover.state === 'active' ? fence.browser(destinationFor(origin.profile, origin.cabinet)) : undefined;
    if (origin.cutover.state !== 'regular' && !browser && !resolveOnly) {
      const message = 'Аптечка доступна только для чтения. Завершите безопасное переключение.';
      if (errorNode) errorNode.textContent = message;
      else ui.toast(message);
      return;
    }
    writing = true;
    let reconciled = false;
    try {
      if (fields) await api.execute(origin.profile, origin.cabinet.id, fields, origin.signal, browser);
      else await api.retry(origin.profile, origin.signal, browser, resolveOnly);
      reconciled = true;
      if (!guard.owns(origin.signal)) return;
      commandNotice = '';
      ui.closeSheet();
      await reload(origin);
      if (guard.owns(origin.signal)) ui.toast(resolveOnly ? 'Сервер подтвердил выполнение команды.' : 'Изменения сохранены');
    } catch (error) {
      if (!guard.owns(origin.signal)) return;
      if (error.reason === 'legacy_cutover_required') {
        await refresh();
        return;
      }
      if (clearIfUnauthorized(error, origin)) return;
      if (reconciled) {
        showFailure(error, reconciled ? 'Команда выполнена. Не удалось обновить список — повторите проверку.' : '');
        return;
      }
      let refusal = false;
      try {
        const pending = await api.pending(origin.profile);
        if (!guard.owns(origin.signal)) return;
        refusal = error.status === 409 && !pending;
        const message = conflictMessages[error.reason] || (pending
          ? 'Результат команды не подтверждён. Проверьте связь и повторите ту же команду.'
          : error instanceof ApiError ? 'Сервер недоступен или отклонил операцию.' : 'Не удалось подготовить безопасный повтор команды.');
        if (refusal && errorNode?.isConnected && CORRECTABLE.includes(error.reason)) {
          errorNode.textContent = message;
          await reloadBehind(origin);
          if (guard.owns(origin.signal)) await refused?.(error.reason);
        } else if (error.status === 409 || pending || error.reason === 'no_pending') {
          commandNotice = message;
          ui.closeSheet();
          await reload(origin);
        } else if (errorNode?.isConnected) errorNode.textContent = message;
        else ui.toast(message);
      } catch (failure) {
        if (guard.owns(origin.signal)) showFailure(failure, refusal
          ? 'Сервер отклонил команду, изменения не сохранены. Не удалось обновить список — повторите проверку.'
          : 'Не удалось проверить результат команды. Повторите проверку.');
      }
    } finally {
      writing = false;
    }
  }

  function banner() {
    if (!session) return '';
    const pending = session.pending;
    const cabinetPicker = session.cabinets.length > 1 ? `
      <label class="field"><span class="field__label">Серверная аптечка</span>
        <select id="server-cabinet"${pending ? ' disabled' : ''}>${session.cabinets.map((cabinet) =>
          `<option value="${E(cabinet.id)}"${cabinet.id === session.cabinet.id ? ' selected' : ''}>${E(cabinet.name)}</option>`).join('')}</select>
      </label>` : '';
    const readOnly = !['regular', 'active'].includes(session.cutover.state);
    return `${cabinetPicker}${readOnly ? `<div class="sheet__note" role="status">
      Только чтение. Для включения записи откройте «Резервная копия и сверка» в профиле.
    </div>` : ''}${commandNotice || pending ? `<div class="sheet__note" role="status">
      ${E(commandNotice || 'Есть неподтверждённая команда. Проверьте её результат перед другими изменениями.')}
      ${pending && !readOnly ? '<button class="btn btn--ghost btn--sm" type="button" data-action="server-retry">Повторить ту же команду</button>' : ''}
      ${pending && (cutoverEnabled || readOnly || /^(plan|slot|intake)\./.test(pending.kind)) ? `<button class="btn btn--ghost btn--sm" type="button" data-action="server-resolve">
        Проверить результат без повтора</button>` : ''}
    </div>` : ''}`;
  }

  function openBatchForm(batch = null, options = {}) {
    const user = session?.user;
    if (!user) return;
    if (!session.cabinet) {
      ui.toast('Для этого аккаунта недоступна личная аптечка');
      return;
    }
    if (!user.places.length) {
      ui.openPlace();
      ui.toast('Сначала добавьте место хранения');
      return;
    }
    const parent = options.parent;
    shown = batch;
    catalogChoice = options.catalog || null;
    const placeId = batch?.placeId || options.placeId || parent?.placeId || user.places[0].id;
    const name = batch?.name || parent?.name || options.name || '';
    const day = batch?.expiryPrecision === 'day';
    ui.openSheet(`
      ${ui.sheetHead(batch ? 'Изменить партию' : parent ? 'Новая партия' : 'Новое лекарство')}
      <form id="server-batch-form" data-batch="${E(batch?.id || '')}" data-item="${E(parent?.itemId || '')}">
        ${catalogChoice ? `<p class="form-hint">Упаковка каталога: ${E(options.name)} (${E(catalogChoice.market)}).</p>` : ''}
        <label class="field"><span class="field__label">Название</span>
          <input name="name" value="${E(name)}" maxlength="200" required${batch || parent ? ' readonly' : ''}></label>
        ${batch ? '<p class="form-hint">На сервере можно изменить срок и место. Переименование и удаление пока недоступны.</p>' : ''}
        ${batch ? '' : `
          <label class="field"><span class="field__label">Штрих-код (необязательно)</span>
            <input name="barcode" value="${E(options.barcode || '')}" maxlength="200" autocomplete="off"></label>
          <div class="field-row">
            <label class="field"><span class="field__label">Начальный остаток</span><input name="quantity" value="0" inputmode="decimal" required></label>
            <label class="field"><span class="field__label">Единица</span>${parent ? `<input value="${E(parent.unit)}" readonly>` : `
              <select name="unit">${user.units.map((unit) => `<option value="${E(unit.code)}"${unit.code === 'pack' ? ' selected' : ''}>${E(unit.code === 'pack' ? 'уп.' : unit.display_name)}</option>`).join('')}</select>`}
            </label>
          </div>`}
        <label class="field"><span class="field__label">Точность срока</span>
          <select id="server-expiry-precision" name="precision">
            <option value="unknown"${batch?.exp ? '' : ' selected'}>Неизвестен</option>
            <option value="month"${batch?.exp && !day ? ' selected' : ''}>Месяц</option>
            <option value="day"${day ? ' selected' : ''}>Точная дата</option>
          </select></label>
        <label class="field" id="server-expiry-field"${batch?.exp ? '' : ' hidden'}><span class="field__label">Срок годности</span>
          <input name="expiry" type="${day ? 'date' : 'month'}" value="${E(day ? batch.exp : batch?.exp.slice(0, 7) || '')}"${batch?.exp ? ' required' : ''}></label>
        <label class="field"><span class="field__label">Место хранения</span><select name="place">
          ${user.places.map((place) => `<option value="${E(place.id)}"${place.id === placeId ? ' selected' : ''}>${E(place.name)}</option>`).join('')}
        </select></label>
        <div class="form-error" role="alert"></div>
        <button class="btn btn--primary" type="submit">${batch ? 'Сохранить изменения' : 'Добавить в аптечку'}</button>
      </form>`);
  }

  function setExpiryPrecision(select) {
    const input = select.form.elements.expiry;
    const precision = select.value;
    input.type = precision === 'day' ? 'date' : 'month';
    input.required = precision !== 'unknown';
    $('#server-expiry-field').hidden = !input.required;
  }

  const GONE = 'Этой партии больше нет в аптечке. Изменения не отправлены.';
  const seenBatch = (id) => shown?.id === id ? shown : session?.user.meds.find((med) => med.id === id);

  function saveBatch(form) {
    const values = form.elements;
    const error = form.querySelector('.form-error');
    const batch = form.dataset.batch ? seenBatch(form.dataset.batch) : null;
    if (form.dataset.batch && !batch) {
      error.textContent = GONE;
      return;
    }
    const precision = values.precision.value;
    const expiry = precision === 'unknown' ? null : { precision, value: values.expiry.value };
    const place = values.place.value;
    try {
      if (batch) {
        const oldExpiry = batch.exp ? `${batch.expiryPrecision}:${batch.expiryPrecision === 'month' ? batch.exp.slice(0, 7) : batch.exp}` : '';
        const newExpiry = expiry ? `${expiry.precision}:${expiry.value}` : '';
        if (batch.placeId === place && oldExpiry === newExpiry) {
          ui.closeSheet();
          return;
        }
        void submitCommand({ kind: 'batch.update', entity_id: batch.id, base_version: batch.version,
          ...(batch.placeId !== place ? { place_id: place } : {}),
          ...(oldExpiry !== newExpiry ? { expiry } : {}) }, error);
        return;
      }
      const data = { place_id: place, expiry, opening_quantity: stockAmount(values.quantity.value),
        local_barcode: values.barcode.value.trim() || null, catalog: catalogChoice };
      const entity_id = api.newId();
      void submitCommand(form.dataset.item ? { kind: 'batch.add', entity_id, item_id: form.dataset.item, batch: data } : {
        kind: 'item.create', entity_id, display_name: values.name.value.trim(), unit: values.unit.value,
        batch_id: api.newId(), batch: data
      }, error);
    } catch (issue) {
      error.textContent = issue.message;
    }
  }

  function openBatch(batch) {
    shown = batch;
    const place = session.user.places.find((item) => item.id === batch.placeId);
    const total = session.user.items.find((item) => item.id === batch.itemId);
    ui.openSheet(`
      ${ui.sheetHead(batch.name, `Партия · ${E(place?.name || 'Без места')} · ${E(expiryLabel(batch))}`)}
      <div class="stepper"><div class="stepper__value"><b>${E(batch.qty)}</b><span>${E(batch.unit)} в партии</span></div>
        <div class="stepper__controls">
          <button class="step-btn" type="button" data-action="qty-dec" data-id="${E(batch.id)}" aria-label="Списать одну единицу">${ui.icon('minus')}</button>
          <button class="step-btn" type="button" data-action="qty-inc" data-id="${E(batch.id)}" aria-label="Начислить одну единицу">${ui.icon('plus')}</button>
        </div>
      </div>
      ${total ? `<p class="form-hint">По всем партиям этой позиции: ${E(total.balance)} ${E(batch.unit)}</p>` : ''}
      ${schedule.takenNote(batch.itemId) ? `<p class="sheet__note" role="status">${E(schedule.takenNote(batch.itemId))}</p>` : ''}
      <form id="server-stock-form" data-batch="${E(batch.id)}">
        <div class="field-row"><label class="field"><span class="field__label">Операция</span>
          <select name="operation"><option value="stock.credit">Начислить</option><option value="stock.debit">Списать</option></select></label>
          <label class="field"><span class="field__label">Количество</span><input name="quantity" inputmode="decimal" required></label></div>
        <div class="form-error" role="alert"></div>
        <button type="submit" class="btn btn--primary">Провести операцию</button>
      </form>
      <div class="detail-actions">
        <button class="btn btn--ghost" type="button" data-action="edit-med" data-id="${E(batch.id)}">Срок и место</button>
        <button class="btn btn--ghost" type="button" data-action="server-add-batch" data-id="${E(batch.id)}">Добавить партию</button>
        <button class="btn btn--ghost" type="button" data-action="server-history" data-id="${E(batch.id)}">История движений</button>
        ${schedule.writable() ? `<button class="btn btn--ghost" type="button" data-action="schedule-new" data-item="${E(batch.itemId)}">Запланировать приём</button>` : ''}
      </div>`);
  }

  function stock(id, kind, value, error) {
    const batch = seenBatch(id);
    if (!batch || !['stock.credit', 'stock.debit'].includes(kind)) return;
    try {
      void submitCommand({ kind, entity_id: id, base_version: batch.version, quantity: stockAmount(value, true) }, error);
    } catch (issue) {
      if (error) error.textContent = issue.message;
      else ui.toast(issue.message);
    }
  }

  async function readInto(node, read, render, fail = 'Не удалось загрузить данные с сервера.') {
    const origin = session;
    if (!origin || !node?.isConnected) return;
    const attempt = {};
    reads.set(node, attempt);
    node.textContent = 'Загрузка…';
    try {
      const result = await read(origin);
      if (guard.owns(origin.signal) && node.isConnected && reads.get(node) === attempt) render(result);
    } catch (error) {
      if (!guard.owns(origin.signal) || !node.isConnected || reads.get(node) !== attempt) return;
      if (!clearIfUnauthorized(error, origin)) node.textContent = fail;
    }
  }

  function history(id, cursor = null) {
    const batch = session?.user.meds.find((item) => item.id === id);
    if (!batch) return;
    ui.openSheet(`${ui.sheetHead('История движений', E(batch.name))}
      <div id="server-history-results" aria-live="polite"></div>`);
    const result = $('#server-history-results');
    void readInto(result, async ({ profile, cabinet, signal }) => {
      const page = await api.movements(profile, cabinet.id, id, cursor, signal);
      await api.verifyProfile(profile, signal);
      return page;
    }, (page) => {
      journal = page.next_before_at && page.next_before_id ?
        { id, cursor: { before_at: page.next_before_at, before_id: page.next_before_id } } : null;
      const labels = { opening: 'Начальный остаток', purchase: 'Начисление', adjust: 'Корректировка', take: 'Приём', reversal: 'Сторно' };
      result.innerHTML = page.items.length ? `<div class="journal">${page.items.map((row) => `
        <div class="journal__item"><span class="journal__icon">${ui.icon('book')}</span>
          <div class="journal__body"><b>${E(labels[row.kind] || row.kind)}</b>
            <small>${E(new Date(row.occurred_at).toLocaleString('ru'))}</small></div>
          <span class="journal__qty">${String(row.delta).startsWith('-') ? '' : '+'}${E(row.delta)} ${E(batch.unit)}</span>
        </div>`).join('')}</div>` : '<p class="form-hint">Движений пока нет.</p>';
      if (journal) result.insertAdjacentHTML('beforeend', '<button class="btn btn--ghost" type="button" data-action="server-history-next">Более ранние</button>');
    });
  }

  function openCatalog() {
    catalogSearch = null;
    ui.openSheet(`${ui.sheetHead('Серверный каталог', 'Поиск разрешённых упаковок')}
      <form id="server-catalog-form">
        <label class="field"><span class="field__label">Запрос</span>
          <input name="q" type="search" minlength="2" maxlength="100" autocomplete="off" required></label>
        <div class="field-row">
          <label class="field"><span class="field__label">Рынок</span><select name="market"><option value="KG">Кыргызстан</option><option value="RU">Россия</option></select></label>
          <label class="field"><span class="field__label">Поиск по</span><select name="by"><option value="name">Названию</option><option value="substance">Веществу</option></select></label>
        </div>
        <button type="submit" class="btn btn--primary">Найти в каталоге</button>
      </form>
      <div id="server-catalog-results" aria-live="polite"></div>`);
  }

  function searchCatalog(params) {
    const result = $('#server-catalog-results');
    void readInto(result, ({ signal }) => api.search(params, signal), (page) => {
      const { after, ...search } = params;
      catalogSearch = page.next_after ? { ...search, after: page.next_after } : null;
      result.innerHTML = page.items.map((item) => `
        <button type="button" class="choice-card" data-action="server-product" data-id="${E(item.id)}" data-market="${E(search.market)}">
          <span class="choice-card__body"><b>${E(item.name)}</b><small>Выбрать упаковку</small></span>${ui.icon('chevron-right')}
        </button>`).join('') || '<p class="form-hint">Подходящих позиций не найдено.</p>';
      if (catalogSearch) result.insertAdjacentHTML('beforeend', '<button class="btn btn--ghost" type="button" data-action="server-catalog-next">Следующие результаты</button>');
    }, 'Каталог недоступен. Лекарство можно ввести вручную.');
  }

  function openProduct(id, market, after = null) {
    ui.openSheet(`${ui.sheetHead('Упаковки каталога')}
      <button class="btn btn--ghost" type="button" data-action="server-catalog">Вернуться к поиску</button>
      <div id="server-package-results" aria-live="polite"></div>`);
    const result = $('#server-package-results');
    void readInto(result, ({ signal }) => api.product(id, { market, ...(after ? { after } : {}) }, signal), (product) => {
      productPage = product.next_after ? { id, market, after: product.next_after } : null;
      const cards = product.packages.map((pack) => `
        <button class="choice-card" type="button" data-action="server-package" data-id="${E(pack.id)}" data-market="${E(market)}">
          <span class="choice-card__body"><b>${E(pack.presentation || 'Упаковка')}</b>
            <small>${pack.manual_only ? 'Нужно явное подтверждение упаковки' : 'Проверить и выбрать'}</small></span>${ui.icon('chevron-right')}
        </button>`).join('');
      result.innerHTML = `<h3>${E(product.name)}</h3>${cards || '<p class="form-hint">Упаковок нет.</p>'}`;
      if (productPage) result.insertAdjacentHTML('beforeend', '<button class="btn btn--ghost" type="button" data-action="server-package-next">Следующие упаковки</button>');
    }, 'Позиция недоступна. Вернитесь к поиску или введите лекарство вручную.');
  }

  function openPackage(id, market, barcode = '') {
    ui.openSheet(`${ui.sheetHead('Подтвердить упаковку')}
      <div id="server-package-card" aria-live="polite"></div>
      <button class="btn btn--ghost" type="button" data-action="server-catalog">Поиск в каталоге</button>`);
    const result = $('#server-package-card');
    void readInto(result, ({ signal }) => api.package(id, market, signal), (pack) => {
      result.innerHTML = `<h3>${E(pack.name)}</h3><p>${E(pack.presentation || '')}</p>
        <p>${E(pack.manufacturers.join(', '))}</p>
        <p class="form-hint">Сверьте упаковку с этикеткой. Количество и срок укажите отдельно.</p>
        <button class="btn btn--primary" type="button" data-action="server-confirm-package"
          data-id="${E(pack.id)}" data-market="${E(market)}" data-name="${E(pack.name)}" data-barcode="${E(barcode)}">Выбрать упаковку</button>`;
    }, 'Упаковка больше недоступна. Вернитесь к поиску или введите лекарство вручную.');
  }

  function scan(code, symbology) {
    const market = 'KG';
    ui.openSheet(`${ui.sheetHead('Штрих-код считан', E(code))}
      <div id="server-scan-results" aria-live="polite"></div>
      <button class="btn btn--primary" type="button" data-action="server-scanned-manual" data-barcode="${E(code)}">Ввести данные вручную</button>`);
    const result = $('#server-scan-results');
    void readInto(result, ({ signal }) => api.lookup({ market, code, symbology }, signal), (match) => {
      if (match.status === 'found') openPackage(match.package_id, market, code);
      else result.textContent = 'Однозначного совпадения в каталоге Кыргызстана нет.';
    }, 'Не удалось проверить код в каталоге.');
  }

  function action(action, data, element) {
    if (schedule.action(action, data, element)) return true;
    switch (action) {
      case 'server-auth-start': channel?.postMessage('invalidate'); break;
      case 'server-signout': signOut(); break;
      case 'server-refresh': void refresh(); break;
      case 'server-retry': void submitCommand(null); break;
      case 'server-resolve': void submitCommand(null, null, true); break;
      case 'server-catalog': openCatalog(); break;
      case 'server-catalog-next': if (catalogSearch) searchCatalog(catalogSearch); break;
      case 'server-product': openProduct(data.id, data.market); break;
      case 'server-package-next': if (productPage) openProduct(productPage.id, productPage.market, productPage.after); break;
      case 'server-package': openPackage(data.id, data.market); break;
      case 'server-confirm-package': openBatchForm(null, { name: data.name, barcode: data.barcode,
        catalog: { package_id: data.id, market: data.market } }); break;
      case 'server-scanned-manual': openBatchForm(null, { barcode: data.barcode }); break;
      case 'server-add-batch': {
        const parent = session?.user.meds.find((med) => med.id === data.id);
        if (parent) openBatchForm(null, { parent });
        break;
      }
      case 'server-history': history(data.id); break;
      case 'server-history-next': if (journal) history(journal.id, journal.cursor); break;
      default: return false;
    }
    return true;
  }

  function submit(form) {
    switch (form.id) {
      case 'server-batch-form': saveBatch(form); break;
      case 'server-stock-form':
        stock(form.dataset.batch, form.elements.operation.value, form.elements.quantity.value, form.querySelector('.form-error'));
        break;
      case 'server-catalog-form':
        searchCatalog({ q: form.elements.q.value.trim(), market: form.elements.market.value, by: form.elements.by.value });
        break;
      default: return schedule.submit(form);
    }
    return true;
  }

  if (channel) channel.onmessage = ({ data }) => {
    if (mode === 'guest' || mode === 'entry') return;
    if (data === 'invalidate') {
      clear('blocked');
      renderEntry('Серверная сессия меняется в другой вкладке.');
    } else if (data === 'session-changed') void refresh();
  };

  async function withMigrationTarget(destination, signal, action) {
    const origin = session;
    if (!origin?.cabinet || origin.profile.id !== destination.accountId ||
        origin.profile.personal_household_id !== destination.householdId || origin.cabinet.id !== destination.cabinetId) {
      throw new ApiError(401, 'account_changed');
    }
    try {
      await api.verifyProfile(origin.profile, signal);
      if (session !== origin || signal.aborted) throw new ApiError(401, 'account_changed');
      const result = await action(origin.profile, origin.cabinet.id);
      await api.verifyProfile(origin.profile, signal);
      if (session !== origin || signal.aborted) throw new ApiError(401, 'account_changed');
      return result;
    } catch (error) {
      if (!signal.aborted) clearIfUnauthorized(error, origin);
      throw error;
    }
  }

  async function requireNoPending(profile) {
    if (writing || await api.pending(profile)) throw new ApiError(409, 'pending_inventory_command');
  }

  return {
    get mode() { return mode; },
    get user() { return session?.user || null; },
    get readOnly() { return Boolean(session && !['regular', 'active'].includes(session.cutover.state)); },
    migrationTarget() {
      if (!session?.cabinet) return null;
      return { ...destinationFor(session.profile, session.cabinet), cutover: session.cutover,
        schedule: schedule.state };
    },
    readMigrationTarget: (destination, signal) =>
      withMigrationTarget(destination, signal, (profile, cabinet) => api.inventory(profile, cabinet, signal)),
    legacyImport: (destination, signal, operation, body) =>
      withMigrationTarget(destination, signal, async (profile, cabinet) => {
        const origin = session;
        if (cutoverEnabled && operation === 'commit') await requireNoPending(profile);
        const result = await api.legacyImport(profile, cabinet, operation, body, signal);
        if (cutoverEnabled && ['commit', 'status'].includes(operation)) {
          const updated = await cutoverState(profile, origin.cabinet, signal);
          if (session === origin) origin.cutover = updated;
        }
        return result;
      }),
    legacyCutover: (destination, signal, operation, body) =>
      withMigrationTarget(destination, signal, (profile, cabinet) =>
        api.legacyCutover(profile, cabinet, operation, body, signal, fence.browser(destination))),
    prepareCutover: (destination, signal) =>
      withMigrationTarget(destination, signal, async (profile, cabinet) => {
        const origin = session;
        await requireNoPending(profile);
        return async (body) => {
          if (session !== origin || signal.aborted) throw new ApiError(401, 'account_changed');
          try {
            // Once sent, activation and its account check belong to the workspace, not the sheet.
            return await api.legacyCutover(profile, cabinet, 'activate', body, origin.signal, fence.browser(destination));
          } catch (error) {
            clearIfUnauthorized(error, origin);
            throw error;
          } finally {
            // A failed session check clears the view without replacing the POST outcome.
            await verifyWorkspace(origin);
          }
        };
      }),
    legacySchedule: (destination, signal, operation, body) =>
      withMigrationTarget(destination, signal, (profile, cabinet) =>
        api.legacySchedule(profile, cabinet, operation, body, signal, fence.browser(destination))),
    async refreshSchedule() { if (session) await reload(session); },
    refreshCutover: () => refresh(),
    boot() { if (modeHint() === 'guest') { mode = 'guest'; ui.resumeGuest(); } else void refresh({ notify: true }); },
    pagehide() { if (mode !== 'guest') { clear('checking'); renderEntry(''); } },
    pageshow() { if (mode !== 'guest') void refresh(); },
    visibility(hidden) {
      if (hidden && (mode === 'server' || mode === 'checking')) {
        suspended = true;
        formHidden = Boolean($('#sheet-root form'));
        clear('checking');
        renderEntry('');
      } else if (!hidden && suspended) {
        suspended = false;
        const explain = formHidden;
        void refresh().then(() => {
          if (explain && mode === 'server') ui.toast('Форма закрыта, пока вкладка была скрыта. Несохранённое введите заново.');
        });
      }
    },
    change(element) {
      if (element.id === 'server-expiry-precision') setExpiryPrecision(element);
      else if (element.id === 'server-cabinet' && !writing) void refresh({ cabinet: element.value });
      else return schedule.change(element);
      return true;
    },
    get scheduleVisible() { return schedule.visible; },
    get movedToServer() { return ['active', 'read_only'].includes(session?.cutover.state); },
    renderSchedule: () => schedule.renderToday(),
    freshen,
    renderEntry, openLocal, exitLocal, signOut, banner, openBatch, openBatchForm, stock, scan, action, submit,
    savePlace(name, place, error) {
      if (!session?.cabinet) return ui.toast('Для этого аккаунта недоступна личная аптечка');
      void submitCommand(place ? { kind: 'place.rename', entity_id: place.id, base_version: place.version, name }
        : { kind: 'place.create', entity_id: api.newId(), name }, error);
    },
    deletePlace(place) { void submitCommand({ kind: 'place.delete', entity_id: place.id, base_version: place.version }); }
  };
}
