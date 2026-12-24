import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const executable = process.env.BROWSER_PATH || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const profile = await mkdtemp(join(tmpdir(), 'timed-viewport-'));
const port = 19371 + Math.floor(Math.random() * 1000);
const browser = spawn(executable, ['--headless=new', '--no-first-run', '--disable-gpu',
  `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore' });
let socket;
try {
  let target;
  for (let i = 0; i < 50; i++) {
    try {
      const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
      target = targets.find((item) => item.type === 'page');
      if (target) break;
    } catch { /* Browser starts asynchronously. */ }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  if (!target) throw Error('Edge debugging unavailable');
  socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
  let serial = 0;
  const pending = new Map();
  const errors = [];
  socket.onmessage = ({ data }) => {
    const message = JSON.parse(data);
    if (message.method === 'Runtime.exceptionThrown') errors.push(message.params.exceptionDetails.text);
    if (pending.has(message.id)) {
      const { resolve, reject } = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) reject(Error(message.error.message));
      else resolve(message.result);
    }
  };
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++serial;
    pending.set(id, { resolve, reject });
    socket.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async (expression) => {
    const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (result.exceptionDetails) throw Error(result.exceptionDetails.text);
    return result.result.value;
  };
  const waitForElement = async (selector) => {
    const deadline = Date.now() + 10_000;
    do {
      if (await evaluate(`Boolean(document.querySelector(${JSON.stringify(selector)}))`)) return;
      await new Promise((resolve) => setTimeout(resolve, 100));
    } while (Date.now() < deadline);
    throw Error(`Timed out waiting for ${selector}`);
  };
  await send('Runtime.enable');
  await send('Page.enable');
  await send('Page.navigate', { url: process.env.TIMED_URL || 'http://127.0.0.1:5173/' });
  await waitForElement('#auth .auth__inner');
  await evaluate(`localStorage.setItem('timed.mvp.v2', JSON.stringify({version:3,session:'audit',users:[{
    id:'audit',name:'Проверка',email:'audit@example.invalid',guest:true,onboarded:true,role:'student',goal:'places',
    places:[{id:'p',name:'Шкаф',icon:'invalid legacy icon',tone:'teal'}],
    meds:[{id:'m',name:'Тестовый препарат',qty:2,unit:'шт.',exp:'2030-12-31',placeId:'p'}],
    reminders:[],purchases:[],intakes:[] }]}))`);
  await send('Page.reload', { ignoreCache: true });
  await waitForElement('.places-mini__icon use');
  const legacyIcon = await evaluate(`document.querySelector('.places-mini__icon use')?.getAttribute('href')`);
  if (legacyIcon !== '#i-box') throw Error('An invalid legacy place icon must use the fallback');
  const results = [];
  for (const width of [320, 375, 390, 430, 768, 1440]) {
    await send('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: width < 768 });
    for (const tab of ['today', 'kit', 'places', 'more']) {
      const result = await evaluate(`(() => {
        document.querySelector('[data-action="tab"][data-tab="${tab}"]')?.click();
        const view = document.querySelector('#view');
        const navigation = document.querySelector('#tabbar').getBoundingClientRect();
        const buttons = [...document.querySelectorAll('button')].filter((button) => button.getBoundingClientRect().width);
        return { viewport: innerWidth, scrollWidth: document.documentElement.scrollWidth,
           viewWidth: view?.getBoundingClientRect().width, navigationFits: navigation.top >= 0 &&
           navigation.bottom <= innerHeight + 1 && navigation.left >= -1 && navigation.right <= innerWidth + 1,
           controlsOutside:
          buttons.filter((button) => button.getBoundingClientRect().right > innerWidth + 1).length };
      })()`);
      results.push({ width, tab, ...result });
    }
    const modal = await evaluate(`(() => {
      document.querySelector('[data-action="add-med"]')?.click();
      const panel = document.querySelector('.sheet__panel');
      const bounds = panel?.getBoundingClientRect();
      const result = { viewport: innerWidth, scrollWidth: document.documentElement.scrollWidth,
        viewWidth: bounds?.width, controlsOutside: bounds && (bounds.left < -1 || bounds.right > innerWidth + 1) ? 1 : 0 };
      document.querySelector('[data-action="close-sheet"]')?.click();
      return result;
    })()`);
    results.push({ width, tab: 'add-dialog', ...modal });
    const forms = await evaluate(`(() => {
      const click = (action) => document.querySelector('[data-action="' + action + '"]').click();
      const panel = () => document.querySelector('.sheet__panel');
      const inside = (node, parent) => {
        const box = node.getBoundingClientRect();
        const bounds = parent.getBoundingClientRect();
        return box.width > 0 && box.left >= bounds.left - 1 && box.right <= bounds.right + 1;
      };
      click('add-med');
      click('manual-add');
      const month = document.querySelector('#med-exp');
      const medMonthFits = inside(month, month.closest('.field'));
      click('add-med');
      click('receipt-open');
      const inputFits = ['#receipt-file', '#receipt-text'].every((selector) => inside(document.querySelector(selector), panel()));
      document.querySelector('#receipt-text').value = Array.from({ length: 20 }, (_, i) =>
        'Тестовая позиция ' + (i + 1) + ' 50 мг 10.00').join('\\n');
      click('receipt-parse');
      const rows = () => document.querySelectorAll('[data-receipt-row]');
      const capped = rows().length === 16;
      const submit = document.querySelector('#receipt-submit');
      const initialSelection = document.querySelectorAll('#receipt-review [name="selected"]:checked').length;
      const disabledAtStart = submit.disabled;
      const first = rows()[0];
      first.querySelector('[name="selected"]').click();
      const receiptMonth = first.querySelector('[name="exp"]');
      const reviewMonthFits = inside(receiptMonth, receiptMonth.closest('.field'));
      const stock = first.querySelector('[name="qty"]');
      stock.value = '7';
      rows()[1].querySelector('[data-action="receipt-remove"]').click();
      const rejected = rows().length === 15 && stock.value === '7';
      const blockedWithHiddenRows = submit.disabled;
      click('receipt-next');
      const remainingShown = rows().length === 19 &&
        rows()[18].querySelector('[name="name"]').value === 'Тестовая позиция 20 50 мг' &&
        stock.value === '7' && !submit.disabled;
      panel().scrollTop = panel().scrollHeight;
      const scrolled = panel().scrollTop > 0 && submit.getBoundingClientRect().bottom <= panel().getBoundingClientRect().bottom;
      click('close-sheet');
      return { viewport: innerWidth, scrollWidth: document.documentElement.scrollWidth,
        controlsOutside: Number(!medMonthFits) + Number(!inputFits) + Number(!reviewMonthFits),
        capped, initialSelection, disabledAtStart, rejected, blockedWithHiddenRows, remainingShown, scrolled };
    })()`);
    results.push({ width, tab: 'receipt-and-month', ...forms });
  }
  console.log(JSON.stringify({ results, errors }, null, 2));
  if (errors.length || results.some((row) => row.scrollWidth > row.viewport + 1 || row.controlsOutside || row.navigationFits === false ||
      (row.tab === 'receipt-and-month' && (!row.capped || row.initialSelection || !row.disabledAtStart ||
        !row.rejected || !row.blockedWithHiddenRows || !row.remainingShown || !row.scrolled))))
    process.exitCode = 1;
} finally {
  socket?.close();
  browser.kill();
  await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
