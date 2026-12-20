const JPEG_PREFIX = "data:image/jpeg;base64,";
const MAX_BYTES = 256 * 1024;

export function usableShare(stream: MediaStream) {
  const track = stream.getVideoTracks()[0];
  return !!track && track.enabled && !track.muted && track.readyState === "live";
}

/** One local snapshot. Re-encode the same pixels if necessary, never resample the live track. */
export async function captureLiveFrame(stream: MediaStream, signal: AbortSignal): Promise<string | undefined> {
  if (signal.aborted || !usableShare(stream)) return;
  const video = window.document.createElement("video");
  video.muted = true;
  video.playsInline = true;
  video.disableRemotePlayback = true;
  video.disablePictureInPicture = true;
  video.srcObject = stream;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const discard = () => { video.pause(); video.srcObject = null; };
  signal.addEventListener("abort", discard, { once: true });
  try {
    const playing = await Promise.race([
      video.play().then(() => true),
      new Promise<boolean>((resolve) => { timeout = setTimeout(() => resolve(false), 3000); }),
    ]);
    if (!playing || signal.aborted || !video.srcObject || !usableShare(stream) || !video.videoWidth || !video.videoHeight) return;
    const scale = Math.min(1, 1280 / Math.max(video.videoWidth, video.videoHeight));
    const canvas = window.document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
    canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
    for (const quality of [0.85, 0.65, 0.45, 0.28]) {
      const data = canvas.toDataURL("image/jpeg", quality);
      if (!data.startsWith(JPEG_PREFIX)) return;
      const jpeg = data.slice(JPEG_PREFIX.length);
      if (jpeg.length && jpeg.length <= Math.ceil(MAX_BYTES / 3) * 4 && atob(jpeg).length <= MAX_BYTES) return jpeg;
    }
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener("abort", discard);
    discard();
  }
}
