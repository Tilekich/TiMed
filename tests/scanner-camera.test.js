import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openScannerCamera } from '../js/camera.js';
import { scannerCrop } from '../js/barcode.js';

function lens(deviceId, label, facingMode, focusMode = []) {
  const track = Object.assign(new EventTarget(), {
    label, readyState: 'live', constraints: null,
    getSettings: () => ({ deviceId, facingMode, focusMode: track.constraints?.advanced.at(-1)?.focusMode }),
    getConstraints: () => ({ width: { ideal: 1280 } }),
    getCapabilities: () => ({ focusMode }),
    applyConstraints: async (constraints) => { track.constraints = constraints; },
    stop: () => { track.readyState = 'ended'; },
  });
  return { track, stream: { getTracks: () => [track], getVideoTracks: () => [track] } };
}

function preview() {
  return Object.assign(new EventTarget(), {
    srcObject: null, readyState: 2, videoWidth: 1280, videoHeight: 720, paused: false,
    async play() {},
  });
}

const device = (deviceId, label) => ({ deviceId, label, kind: 'videoinput', groupId: 'phone' });
const unavailable = () => new DOMException('Camera unavailable', 'NotReadableError');

test('native scanner deduplicates IDs, skips the front lens and tries rear lenses until video opens', async () => {
  const back = lens('ultra', 'Back Ultra Wide Camera', 'environment');
  const attempts = [];
  const log = [];
  const media = {
    enumerateDevices: async () => [
      device('ultra', 'Back Ultra Wide Camera'), device('main', 'Back Camera'),
      device('main', 'Back Camera'), device('front', 'Front Camera'),
    ],
    getUserMedia: async ({ video, audio }) => {
      assert.equal(audio, false);
      const id = video.deviceId?.exact || video.facingMode.exact;
      attempts.push(id);
      if (id !== 'ultra') throw unavailable();
      return back.stream;
    },
  };
  const video = preview();
  const controller = new AbortController();
  const opened = await openScannerCamera(video, 'environment', {
    media, signal: controller.signal, diagnostics: (entry) => log.push(entry),
  });
  assert.deepEqual(attempts, ['environment', 'main', 'ultra']);
  assert.equal(opened.deviceId, 'ultra');
  assert.deepEqual(log.filter((entry) => entry.error).map((entry) => entry.stage), ['getUserMedia', 'getUserMedia']);
  assert.ok(log.some((entry) => entry.stage === 'preview' && entry.detail === '1280×720'));
  controller.abort();
  assert.equal(video.srcObject, null);
  assert.equal(back.track.readyState, 'ended');
});

test('working main rear lens takes priority and autofocus does not replace capture constraints', async () => {
  const wide = lens('ultra', 'Back Ultra Wide Camera', 'environment');
  const main = lens('main', 'Back Camera', 'environment', ['manual', 'continuous']);
  const front = lens('front', 'Front Camera', 'user');
  const attempts = [];
  const video = preview();
  const media = {
    enumerateDevices: async () => [device('main', 'Back Camera'), device('ultra', 'Back Ultra Wide Camera')],
    getUserMedia: async ({ video: constraints }) => {
      const id = constraints.facingMode?.exact || constraints.deviceId.exact;
      attempts.push(id);
      if (id !== 'environment') assert.equal(wide.track.readyState, 'ended');
      if (id === 'user') assert.equal(main.track.readyState, 'ended');
      return { environment: wide, main, user: front }[id].stream;
    },
  };
  const first = await openScannerCamera(video, 'environment', { media });
  assert.equal(first.deviceId, 'main');
  assert.deepEqual(main.track.constraints, { width: { ideal: 1280 }, advanced: [{ focusMode: 'continuous' }] });
  const second = await openScannerCamera(video, 'user', { media });
  assert.equal(second.deviceId, 'front');
  assert.equal(video.srcObject, front.stream);
  assert.deepEqual(attempts, ['environment', 'main', 'user']);
  second.stop();
});

test('retry uses an alternate rear device and waits for an actual frame; ended track is released', async () => {
  const alternative = lens('alternate', 'Back Camera', 'environment');
  let frameReady;
  const frameRequested = new Promise((resolve) => { frameReady = resolve; });
  let ended = false;
  const video = Object.assign(preview(), { requestVideoFrameCallback: frameReady });
  const media = {
    enumerateDevices: async () => [device('previous', 'Back Camera'), device('alternate', 'Back Camera')],
    getUserMedia: async ({ video: constraints }) => {
      assert.equal(constraints.deviceId.exact, 'alternate');
      return alternative.stream;
    },
  };
  const opening = openScannerCamera(video, 'environment', {
    media, previousDeviceId: 'previous', onEnded: () => { ended = true; },
  });
  const firstFrame = await frameRequested;
  assert.equal(video.srcObject, alternative.stream);
  firstFrame();
  assert.equal((await opening).deviceId, 'alternate');
  alternative.track.dispatchEvent(new Event('ended'));
  assert.equal(ended, true);
  assert.equal(video.srcObject, null);
});

test('failed native preview retries, but ideal facing never substitutes the opposite lens', async () => {
  const back = lens('back', 'Back Camera', 'environment');
  const front = lens('front', 'Front Camera', 'user');
  const log = [];
  const result = openScannerCamera(Object.assign(preview(), { async play() { throw unavailable(); } }), 'environment', {
    media: {
      enumerateDevices: async () => [],
      getUserMedia: async ({ video }) => video.facingMode.exact ? back.stream : front.stream,
    },
    diagnostics: (entry) => log.push(entry),
  });
  await assert.rejects(result, { name: 'OverconstrainedError' });
  assert.equal(back.track.readyState, 'ended');
  assert.equal(front.track.readyState, 'ended');
  assert.ok(log.some((entry) => entry.stage === 'preview' && entry.error?.name === 'NotReadableError'));
});

test('permission denial does not retry; a stale native result is stopped before switching', async () => {
  let attempts = 0;
  await assert.rejects(openScannerCamera(preview(), 'environment', {
    media: { async getUserMedia() { attempts++; throw new DOMException('Denied', 'NotAllowedError'); } },
  }), { name: 'NotAllowedError' });
  assert.equal(attempts, 1);

  const back = lens('back', 'Back Camera', 'environment');
  const front = lens('front', 'Front Camera', 'user');
  const controller = new AbortController();
  let resolveStart;
  let resolveOld;
  const started = new Promise((resolve) => { resolveStart = resolve; });
  const media = {
    getUserMedia: async ({ video }) => {
      if (video.facingMode.exact === 'user') {
        assert.equal(back.track.readyState, 'ended');
        return front.stream;
      }
      resolveStart();
      return new Promise((resolve) => { resolveOld = resolve; });
    },
  };
  const video = preview();
  const old = assert.rejects(openScannerCamera(video, 'environment', { media, signal: controller.signal }), { name: 'AbortError' });
  await started;
  controller.abort();
  const next = openScannerCamera(video, 'user', { media });
  resolveOld(back.stream);
  await old;
  const current = await next;
  assert.equal(video.srcObject, front.stream);
  current.stop();
});

test('a labeled 1× lens wins over a generic rear camera, with fallback if it cannot open', async () => {
  for (const allowMain of [true, false]) {
    const generic = lens('default', 'Back Camera', 'environment');
    const main = lens('main', 'Back 1× Wide Camera', 'environment');
    const attempts = [];
    const active = await openScannerCamera(preview(), 'environment', { media: {
      enumerateDevices: async () => [
        device('default', 'Back Camera'), device('front', 'Front Wide Camera'),
        device('ultra', 'Back 0.5× Camera'), device('main', 'Back 1× Wide Camera'),
      ],
      async getUserMedia({ video }) {
        const id = video.deviceId?.exact || 'default';
        attempts.push(id);
        if (id === 'default') {
          generic.track.readyState = 'live';
          return generic.stream;
        }
        if (allowMain) return main.stream;
        throw unavailable();
      },
    } });
    assert.deepEqual(attempts, allowMain ? ['default', 'main'] : ['default', 'main', 'default']);
    assert.equal(active.deviceId, allowMain ? 'main' : 'default');
    active.stop();
  }
});

test('rear zoom starts at supported 1× and repeated zoom keeps capture constraints and continuous focus', async () => {
  const { track, stream } = lens('main', 'Back Main Camera', 'environment');
  let zoom = 0.5;
  const calls = [];
  const log = [];
  Object.assign(track, {
    getSettings: () => ({ deviceId: 'main', facingMode: 'environment', zoom }),
    getCapabilities: () => ({ zoom: { min: 0.5, max: 3, step: 0.25 }, focusMode: ['continuous'] }),
    getConstraints: () => calls.at(-1) || { width: { ideal: 1280 }, facingMode: { exact: 'environment' } },
    async applyConstraints(constraints) {
      calls.push(constraints);
      zoom = constraints.advanced.find((entry) => 'zoom' in entry)?.zoom ?? zoom;
    },
  });
  const camera = await openScannerCamera(preview(), 'environment', {
    media: { getUserMedia: async () => stream }, diagnostics: (entry) => log.push(entry),
  });
  await camera.ready;
  assert.deepEqual(camera.getZoom(), { current: 1, min: 0.5, max: 3, step: 0.25 });
  assert.equal(await camera.setZoom(1.5), true);
  assert.equal(await camera.setZoom(2.75), true);
  assert.equal(await camera.setZoom(2), true);
  assert.equal(await camera.setZoom(2.1), false);
  assert.deepEqual(calls.at(-1), {
    width: { ideal: 1280 }, facingMode: { exact: 'environment' },
    advanced: [{ focusMode: 'continuous' }, { zoom: 2 }],
  });
  assert.ok(log.some((entry) => entry.stage === 'zoom' && entry.detail.includes('0.5–3×')));
  camera.stop();
  assert.equal(await camera.setZoom(1), false);
  assert.equal(calls.length, 5);
});

test('unsupported zoom and values refused or ignored by the browser leave the stream active', async () => {
  const { track, stream } = lens('main', 'Back Main Camera', 'environment');
  const video = preview();
  let calls = 0;
  let fail = true;
  track.getSettings = () => ({ deviceId: 'main', facingMode: 'environment', zoom: 1 });
  const camera = await openScannerCamera(video, 'environment', { media: { getUserMedia: async () => stream } });
  assert.equal(camera.getZoom(), null);
  assert.equal(await camera.setZoom(2), false);
  track.getCapabilities = () => ({ zoom: { min: 1, max: 2.8, step: 0.2 } });
  track.applyConstraints = async () => {
    calls++;
    if (fail) throw new DOMException('Zoom denied', 'NotAllowedError');
  };
  assert.deepEqual(camera.getZoom(), { current: 1, min: 1, max: 2.8, step: 0.2 });
  assert.equal(await camera.setZoom(3), false);
  assert.equal(await camera.setZoom(2), false);
  fail = false;
  assert.equal(await camera.setZoom(2), false);
  assert.equal(calls, 2);
  assert.equal(video.srcObject, stream);
  camera.stop();
});

test('a camera without a discrete zoom step accepts fractional values throughout its reported range', async () => {
  const { track, stream } = lens('main', 'Back Main Camera', 'environment');
  let zoom = 1.25;
  track.getSettings = () => ({ deviceId: 'main', facingMode: 'environment', zoom });
  track.getCapabilities = () => ({ zoom: { min: 1.25, max: 2.75 } });
  track.applyConstraints = async ({ advanced }) => { zoom = advanced.at(-1).zoom; };
  const camera = await openScannerCamera(preview(), 'environment', { media: { getUserMedia: async () => stream } });
  assert.deepEqual(camera.getZoom(), { current: 1.25, min: 1.25, max: 2.75, step: null });
  assert.equal(await camera.setZoom(1), false);
  assert.equal(await camera.setZoom(1.625), true);
  assert.equal(camera.getZoom().current, 1.625);
  camera.stop();
});

test('scanner zoom caps the hardware range at 5× and does not request an out-of-range step', async () => {
  const { track, stream } = lens('front', 'Front Camera', 'user');
  const applied = [];
  let zoom = 7.3;
  track.getSettings = () => ({ deviceId: 'front', facingMode: 'user', zoom });
  track.getCapabilities = () => ({ zoom: { min: 0.7, max: 8, step: 0.3 } });
  track.applyConstraints = async ({ advanced }) => {
    zoom = advanced.at(-1).zoom;
    applied.push(zoom);
  };
  const camera = await openScannerCamera(preview(), 'user', { media: { getUserMedia: async () => stream } });
  await camera.ready;
  assert.deepEqual(camera.getZoom(), { current: 4.9, min: 0.7, max: 5, step: 0.3 });
  assert.equal(await camera.setZoom(5.2), false);
  assert.equal(await camera.setZoom(5), false);
  assert.equal(await camera.setZoom(3.4), true);
  assert.deepEqual(applied, [4.9, 3.4]);
  camera.stop();
});

test('scanner crop matches the centered visible video in portrait and landscape', () => {
  assert.deepEqual(scannerCrop(1280, 720, 300, 225), { x: 160, y: 0, width: 960, height: 720 });
  assert.deepEqual(scannerCrop(720, 1280, 300, 200), { x: 0, y: 400, width: 720, height: 480 });
  assert.deepEqual(scannerCrop(640, 480, 320, 240), { x: 0, y: 0, width: 640, height: 480 });
  assert.equal(scannerCrop(640, 480, 0, 0), null);
});
