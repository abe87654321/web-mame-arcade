/**
 * Runs the PyroWave codec off the main thread (T56): the host encodes canvas
 * snapshots, a guest decodes frames. One instance does one of the two.
 */
import {
  createDecoder,
  createEncoder,
  type EncodedFrame,
  type Encoder,
} from "./pyrowave";

export type PyroWaveRequest =
  | { bitmap: ImageBitmap; maxBytes: number }
  | { frame: EncodedFrame };

export type PyroWaveResponse =
  | { packets: Uint8Array[] }
  | { width: number; height: number; rgba: Uint8ClampedArray<ArrayBuffer> };

const worker = self as unknown as {
  onmessage: (event: MessageEvent<PyroWaveRequest>) => void;
  postMessage(message: PyroWaveResponse, transfer: Transferable[]): void;
};

let encoder: Encoder | null = null;
let surface: OffscreenCanvasRenderingContext2D | null = null;
const decoder = createDecoder();

function encode(bitmap: ImageBitmap, maxBytes: number): Uint8Array[] {
  const { width, height } = bitmap;
  if (!encoder || surface?.canvas.width !== width || surface.canvas.height !== height) {
    // Arcade pixels are few and saturated, so colour keeps full resolution.
    encoder = createEncoder(width, height, "444");
    surface = new OffscreenCanvas(width, height).getContext("2d", {
      willReadFrequently: true,
      alpha: false,
    });
  }
  if (!surface) return [];
  surface.drawImage(bitmap, 0, 0);
  bitmap.close();
  return encoder.encode(surface.getImageData(0, 0, width, height).data, maxBytes);
}

worker.onmessage = ({ data }) => {
  if ("bitmap" in data) {
    const packets = encode(data.bitmap, data.maxBytes);
    worker.postMessage(
      { packets },
      packets.map((packet) => packet.buffer as ArrayBuffer),
    );
    return;
  }
  const { width, height } = data.frame;
  const rgba = decoder.decode(data.frame);
  worker.postMessage({ width, height, rgba }, [rgba.buffer]);
};
