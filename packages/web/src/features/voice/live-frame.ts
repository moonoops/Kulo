const JPEG_PREFIX = "data:image/jpeg;base64,";
const MAX_BYTES = 256 * 1024;
const IMAGE_CAPTURE_TIMEOUT_MS = 1500;

type ImageCaptureLike = {
  grabFrame?: () => Promise<ImageBitmap>;
};
type ImageCaptureCtor = new (track: MediaStreamTrack) => ImageCaptureLike;

export function usableShare(stream: MediaStream) {
  const track = stream.getVideoTracks()[0];
  return !!track && track.enabled && !track.muted && track.readyState === "live";
}

function getImageCaptureCtor(): ImageCaptureCtor | undefined {
  const winCtor = typeof window !== "undefined" ? (window as unknown as { ImageCapture?: unknown }).ImageCapture : undefined;
  if (typeof winCtor === "function") return winCtor as ImageCaptureCtor;
  const globalCtor = (globalThis as { ImageCapture?: unknown }).ImageCapture;
  if (typeof globalCtor === "function") return globalCtor as ImageCaptureCtor;
  return undefined;
}

function encodeSourceToJpeg(source: CanvasImageSource, width: number, height: number): string | undefined {
  if (!width || !height) return;
  const scale = Math.min(1, 1280 / Math.max(width, height));
  const canvas = window.document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(width * scale));
  canvas.height = Math.max(1, Math.round(height * scale));
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
  for (const quality of [0.85, 0.65, 0.45, 0.28]) {
    const data = canvas.toDataURL("image/jpeg", quality);
    if (!data.startsWith(JPEG_PREFIX)) return;
    const jpeg = data.slice(JPEG_PREFIX.length);
    if (jpeg.length && jpeg.length <= Math.ceil(MAX_BYTES / 3) * 4 && atob(jpeg).length <= MAX_BYTES) return jpeg;
  }
}

async function grabBitmap(Ctor: ImageCaptureCtor, track: MediaStreamTrack, signal: AbortSignal): Promise<ImageBitmap | undefined> {
  let grabPromise: Promise<ImageBitmap>;
  try {
    const capture = new Ctor(track);
    if (typeof capture.grabFrame !== "function") return undefined;
    grabPromise = Promise.resolve(capture.grabFrame());
  } catch {
    return undefined;
  }
  let finished = false;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const guarded = grabPromise.then(
    (bitmap) => {
      if (finished) {
        bitmap?.close?.();
        return undefined;
      }
      finished = true;
      return bitmap;
    },
    () => undefined,
  );
  try {
    return await Promise.race([
      guarded,
      new Promise<undefined>((resolve) => {
        const cancel = () => {
          finished = true;
          resolve(undefined);
        };
        if (signal.aborted) {
          cancel();
          return;
        }
        timeout = setTimeout(cancel, IMAGE_CAPTURE_TIMEOUT_MS);
        onAbort = cancel;
        signal.addEventListener("abort", cancel, { once: true });
      }),
    ]);
  } finally {
    finished = true;
    clearTimeout(timeout);
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

/** One local snapshot. Re-encode the same pixels if necessary, never resample the live track. */
export async function captureLiveFrame(stream: MediaStream, signal: AbortSignal): Promise<string | undefined> {
  if (signal.aborted || !usableShare(stream)) return;
  const ImageCaptureCtor = getImageCaptureCtor();
  if (ImageCaptureCtor) {
    const track = stream.getVideoTracks()[0];
    if (!track) return;
    const bitmap = await grabBitmap(ImageCaptureCtor, track, signal);
    if (bitmap) {
      let encoded = false;
      try {
        if (signal.aborted || !usableShare(stream)) return;
        if (bitmap.width > 0 && bitmap.height > 0) {
          const jpeg = encodeSourceToJpeg(bitmap, bitmap.width, bitmap.height);
          encoded = true;
          return jpeg;
        }
      } catch {
        // Fall back to the <video> capture path if drawing the ImageBitmap fails.
      } finally {
        bitmap.close?.();
      }
      if (encoded) return;
    }
    if (signal.aborted || !usableShare(stream)) return;
  }
  const video = window.document.createElement("video");
  video.muted = true;
  video.playsInline = true;
  video.disableRemotePlayback = true;
  video.disablePictureInPicture = true;
  video.srcObject = stream;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const discard = () => { video.pause(); video.srcObject = null; };
  try {
    const playing = await Promise.race([
      video.play().then(() => true, () => false),
      new Promise<boolean>((resolve) => {
        const stop = () => resolve(false);
        timeout = setTimeout(stop, 3000);
        onAbort = () => { discard(); stop(); };
        signal.addEventListener("abort", onAbort, { once: true });
      }),
    ]);
    if (!playing || signal.aborted || !video.srcObject || !usableShare(stream) || !video.videoWidth || !video.videoHeight) return;
    return encodeSourceToJpeg(video, video.videoWidth, video.videoHeight);
  } finally {
    clearTimeout(timeout);
    if (onAbort) signal.removeEventListener("abort", onAbort);
    discard();
  }
}
