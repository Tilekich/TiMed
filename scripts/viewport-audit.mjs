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
  await send('Runtime.enable');
  await send('Page.enable');
  await send('Page.navigate', { url: process.env.TIMED_URL || 'http://127.0.0.1:5173/' });
  await new Promise((resolve) => setTimeout(resolve, 800));
  await evaluate(`localStorage.setItem('timed.mvp.v2', JSON.stringify({version:3,session:'audit',users:[{
    id:'audit',name:'Проверка',email:'audit@example.invalid',guest:true,onboarded:true,role:'student',goal:'places',
    places:[{id:'p',name:'Шкаф',icon:'box',tone:'teal'}],
    meds:[{id:'m',name:'Тестовый препарат',qty:2,unit:'шт.',exp:'2030-12-31',placeId:'p'}],
    reminders:[],purchases:[],intakes:[] }]}))`);
  await send('Page.reload', { ignoreCache: true });
  await new Promise((resolve) => setTimeout(resolve, 800));
  const results = [];
  for (const width of [320, 375, 390, 430, 768, 1440]) {
    await send('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: width < 768 });
    for (const tab of ['today', 'kit', 'places', 'more']) {
      const result = await evaluate(`(() => {
        document.querySelector('[data-action="tab"][data-tab="${tab}"]')?.click();
        const view = document.querySelector('#view');
        const buttons = [...document.querySelectorAll('button')].filter((button) => button.getBoundingClientRect().width);
        return { viewport: innerWidth, scrollWidth: document.documentElement.scrollWidth,
          viewWidth: view?.getBoundingClientRect().width, controlsOutside:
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
  }
  console.log(JSON.stringify({ results, errors }, null, 2));
  if (errors.length || results.some((row) => row.scrollWidth > row.viewport + 1 || row.controlsOutside))
    process.exitCode = 1;
} finally {
  socket?.close();
  browser.kill();
  await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
