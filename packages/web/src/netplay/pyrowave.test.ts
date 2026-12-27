import { describe, expect, it } from "vitest";
import {
  createAssembler,
  createDecoder,
  createEncoder,
  createLayout,
  type Chroma,
  type EncodedFrame,
} from "./pyrowave";

/** Sprites with hard edges over a gradient, like an arcade frame. */
function picture(width: number, height: number, shift = 0): Uint8ClampedArray {
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const sprite = ((x + shift) >> 4) % 3 === 0 && (y >> 4) % 2 === 0;
      rgba.set(sprite ? [255, 160, 40, 255] : [20, y & 255, 120, 255], (y * width + x) * 4);
    }
  }
  return rgba;
}

function assemble(packets: Uint8Array[]): EncodedFrame | null {
  const assembler = createAssembler();
  let frame: EncodedFrame | null = null;
  for (const packet of packets) frame = assembler.push(packet) ?? frame;
  return frame;
}

function meanError(a: Uint8ClampedArray, b: Uint8ClampedArray): number {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += Math.abs(a[i]! - b[i]!);
  return sum / a.length;
}

const size = (packets: Uint8Array[]): number => packets.reduce((n, p) => n + p.length, 0);

describe("PyroWave codec", () => {
  it.each<[number, number, Chroma, number]>([
    [320, 224, "444", 2],
    [224, 288, "444", 2],
    // Smaller than the format's minimum and not a multiple of 32.
    [70, 50, "444", 2],
    [320, 240, "420", 6],
  ])("returns a %ix%i %s picture nearly unchanged", (width, height, chroma, limit) => {
    const source = picture(width, height);
    const packets = createEncoder(width, height, chroma).encode(source, 1_000_000);
    const frame = assemble(packets)!;
    expect(frame).toMatchObject({ width, height, chroma });
    expect(meanError(source, createDecoder().decode(frame))).toBeLessThan(limit);
  });

  it("never exceeds the byte limit, and recovers quality when it rises", () => {
    const encoder = createEncoder(320, 224, "444");
    const errors = [40_000, 5_000, 40_000].map((limit) => {
      const source = picture(320, 224);
      const packets = encoder.encode(source, limit);
      expect(size(packets)).toBeLessThanOrEqual(limit);
      return meanError(source, createDecoder().decode(assemble(packets)!));
    });
    expect(errors[1]).toBeGreaterThan(errors[0]!);
    expect(errors[2]).toBeCloseTo(errors[0]!, 5);
  });

  it("follows the published block numbering", () => {
    // 1080p 4:2:0 by the loop in bitstream.md: 1920x1088 aligned.
    const layout = createLayout(1920, 1080, "420");
    expect([layout.alignedWidth, layout.alignedHeight]).toEqual([1920, 1088]);
    const deepest = layout.subbands.slice(0, 4);
    expect(deepest.map((band) => [band.component, band.band, band.firstBlock])).toEqual([
      [0, 0, 0],
      [0, 1, 4],
      [0, 2, 8],
      [0, 3, 12],
    ]);
    expect(layout.subbands.at(-1)).toMatchObject({ component: 0, level: 0, band: 3 });
  });
});

describe("createAssembler", () => {
  const encoder = createEncoder(320, 224, "444");
  const frames = [0, 1, 2].map((shift) => encoder.encode(picture(320, 224, shift), 40_000));

  it("accepts packets in any order, and repeated ones", () => {
    const shuffled = [...frames[0]!].reverse();
    expect(assemble([shuffled[0]!, ...shuffled])?.blocks.length).toBe(
      assemble(frames[0]!)!.blocks.length,
    );
  });

  it("shows a frame with little loss once the next begins", () => {
    const assembler = createAssembler();
    const [first, second] = frames as [Uint8Array[], Uint8Array[]];
    for (const packet of first.slice(0, -1)) expect(assembler.push(packet)).toBeNull();
    expect(assembler.push(second[0]!)).toMatchObject({ width: 320 });
    // The missing packet is late now; it must not disturb the newer frame.
    expect(assembler.push(first.at(-1)!)).toBeNull();
  });

  it("skips a frame that mostly got lost", () => {
    const assembler = createAssembler();
    expect(assembler.push(frames[0]![0]!)).toBeNull();
    expect(assembler.push(frames[1]![0]!)).toBeNull();
  });

  it("survives garbage from the network", () => {
    const assembler = createAssembler();
    const decoder = createDecoder();
    let seed = 1;
    const random = (): number => (seed = (seed * 48271) % 2147483647);
    for (let i = 0; i < 300; i++) {
      const packet = frames[i % 3]![0]!.slice();
      for (let j = 0; j < 20; j++) packet[8 + (random() % (packet.length - 8))] = random() & 255;
      const frame = assembler.push(packet);
      if (frame) decoder.decode(frame);
      decoder.decode({ width: 320, height: 224, chroma: "444", blocks: packet.slice(8) });
    }
    expect(assembler.push(new Uint8Array(3))).toBeNull();
    expect(assembler.push(new Uint8Array(16))).toBeNull();
  });
});
