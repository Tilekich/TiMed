let currentRelease = null;

export async function claimCamera(release) {
  if (currentRelease) await currentRelease();
  currentRelease = release;
}

export function relinquishCamera(release) {
  if (currentRelease === release) currentRelease = null;
}

let photoStream = null;
export async function capturePhoto(video) {
  if (!navigator.mediaDevices?.getUserMedia) throw new Error('Камера требует HTTPS или localhost');
  let canceled = false;
  const stop = () => {
    canceled = true;
    photoStream?.getTracks().forEach((track) => track.stop());
    photoStream = null;
    video.srcObject = null;
    relinquishCamera(stop);
  };
  await claimCamera(stop);
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' }, audio: false });
    if (canceled) {
      stream.getTracks().forEach((track) => track.stop());
      throw new Error('Съёмка отменена');
    }
    photoStream = stream;
    video.srcObject = photoStream;
    await video.play();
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
