let currentRelease = null;
let claimSequence = 0;
let scannerCapture = Promise.resolve();

export async function claimCamera(release) {
  const request = ++claimSequence;
  if (currentRelease) await currentRelease();
  if (request !== claimSequence) return false;
  currentRelease = release;
  return true;
}

export function relinquishCamera(release) {
  if (currentRelease === release) currentRelease = null;
}

function labelFacing(label) {
  if (/\b(front|user|facetime)\b|фронт|передн|avant|frontal|前面|前置/i.test(label)) return 'user';
  if (/\b(back|rear|environment)\b|задн|тылов|arrière|rück|trasera|traseira|背面|後面|后置/i.test(label)) return 'environment';
  return '';
}

function lensPriority(label) {
  if (/ultra|telephoto|macro|сверхшир|телефото|макро|\b0[.,]\d+\s*[x×]/i.test(label)) return 3;
  if (/dual|triple|virtual|logical|fusion|multi[- ]?camera|двойн|тройн|виртуал/i.test(label)) return 2;
  if (/\b(?:main|primary|wide)\b|\b1(?:[.,]0)?\s*[x×]|основн|широкоугол/i.test(label)) return 0;
  return 1;
}

async function scannerDevices(media, facing, diagnostics) {
  if (!media.enumerateDevices) return [];
  try {
    const devices = await media.enumerateDevices();
    const unique = new Map();
    for (const device of devices) {
      if (device.kind !== 'videoinput' || !device.deviceId) continue;
      if (!unique.get(device.deviceId)?.label) unique.set(device.deviceId, device);
    }
    return [...unique.values()].filter(({ label }) => !labelFacing(label) || labelFacing(label) === facing)
      .sort((a, b) => Number(!labelFacing(a.label)) - Number(!labelFacing(b.label)) ||
        lensPriority(a.label) - lensPriority(b.label));
  } catch (error) {
    diagnostics({ stage: 'enumerate', error });
    return [];
  }
}

function stopStream(stream) {
  stream?.getTracks().forEach((track) => track.stop());
}

function checkScannerCanceled(signal) {
  if (signal?.aborted) throw new DOMException('Camera request canceled', 'AbortError');
}

function requestScannerStream(media, video, signal) {
  // A permission prompt itself cannot be aborted. Do not overlap native requests;
  // release a stale result before the next camera gets its turn.
  const pending = scannerCapture.then(async () => {
    checkScannerCanceled(signal);
    const stream = await media.getUserMedia({ video, audio: false });
    if (signal.aborted) stopStream(stream);
    checkScannerCanceled(signal);
    return stream;
  });
  scannerCapture = pending.then(() => {}, () => {});
  return pending;
}

function waitForScannerFrame(video, signal) {
  return new Promise((resolve, reject) => {
    let frame;
    let settled = false;
    const timeout = setTimeout(() => finish(reject, new DOMException('No video frame', 'TimeoutError')), 4000);
    const abort = () => finish(reject, new DOMException('Camera request canceled', 'AbortError'));
    const failed = () => finish(reject, new DOMException('Video playback failed', 'NotReadableError'));
    const ready = () => {
      if (video.readyState >= 2 && video.videoWidth && video.videoHeight && !video.paused) finish(resolve);
    };
    function finish(callback, value) {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      signal.removeEventListener('abort', abort);
      video.removeEventListener('error', failed);
      video.removeEventListener('playing', ready);
      video.removeEventListener('loadeddata', ready);
      if (frame !== undefined) video.cancelVideoFrameCallback?.(frame);
      callback(value);
    }
    if (signal.aborted) { abort(); return; }
    signal.addEventListener('abort', abort, { once: true });
    video.addEventListener('error', failed, { once: true });
    Promise.resolve().then(() => video.play()).then(() => {
      if (settled) return;
      if (typeof video.requestVideoFrameCallback === 'function') {
        frame = video.requestVideoFrameCallback(() => finish(resolve));
      } else {
        video.addEventListener('playing', ready);
        video.addEventListener('loadeddata', ready);
        ready();
      }
    }, (error) => finish(reject, error));
  });
}

async function scannerFocus(track, diagnostics, signal) {
  try {
    const modes = track.getCapabilities?.().focusMode;
    if (modes?.includes('continuous')) {
      const constraints = track.getConstraints?.() || {};
      await track.applyConstraints({ ...constraints, advanced: [...(constraints.advanced || []), { focusMode: 'continuous' }] });
      if (!signal.aborted) diagnostics({ stage: 'focus', detail: track.getSettings?.().focusMode || 'requested' });
    } else {
      diagnostics({ stage: 'focus', detail: 'browser-default' });
    }
  } catch (error) {
    if (!signal.aborted) diagnostics({ stage: 'focus', error });
  }
}

function scannerZoom(track) {
  let zoom;
  let current;
  try {
    current = track.getSettings?.()?.zoom;
    zoom = track.getCapabilities?.()?.zoom;
  } catch {
    return null;
  }
  if (!zoom || !Number.isFinite(zoom.min) || !Number.isFinite(zoom.max)) {
    return null;
  }
  const { min, step } = zoom;
  const max = Math.min(zoom.max, 5);
  if (min >= max) return null;
  return { current: Number.isFinite(current) ? current : null, min, max,
    step: Number.isFinite(step) && step > 0 ? step : null };
}

function supportsZoom(range, level) {
  if (!range || !Number.isFinite(level) || level < range.min || level > range.max) return false;
  if (range.step === null) return true;
  const steps = (level - range.min) / range.step;
  return Math.abs(steps - Math.round(steps)) < 0.001;
}

function zoomMatches(current, level, step) {
  return current != null && Math.abs(current - level) < Math.max(0.000001, Math.min(0.001, (step ?? 0.01) / 4));
}

function scannerControls(track, diagnostics, signal, facing) {
  const getZoom = () => scannerZoom(track);
  let pending = scannerFocus(track, diagnostics, signal);
  function setZoom(level) {
    pending = pending.then(async () => {
      if (signal.aborted || track.readyState === 'ended') return false;
      const range = getZoom();
      if (!supportsZoom(range, level)) return false;
      if (zoomMatches(range.current, level, range.step)) return true;
      try {
        // Applying constraints replaces the previous set. Keep the capture and focus
        // constraints and replace only zoom; old advanced zoom entries would compete.
        const { zoom, advanced = [], ...constraints } = track.getConstraints?.() || {};
        const other = advanced.map(({ zoom, ...entry }) => entry).filter((entry) => Object.keys(entry).length);
        await track.applyConstraints({ ...constraints, advanced: [...other, { zoom: level }] });
        if (signal.aborted) return false;
        const current = getZoom()?.current;
        const applied = zoomMatches(current, level, range.step);
        diagnostics({ stage: 'zoom', detail: applied ? `${current}×` : `${level}× requested, ${current ?? 'unknown'}× reported` });
        return applied;
      } catch (error) {
        if (!signal.aborted) diagnostics({ stage: 'zoom', error });
        return false;
      }
    });
    return pending;
  }

  const range = getZoom();
  diagnostics({ stage: 'zoom', detail: range ? `${range.current ?? 'unknown'}× · ${range.min}–${range.max}×` : 'no zoom range' });
  let ready = pending;
  if (facing === 'environment' && supportsZoom(range, 1) && !zoomMatches(range.current, 1, range.step)) {
    ready = setZoom(1);
  } else if (range && range.current > range.max) {
    const { min, max, step } = range;
    const capped = supportsZoom(range, max) ? max : min + Math.floor((max - min) / step) * step;
    ready = setZoom(capped);
  }
  return { getZoom, setZoom, ready };
}

export async function openScannerCamera(video, facing, {
  signal, previousDeviceId, diagnostics = () => {}, onEnded = () => {},
  media = globalThis.navigator?.mediaDevices,
} = {}) {
  if (!media?.getUserMedia) throw new DOMException('getUserMedia unavailable', 'NotSupportedError');
  checkScannerCanceled(signal);
  const owner = new AbortController();
  let stream;
  let track;
  const ended = () => { stop(); onEnded(); };
  const releaseStream = () => {
    track?.removeEventListener('ended', ended);
    if (stream && video.srcObject === stream) video.srcObject = null;
    stopStream(stream);
    stream = track = null;
  };
  function stop() {
    owner.abort();
    releaseStream();
    signal?.removeEventListener('abort', stop);
    relinquishCamera(stop);
  }
  signal?.addEventListener('abort', stop, { once: true });
  try {
    if (!await claimCamera(stop)) throw new DOMException('Camera request superseded', 'AbortError');
    const captureSignal = owner.signal;
    checkScannerCanceled(captureSignal);
    const attempts = [];
    const tried = new Set();
    const addDevices = (devices, excludeId) => {
      for (const device of devices) {
        if (device.deviceId === excludeId || tried.has(device.deviceId)) continue;
        tried.add(device.deviceId);
        attempts.push({ name: 'deviceId', device, constraints: { deviceId: { exact: device.deviceId } } });
      }
    };
    if (previousDeviceId) addDevices(await scannerDevices(media, facing, diagnostics), previousDeviceId);
    attempts.push({ name: 'facingMode exact', constraints: { facingMode: { exact: facing } } });
    let preferredRearTried = false;
    let fallbacksAdded = false;
    let lastError;
    while (attempts.length || !fallbacksAdded) {
      checkScannerCanceled(captureSignal);
      if (!attempts.length) {
        fallbacksAdded = true;
        addDevices(await scannerDevices(media, facing, diagnostics));
        attempts.push({ name: 'facingMode ideal', constraints: { facingMode: { ideal: facing } } });
      }
      const { name, device, constraints } = attempts.shift();
      let stage = 'getUserMedia';
      try {
        stream = await requestScannerStream(media, { ...constraints, width: { ideal: 1280 }, height: { ideal: 720 } }, captureSignal);
        checkScannerCanceled(captureSignal);
        track = stream.getVideoTracks()[0];
        if (!track) throw new DOMException('No video track', 'NotFoundError');
        const settings = track.getSettings?.() || {};
        const label = track.label || device?.label || '';
        const actualFacing = settings.facingMode || labelFacing(label);
        if (actualFacing ? actualFacing !== facing : name !== 'facingMode exact') {
          throw new DOMException('Unexpected camera direction', 'OverconstrainedError');
        }
        diagnostics({ stage, method: name, label });
        // Look up labels after permissions are granted. Don't revisit the preferred
        // lens on retry, and keep the default camera as a known working fallback.
        if (facing === 'environment' && name === 'facingMode exact' && !previousDeviceId && !preferredRearTried) {
          preferredRearTried = true;
          const alternatives = await scannerDevices(media, facing, diagnostics);
          const currentId = settings.deviceId || device?.deviceId;
          const currentLabel = alternatives.find((item) => item.deviceId === currentId)?.label || label;
          const priority = lensPriority(currentLabel);
          const main = alternatives.filter(({ label }) => {
            const candidate = lensPriority(label);
            return candidate < priority && (candidate === 0 || (candidate === 1 && labelFacing(label) === facing));
          });
          const before = attempts.length;
          addDevices(main, currentId);
          if (attempts.length > before) {
            attempts.push({ name, constraints });
            releaseStream();
            continue;
          }
        }
        checkScannerCanceled(captureSignal);
        stage = 'preview';
        video.muted = true;
        video.playsInline = true;
        video.srcObject = stream;
        await waitForScannerFrame(video, captureSignal);
        if (track.readyState === 'ended') throw new DOMException('Camera track ended', 'NotReadableError');
        track.addEventListener('ended', ended, { once: true });
        diagnostics({ stage, method: name, detail: `${video.videoWidth}×${video.videoHeight}` });
        const controls = scannerControls(track, diagnostics, captureSignal, facing);
        return { stream, stop, deviceId: settings.deviceId || device?.deviceId, ...controls };
      } catch (error) {
        releaseStream();
        checkScannerCanceled(captureSignal);
        diagnostics({ stage, method: name, error });
        if (stage === 'getUserMedia' &&
            (error.name === 'SecurityError' || (error.name === 'NotAllowedError' && name !== 'deviceId'))) throw error;
        lastError = error;
      }
    }
    throw lastError;
  } catch (error) {
    stop();
    throw error;
  }
}

export async function capturePhoto(video, signal) {
  if (!navigator.mediaDevices?.getUserMedia) throw new Error('Камера требует HTTPS или localhost');
  let canceled = false;
  let photoStream = null;
  const stop = () => {
    canceled = true;
    photoStream?.getTracks().forEach((track) => track.stop());
    photoStream = null;
    video.srcObject = null;
    signal?.removeEventListener('abort', stop);
    relinquishCamera(stop);
  };
  if (!await claimCamera(stop)) throw new Error('Съёмка отменена');
  try {
    if (signal?.aborted) throw new Error('Съёмка отменена');
    signal?.addEventListener('abort', stop, { once: true });
    const stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1920 } },
      audio: false,
    });
    if (canceled) {
      stream.getTracks().forEach((track) => track.stop());
      throw new Error('Съёмка отменена');
    }
    photoStream = stream;
    video.srcObject = photoStream;
    await video.play();
    if (canceled) throw new Error('Съёмка отменена');
    return stop;
  } catch (error) {
    stop();
    throw error;
  }
}

export async function photoToBlob(video) {
  const canvas = document.createElement('canvas');
  const scale = Math.min(1, 4096 / Math.max(video.videoWidth, video.videoHeight),
    Math.sqrt(4_000_000 / (video.videoWidth * video.videoHeight)));
  canvas.width = Math.round(video.videoWidth * scale);
  canvas.height = Math.round(video.videoHeight * scale);
  try {
    if (video.readyState < 2 || !canvas.width || !canvas.height) throw new Error('Камера ещё не готова');
    canvas.getContext('2d').drawImage(video, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', .94));
    if (!blob) throw new Error('Не удалось сделать снимок');
    return blob;
  } finally {
    canvas.width = canvas.height = 0;
  }
}
