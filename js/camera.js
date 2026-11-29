let currentRelease = null;
let claimSequence = 0;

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
