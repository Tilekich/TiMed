const TICKET_ENDPOINT = 'https://tax.salyk.kg/tax-web-control/client/api/v1/ticket';
export const FISCAL_API_PATH = '/api/fiscal-receipt';

const PARAMETERS = {
  date: /^\d{8}T\d{6}$/,
  type: /^3$/,
  operation_type: /^1$/,
  fn_number: /^\d{1,16}$/,
  fd_number: /^\d{1,16}$/,
  fm: /^\d{1,16}$/,
  tin: /^\d{14}$/,
  regNumber: /^\d{1,16}$/,
  sum: /^\d{1,16}$/,
};

export function fiscalTicketUrl(input) {
  const text = typeof input === 'string' ? input.trim() : '';
  if (!text.startsWith(`${TICKET_ENDPOINT}?`)) {
    throw new Error('Это не ссылка на электронный чек ГНС Кыргызстана.');
  }
  const query = text.slice(TICKET_ENDPOINT.length + 1).replace(/(\bsum=\d+)\?$/, '$1');
  const parts = query.split('&');
  const params = new URLSearchParams(query);
  if (text.length > 512 || !/^[a-zA-Z0-9_=&]+$/.test(query) || parts.length !== Object.keys(PARAMETERS).length ||
      !Object.entries(PARAMETERS).every(([key, pattern]) =>
        params.getAll(key).length === 1 && pattern.test(params.get(key) ?? '')) ||
      !['fd_number', 'sum'].every((key) => Number.isSafeInteger(Number(params.get(key))))) {
    throw new Error('Некорректные параметры чека ГНС. Поддерживаются QR-коды чеков продажи.');
  }
  const date = params.get('date');
  const iso = `${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6, 8)}T${date.slice(9, 11)}:${date.slice(11, 13)}:${date.slice(13)}.000Z`;
  const instant = new Date(iso);
  if (!Number.isFinite(instant.getTime()) || instant.toISOString() !== iso) {
    throw new Error('Некорректная дата в ссылке на чек ГНС.');
  }
  const canonical = new URLSearchParams(Object.keys(PARAMETERS).map((key) => [key, params.get(key)]));
  return `${TICKET_ENDPOINT}?${canonical}`;
}

export const FISCAL_ERRORS = {
  invalid: 'Некорректная ссылка на чек ГНС.',
  missing: 'Электронный чек не найден в ГНС.',
  no_items: 'ГНС не вернула список товаров.',
  unavailable: 'Не удалось получить электронный чек от ГНС.',
};

export async function fetchFiscalTicket(input, signal) {
  const url = fiscalTicketUrl(input);
  if (navigator.onLine === false) throw new Error('Нет подключения к интернету.');
  const request = new AbortController();
  const cancel = () => request.abort();
  signal.addEventListener('abort', cancel, { once: true });
  if (signal.aborted) cancel();
  const timer = setTimeout(cancel, 12000);
  let response;
  let body;
  try {
    response = await fetch(FISCAL_API_PATH, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url }), cache: 'no-store',
      signal: request.signal,
    });
    body = await response.json();
  } catch {
    throw new Error(navigator.onLine === false ? 'Нет подключения к интернету.' : FISCAL_ERRORS.unavailable);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', cancel);
  }
  if (!response.ok || !Array.isArray(body?.items) || !body.items.length) {
    throw new Error(Object.hasOwn(FISCAL_ERRORS, body?.error) ? FISCAL_ERRORS[body.error] : FISCAL_ERRORS.unavailable);
  }
  return body;
}
