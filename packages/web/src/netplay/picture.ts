/**
 * Browser side of stream play's PyroWave picture (T56): snapshots the host's
 * canvas, runs the codec in a worker, and paints a guest's frames as soon as
 * they are decoded. `stream.ts` decides when and to whom.
 */
import type { EncodedFrame } from "./pyrowave";
import type { PyroWaveRequest, PyroWaveResponse } from "./pyrowave-worker";
import type { StreamPicture } from "./stream";

/** Largest picture sent. Arcade games draw about this many pixels or fewer. */
const MAX_PIXELS = 100_000;

/** Whole-number shrink, so doubled arcade pixels map back to single ones. */
export function pictureSize(width: number, height: number): { width: number; height: number } {
  const divisor = Math.max(1, Math.ceil(Math.sqrt((width * height) / MAX_PIXELS)));
  return {
    width: Math.max(1, Math.floor(width / divisor)),
    height: Math.max(1, Math.floor(height / divisor)),
  };
}

export function createPicture(options: {
  /** Host: the canvas the game draws into. */
  source: () => HTMLCanvasElement | null;
  /** Guest: where to paint; `null` removes the painted picture. */
  paint: (image: ImageData | null) => void;
  now: () => number;
}): StreamPicture {
  let worker: Worker | null = null;
  let encoding: ((packets: Uint8Array[]) => void) | null = null;
  let decodingSince: number | null = null;
  let waiting: { frame: EncodedFrame; at: number } | null = null;
  let delayMs: number | null = null;

  function post(message: PyroWaveRequest, transfer: Transferable[]): void {
    if (!worker) {
      worker = new Worker(new URL("./pyrowave-worker.ts", import.meta.url), {
        type: "module",
      });
      worker.onmessage = ({ data }: MessageEvent<PyroWaveResponse>) => {
        if ("packets" in data) {
          const done = encoding;
          encoding = null;
          done?.(data.packets);
          return;
        }
        if (decodingSince === null) return; // hidden meanwhile
        options.paint(new ImageData(data.rgba, data.width, data.height));
        delayMs = options.now() - decodingSince;
        decodingSince = null;
        if (waiting) decode(waiting.frame, waiting.at);
      };
      worker.onerror = () => stop();
    }
    worker.postMessage(message, transfer);
  }

  function decode(frame: EncodedFrame, at: number): void {
    waiting = null;
    decodingSince = at;
    post({ frame }, [frame.blocks.buffer as ArrayBuffer]);
  }

  function stop(): void {
    worker?.terminate();
    worker = null;
    encoding = null;
    decodingSince = null;
    waiting = null;
    delayMs = null;
  }

  return {
    encode(maxBytes, done) {
      const canvas = options.source();
      if (!canvas || encoding || canvas.width === 0 || canvas.height === 0) return;
      const size = pictureSize(canvas.width, canvas.height);
      encoding = done;
      // Taken now, in the task that drew the frame: a WebGL canvas may be
      // cleared once the browser has shown it.
      createImageBitmap(canvas, {
        resizeWidth: size.width,
        resizeHeight: size.height,
        resizeQuality: "medium",
      }).then(
        (bitmap) => {
          if (encoding === done) post({ bitmap, maxBytes }, [bitmap]);
          else bitmap.close();
        },
        () => {
          if (encoding === done) encoding = null;
        },
      );
    },
    show(frame) {
      // Never queue: if decoding falls behind, only the newest frame matters.
      if (decodingSince === null) decode(frame, options.now());
      else waiting = { frame, at: options.now() };
    },
    delayMs: () => delayMs,
    stop() {
      stop();
      options.paint(null);
    },
  };
}
