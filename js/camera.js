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

export async function capturePhoto(video) {
  if (!navigator.mediaDevices?.getUserMedia) throw new Error('Камера требует HTTPS или localhost');
  let canceled = false;
  let photoStream = null;
  const stop = () => {
    canceled = true;
    photoStream?.getTracks().forEach((track) => track.stop());
    photoStream = null;
    video.srcObject = null;
    relinquishCamera(stop);
  };
  if (!await claimCamera(stop)) throw new Error('Съёмка отменена');
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' }, audio: false });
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

export function photoToBlob(video) {
  const canvas = document.createElement('canvas');
  const scale = Math.min(1, 1800 / Math.max(video.videoWidth, video.videoHeight));
  canvas.width = Math.round(video.videoWidth * scale);
  canvas.height = Math.round(video.videoHeight * scale);
  if (!canvas.width || !canvas.height) throw new Error('Камера ещё не готова');
  canvas.getContext('2d').drawImage(video, 0, 0, canvas.width, canvas.height);
  return new Promise((resolve, reject) =>
    canvas.toBlob((blob) => blob ? resolve(blob) : reject(new Error('Не удалось сделать снимок')), 'image/jpeg', .9));
}
