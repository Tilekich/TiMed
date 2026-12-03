import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import test from 'node:test';
import handler from '../api/fiscal-receipt.js';
import { FISCAL_API_PATH, fiscalTicketUrl } from '../js/fiscal-ticket.js';
import { applyReceiptRows, fiscalPurchase, fiscalReceiptRows, hasFiscalReceipt } from '../js/receipt.js';
import { readState, writeState, STORAGE_KEY, BACKUP_KEY } from '../js/storage.js';
import fixture from './fixtures/fiscal-ticket.json' with { type: 'json' };

const ticketUrl = 'https://tax.salyk.kg/tax-web-control/client/api/v1/ticket?' +
  'date=20260111T011500&type=3&operation_type=1&fn_number=0000000000000002' +
  '&fd_number=4&fm=5&tin=00000000000001&regNumber=0000000000000003&sum=4700';
const localFetch = globalThis.fetch;

async function endpoint(t, upstream) {
  const mockFetch = t.mock.method(globalThis, 'fetch', upstream);
  const server = createServer(handler).listen(0, '127.0.0.1');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await once(server, 'listening');
  const url = `http://127.0.0.1:${server.address().port}${FISCAL_API_PATH}`;
  const post = (body, options = {}) => localFetch(url + (options.query ?? ''), {
    method: 'POST', ...options,
    headers: { 'Content-Type': 'application/json', ...options.headers },
    body: JSON.stringify(body),
  });
  return { post, url, mockFetch };
}

test('only the canonical HTTPS endpoint and exact sale parameters are accepted', () => {
  assert.equal(fiscalTicketUrl(`\n${ticketUrl}? `), ticketUrl);
  const { origin, pathname, searchParams } = new URL(ticketUrl);
  assert.equal(fiscalTicketUrl(`${origin}${pathname}?${[...searchParams].reverse().map(([k, v]) => `${k}=${v}`).join('&')}`), ticketUrl);
  const invalid = [
    '', '4700030360070', 'https://example.org/', ticketUrl.replace('https:', 'http:'),
    ticketUrl.replace('tax.salyk.kg', 'tax.salyk.kg.example.org'),
    ticketUrl.replace('tax.salyk.kg', 'tax.salyk.kg@127.0.0.1'),
    ticketUrl.replace('tax.salyk.kg', 'tax.salyk.kg:443'),
    ticketUrl.replace('/ticket?', '/x/../ticket?'),
    ticketUrl.replace('type=3', 'type=2'),
    ticketUrl.replace('operation_type=1', 'operation_type=2'),
    ticketUrl.replace('date=20260111', 'date=20260230'),
    ticketUrl.replace('fd_number=4', 'fd_number=9999999999999999'),
    ticketUrl.replace('&fm=5', ''), ticketUrl.replace('sum=4700', 'sum=4700%3F'),
    ...['??', '&sum=4700', '&callback=abc', '#section'].map((tail) => ticketUrl + tail),
  ];
  for (const input of invalid) assert.throws(() => fiscalTicketUrl(input), Error);
});

test('server endpoint returns only necessary fields, goods and integer minor currency units', async (t) => {
  const { post } = await endpoint(t, async (url, init) => {
    assert.equal(url, ticketUrl);
    assert.deepEqual(init.headers, { Accept: 'application/json' });
    assert.equal(init.redirect, 'error');
    assert.ok(init.signal instanceof AbortSignal);
    return Response.json(fixture);
  });
  const response = await post({ url: `${ticketUrl}?` }, { headers: { Cookie: 'session=test', Authorization: 'Bearer test' } });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('access-control-allow-origin'), null);
  const ticket = await response.json();
  assert.deepEqual(Object.keys(ticket), ['fingerprint', 'purchasedAt', 'totalMinor', 'items']);
  assert.match(ticket.fingerprint, /^[a-f0-9]{64}$/);
  const repeated = await (await post({ url: ticketUrl })).json();
  assert.equal(repeated.fingerprint, ticket.fingerprint);
  assert.equal(ticket.totalMinor / 100, 47);
  assert.deepEqual(ticket.items.map(({ quantity, unitPriceMinor, totalMinor }) => [quantity, unitPriceMinor, totalMinor]),
    [[2, 1800, 3600], [1, 1100, 1100]]);
  assert.deepEqual(fiscalReceiptRows(ticket).map(({ name, dosage, form, count, packSize, qty, unit, catalogName }) =>
    [name, dosage, form, count, packSize, qty, unit, catalogName]), [
    [fixture.items[0].goodName, '50 мг', 'таблетки', 2, 10, 20, 'таб.', 'Мукалтин'],
    [fixture.items[1].goodName, '1 г', 'таблетки', 1, 10, 10, 'таб.', undefined],
  ]);
  assert.equal(fiscalPurchase(ticket).date, '2026-01-11');
});

test('server rejects non-POST, cross-origin, arbitrary destinations, query and oversized requests before fetching', async (t) => {
  const { post, url, mockFetch } = await endpoint(t, () => assert.fail('Unexpected upstream request'));
  const get = await localFetch(url);
  assert.equal(get.status, 405);
  assert.equal(get.headers.get('allow'), 'POST');
  assert.equal((await localFetch(url, { method: 'OPTIONS' })).status, 405);
  assert.equal((await post({ url: ticketUrl }, { headers: { Origin: 'https://example.org' } })).status, 403);
  assert.equal((await post({ url: ticketUrl }, { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
  assert.equal((await post({ url: ticketUrl }, { headers: { 'Content-Type': 'text/plain' } })).status, 400);
  assert.equal((await post({ url: ticketUrl }, { query: '?x=1' })).status, 400);
  assert.equal((await post({ url: 'https://169.254.169.254/latest/meta-data' })).status, 400);
  assert.equal((await post({ url: ticketUrl, extra: true })).status, 400);
  assert.equal((await post({ url: 'x'.repeat(1500) })).status, 400);
  const streaming = await localFetch(url, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, duplex: 'half',
    body: new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(1200)); controller.close(); } }),
  });
  assert.equal(streaming.status, 400);
  assert.equal(mockFetch.mock.callCount(), 0);
});

test('upstream failures, missing items, invalid data and oversize replies return bounded generic errors', async (t) => {
  let upstream;
  const { post } = await endpoint(t, () => upstream());
  const scenarios = [
    [() => new Response('secret', { status: 404 }), 404, 'missing'],
    [() => new Response('secret', { status: 401 }), 502, 'unavailable'],
    [() => new Response('secret', { status: 403 }), 502, 'unavailable'],
    [() => new Response('secret', { status: 429 }), 502, 'unavailable'],
    [() => new Response('secret', { status: 503 }), 502, 'unavailable'],
    [() => Response.redirect('https://example.org'), 502, 'unavailable'],
    [() => { throw new TypeError('private request data'); }, 502, 'unavailable'],
    [() => new Response('<html>Не чек</html>'), 502, 'unavailable'],
    [() => Response.json({ ...fixture, items: [] }), 422, 'no_items'],
    [() => Response.json({ ...fixture, ticketTotalSum: 3600 }), 502, 'unavailable'],
    [() => Response.json({ ...fixture, documentFiscalMark: '6' }), 502, 'unavailable'],
    [() => Response.json({ ...fixture, items: [{ ...fixture.items[0], goodQuantity: -1 }] }), 502, 'unavailable'],
    [() => Response.json({ ...fixture, extra: 'x'.repeat(140 * 1024) }), 502, 'unavailable'],
  ];
  for (const [result, status, error] of scenarios) {
    upstream = result;
    const response = await post({ url: ticketUrl });
    assert.equal(response.status, status);
    assert.deepEqual(await response.json(), { error });
  }
});

test('upstream deadline covers an incomplete response body', async (t) => {
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, 'timeout', () => timeout(30));
  const { post } = await endpoint(t, () => new Response(new ReadableStream({
    start(controller) { controller.enqueue(new TextEncoder().encode('{')); },
  }), { headers: { 'Content-Type': 'application/json' } }));
  const response = await post({ url: ticketUrl });
  assert.equal(response.status, 504);
  assert.deepEqual(await response.json(), { error: 'unavailable' });
});

test('unknown descriptions and fractional fiscal quantities do not prefill stock or expiry', () => {
  const items = [
    { name: 'Тестовый сироп', quantity: 1 },
    { name: 'Тестопил 50мг №10 табл', quantity: 1.5 },
    { name: 'Мукалтин 25мг №20 табл', quantity: 2 },
  ];
  const [unknown, fractional, different] = fiscalReceiptRows({ items });
  assert.equal(unknown.dosage, null);
  assert.equal(unknown.packSize, null);
  assert.equal(unknown.qty, null);
  assert.equal(fractional.count, null);
  assert.equal(fractional.qty, null);
  assert.equal(different.catalogName, undefined);
  assert.equal(different.suggestion, 'Мукалтин');
  assert.ok([unknown, fractional, different].every((row) => !row.selected && row.expMonth === undefined));
});

test('fiscal receipt is recorded only on explicitly confirmed valid rows and survives legacy migration', () => {
  const ticket = { fingerprint: 'a'.repeat(64), purchasedAt: '2026-01-10T19:15:00.000Z' };
  const old = { version: 2, session: 'u', users: [{ id: 'u', settings: { existing: true },
    places: [{ id: 'p', name: 'Полка' }], meds: [{ id: 'old', name: 'Старая запись', qty: 3, placeId: 'p' }] }] };
  const data = new Map([[STORAGE_KEY, JSON.stringify(old)]]);
  const store = { getItem: (key) => data.get(key), setItem: (key, value) => data.set(key, value) };
  const state = readState(store);
  const [user] = state.users;
  const row = { name: 'Тестопил', qty: 20, expMonth: '2027-01', placeId: 'p', unit: 'таб.', selected: true };
  assert.throws(() => applyReceiptRows(user, [{ ...row, selected: false }], { ticket }), /Выберите/);
  assert.throws(() => applyReceiptRows(user, [row, { ...row, expMonth: '' }], { ticket }), /срока годности/);
  assert.equal(hasFiscalReceipt(user, ticket.fingerprint), false);
  assert.equal(user.meds.length, 1);
  assert.equal(applyReceiptRows(user, [row], { ticket }), 1);
  assert.equal(user.purchases[0].date, '2026-01-11');
  writeState(state, store);
  assert.equal(data.get(BACKUP_KEY), JSON.stringify(old));
  const [restored] = readState(store).users;
  assert.equal(restored.meds[0].qty, 3);
  assert.equal(restored.meds[1].qty, 20);
  assert.equal(restored.settings.existing, true);
  assert.equal(hasFiscalReceipt(restored, ticket.fingerprint), true);
  assert.throws(() => applyReceiptRows(restored, [row], { ticket }), /уже импортирован/);
  assert.equal(applyReceiptRows(restored, [row], { ticket, allowDuplicate: true }), 1);
  assert.deepEqual(restored.settings.fiscalReceipts, [ticket.fingerprint]);
});
