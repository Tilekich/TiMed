import { createHash } from 'node:crypto';
import { fiscalTicketUrl } from '../js/fiscal-ticket.js';

const MAX_REQUEST_BYTES = 1024;
const MAX_RESPONSE_BYTES = 128 * 1024;
const MAX_ITEMS = 200;
const isJson = (value) => /^application\/json(?:\s*;|$)/i.test(value || '');
const isMoney = (number) => Number.isSafeInteger(number) && number >= 0;

function reply(res, status, body) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff', ...(status === 405 ? { Allow: 'POST' } : {}),
  });
  res.end(JSON.stringify(body));
}

async function requestBody(req) {
  if (Number(req.headers['content-length']) > MAX_REQUEST_BYTES) return null;
  let length = 0;
  const chunks = [];
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    length += chunk.length;
    if (length > MAX_REQUEST_BYTES) {
      req.resume();
      return null;
    }
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

async function upstreamBody(response, signal) {
  if (!response.body || Number(response.headers.get('content-length')) > MAX_RESPONSE_BYTES) {
    await response.body?.cancel();
    throw new Error('Unexpected response size');
  }
  let length = 0;
  const reader = response.body.getReader();
  const cancel = () => { reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', cancel, { once: true });
  const chunks = [];
  try {
    while (true) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) return JSON.parse(Buffer.concat(chunks).toString('utf8'));
      length += value.byteLength;
      if (length > MAX_RESPONSE_BYTES) throw new Error('Unexpected response size');
      chunks.push(value);
    }
  } finally {
    signal.removeEventListener('abort', cancel);
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function publicTicket(ticket, url) {
  const date = typeof ticket?.dateTime === 'string' &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(ticket.dateTime) && new Date(ticket.dateTime);
  const params = new URL(url).searchParams;
  if (!date || !Number.isFinite(date.getTime()) || ticket.type !== 3 || ticket.operationType !== 1 ||
      typeof ticket.id !== 'string' || !ticket.id || ticket.id.length > 160 ||
      !isMoney(ticket.ticketTotalSum) || ticket.ticketTotalSum !== Number(params.get('sum')) ||
      ticket.documentFiscalMark !== params.get('fm') || ticket.fnSerialNumber !== params.get('fn_number') ||
      ticket.crRegisterNumber !== params.get('regNumber') || ticket.tin !== params.get('tin') ||
      ticket.fdNumber !== Number(params.get('fd_number')) ||
      !Array.isArray(ticket.items) || ticket.items.length > MAX_ITEMS) {
    throw new Error('Unexpected ticket format');
  }
  const items = ticket.items.map((item) => {
    const name = typeof item?.goodName === 'string' ? item.goodName.trim() : '';
    if (!name || name.length > 250 || !Number.isFinite(item.goodQuantity) || item.goodQuantity <= 0 ||
        !isMoney(item.goodPrice) || !isMoney(item.goodCost)) {
      throw new Error('Unexpected item format');
    }
    return { name, quantity: item.goodQuantity, unitPriceMinor: item.goodPrice, totalMinor: item.goodCost };
  });
  return {
    fingerprint: createHash('sha256').update(ticket.id).digest('hex'),
    purchasedAt: date.toISOString(), totalMinor: ticket.ticketTotalSum, items,
  };
}

// Same handler in Vercel and the local Vite servers. Never forward caller headers or response metadata.
export default async function handler(req, res) {
  if (req.method !== 'POST') return reply(res, 405, { error: 'invalid' });
  const origin = req.headers.origin;
  const sameOrigin = !origin || origin === `https://${req.headers.host}` ||
    (req.socket?.encrypted !== true && origin === `http://${req.headers.host}`);
  if (!sameOrigin || ['cross-site', 'same-site'].includes(req.headers['sec-fetch-site'])) {
    return reply(res, 403, { error: 'invalid' });
  }
  if (!isJson(req.headers['content-type']) || req.url.includes('?')) return reply(res, 400, { error: 'invalid' });
  let url;
  try {
    const body = await requestBody(req);
    if (!body || Object.keys(body).length !== 1) return reply(res, 400, { error: 'invalid' });
    url = fiscalTicketUrl(body.url);
  } catch {
    return reply(res, 400, { error: 'invalid' });
  }

  try {
    const signal = AbortSignal.timeout(8000);
    const response = await fetch(url, { signal, redirect: 'error', headers: { Accept: 'application/json' } });
    if (!response.ok || !isJson(response.headers.get('content-type'))) {
      await response.body?.cancel();
      return response.status === 404 ? reply(res, 404, { error: 'missing' }) : reply(res, 502, { error: 'unavailable' });
    }
    const ticket = await upstreamBody(response, signal);
    if (ticket && (ticket.items == null || (Array.isArray(ticket.items) && !ticket.items.length))) {
      return reply(res, 422, { error: 'no_items' });
    }
    return reply(res, 200, publicTicket(ticket, url));
  } catch (error) {
    return reply(res, error.name === 'TimeoutError' ? 504 : 502, { error: 'unavailable' });
  }
}
