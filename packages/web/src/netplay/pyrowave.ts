/**
 * PyroWave picture codec on the CPU (T56), for stream play's low-delay picture.
 *
 * PyroWave (https://github.com/Themaister/pyrowave, MIT, by Hans-Kristian
 * Arntzen) is the wavelet codec Steam Remote Play offers for wired networks.
 * Every frame is a still image, so nothing waits for another frame and a lost
 * packet only blurs one frame. This is an independent implementation of its
 * frozen v1 bitstream (`bitstream/bitstream.md` there), written for arcade-sized
 * pictures, where a CPU is fast enough and guests need no WebGPU.
 *
 * Pure: no DOM, no clock.
 */

const LEVELS = 5;
const ALIGNMENT = 1 << LEVELS;
const MIN_SIZE = 4 << LEVELS;
const HEADER_BYTES = 8;
/** Keeps a packet of several blocks inside one network packet. */
const PACKET_BYTES = 1100;

// CDF 9/7 lifting constants, as in JPEG 2000.
const ALPHA = -1.586134342059924;
const BETA = -0.052980118572961;
const GAMMA = 0.882911075530934;
const DELTA = 0.443506852043971;
const K = 1.230174104914001;

export type Chroma = "420" | "444";

interface Subband {
  component: number;
  level: number;
  band: number;
  width: number;
  height: number;
  blocksX: number;
  blocksY: number;
  firstBlock: number;
}

export interface Layout {
  width: number;
  height: number;
  chroma: Chroma;
  alignedWidth: number;
  alignedHeight: number;
  /** In the bitstream's block-index order. */
  subbands: Subband[];
  blockCount: number;
}

export function createLayout(width: number, height: number, chroma: Chroma): Layout {
  const align = (size: number): number =>
    Math.max(MIN_SIZE, (size + ALIGNMENT - 1) & ~(ALIGNMENT - 1));
  const alignedWidth = align(width);
  const alignedHeight = align(height);
  const subbands: Subband[] = [];
  let blockCount = 0;
  for (let level = LEVELS - 1; level >= 0; level--) {
    for (let component = 0; component < 3; component++) {
      if (level === 0 && component !== 0 && chroma === "420") continue;
      for (let band = level === LEVELS - 1 ? 0 : 1; band < 4; band++) {
        const w = alignedWidth >> (level + 1);
        const h = alignedHeight >> (level + 1);
        const blocksX = Math.ceil(w / 32);
        const blocksY = Math.ceil(h / 32);
        subbands.push({
          component,
          level,
          band,
          width: w,
          height: h,
          blocksX,
          blocksY,
          firstBlock: blockCount,
        });
        blockCount += blocksX * blocksY;
      }
    }
  }
  return { width, height, chroma, alignedWidth, alignedHeight, subbands, blockCount };
}

/** Coefficient storage: `[component][level][band]`; unused levels stay empty. */
type Coefficients = Float32Array[][][];

interface Planes {
  /** `low[component][level]`: input of that level's transform; 0 is the picture. */
  low: Float32Array[][];
  bands: Coefficients;
}

function topLevel(layout: Layout, component: number): number {
  return component !== 0 && layout.chroma === "420" ? 1 : 0;
}

function allocate(layout: Layout): Planes {
  const low: Float32Array[][] = [];
  const bands: Coefficients = [];
  for (let component = 0; component < 3; component++) {
    low.push([]);
    bands.push([]);
    for (let level = 0; level <= LEVELS; level++) {
      const used = level >= topLevel(layout, component);
      const size = (layout.alignedWidth >> level) * (layout.alignedHeight >> level);
      low[component]!.push(new Float32Array(used ? size : 0));
      if (level === LEVELS) continue;
      const band = (): Float32Array => new Float32Array(used ? size / 4 : 0);
      bands[component]!.push([new Float32Array(0), band(), band(), band()]);
    }
    // The deepest low-pass band is sent as band 0 of the deepest level.
    bands[component]![LEVELS - 1]![0] = low[component]![LEVELS]!;
  }
  return { low, bands };
}

/** `row[y] += factor * (row[y - 1] + row[y + 1])` for every other row. */
function liftRows(
  data: Float32Array,
  width: number,
  height: number,
  first: 0 | 1,
  factor: number,
): void {
  for (let y = first; y < height; y += 2) {
    const at = y * width;
    const above = (y === 0 ? 1 : y - 1) * width;
    const below = (y === height - 1 ? height - 2 : y + 1) * width;
    for (let x = 0; x < width; x++) {
      data[at + x]! += factor * (data[above + x]! + data[below + x]!);
    }
  }
}

/** One level of the forward transform. Overwrites `input`. */
function analyse(
  input: Float32Array,
  width: number,
  height: number,
  low: Float32Array,
  bands: Float32Array[],
): void {
  liftRows(input, width, height, 1, ALPHA);
  liftRows(input, width, height, 0, BETA);
  liftRows(input, width, height, 1, GAMMA);
  liftRows(input, width, height, 0, DELTA);
  const half = width >> 1;
  for (let y = 0; y < height; y++) {
    const odd = (y & 1) === 1;
    const left = odd ? bands[2]! : low;
    const right = odd ? bands[3]! : bands[1]!;
    const leftScale = odd ? 1 : 1 / (K * K);
    const rightScale = odd ? K * K : 1;
    // All four lifting steps in one sweep: a sample is final one pair later.
    let from = y * width;
    let to = (y >> 1) * half;
    let even = input[from]!;
    let next = input[from + 2]!;
    let high = input[from + 1]! + ALPHA * (even + next);
    let smooth = even + 2 * BETA * high;
    let lastDetail = 0;
    for (let i = 1; i < half; i++, to++) {
      from += 2;
      even = next;
      next = i === half - 1 ? even : input[from + 2]!;
      const newHigh = input[from + 1]! + ALPHA * (even + next);
      const newSmooth = even + BETA * (high + newHigh);
      const detail = high + GAMMA * (smooth + newSmooth);
      if (i === 1) lastDetail = detail;
      left[to] = (smooth + DELTA * (lastDetail + detail)) * leftScale;
      right[to] = detail * rightScale;
      high = newHigh;
      smooth = newSmooth;
      lastDetail = detail;
    }
    const detail = high + 2 * GAMMA * smooth;
    left[to] = (smooth + DELTA * (lastDetail + detail)) * leftScale;
    right[to] = detail * rightScale;
  }
}

/** One level of the inverse transform. */
function synthesise(
  output: Float32Array,
  width: number,
  height: number,
  low: Float32Array,
  bands: Float32Array[],
): void {
  const half = width >> 1;
  for (let y = 0; y < height; y++) {
    const odd = (y & 1) === 1;
    const left = odd ? bands[2]! : low;
    const right = odd ? bands[3]! : bands[1]!;
    const leftScale = odd ? 1 : K * K;
    const rightScale = odd ? 1 / (K * K) : 1;
    let from = (y >> 1) * half;
    let to = y * width;
    let detail = right[from]! * rightScale;
    let smooth = left[from]! * leftScale - 2 * DELTA * detail;
    let lastHigh = 0;
    let lastEven = 0;
    for (let i = 1; i < half; i++) {
      from += 1;
      const newDetail = right[from]! * rightScale;
      const newSmooth = left[from]! * leftScale - DELTA * (detail + newDetail);
      const high = detail - GAMMA * (smooth + newSmooth);
      const even = smooth - BETA * ((i === 1 ? high : lastHigh) + high);
      if (i > 1) {
        output[to + 1] = lastHigh - ALPHA * (lastEven + even);
        to += 2;
      }
      output[to] = even;
      lastHigh = high;
      lastEven = even;
      detail = newDetail;
      smooth = newSmooth;
    }
    const high = detail - 2 * GAMMA * smooth;
    const even = smooth - BETA * (lastHigh + high);
    output[to + 1] = lastHigh - ALPHA * (lastEven + even);
    output[to + 2] = even;
    output[to + 3] = high - 2 * ALPHA * even;
  }
  liftRows(output, width, height, 0, -DELTA);
  liftRows(output, width, height, 1, -GAMMA);
  liftRows(output, width, height, 0, -BETA);
  liftRows(output, width, height, 1, -ALPHA);
}

/** The step size a block's `quant_code` stands for. */
function stepOf(code: number): number {
  return ((8 + (code & 7)) / 8) * 2 ** (4 - (code >> 3));
}

/** Step sizes ordered fine to coarse, eight per octave, as `quant_code`s. */
const FINEST_OCTAVE = 14;
const STEP_COUNT = 8 * (FINEST_OCTAVE + 1);
function codeAt(index: number): number {
  return ((FINEST_OCTAVE - (index >> 3)) << 3) | (index & 7);
}

/** 8x8 scale code whose factor is exactly 1: `6 / 8 + 0.25`. */
const UNIT_SCALE = 6 << 4;

/**
 * How much finer than the frame's step each band is quantised, in eighths of an
 * octave: `8 * log2` of how strongly one coefficient shows in the picture (the
 * L2 norm of its basis function). Equal steps would waste bits on fine detail.
 */
const FINENESS: readonly (readonly number[])[] = [
  [8, 0, 0, -8],
  [16, 8, 8, 0],
  [25, 17, 17, 8],
  [33, 25, 25, 17],
  [41, 33, 33, 25],
];

/** Below this the picture is as good as 8-bit colour can show. */
const FINEST_INDEX = 8 * 3;

export interface Encoder {
  /**
   * Encode one RGBA picture into packets that together never exceed
   * `maxBytes` (unless even the coarsest step does). Each packet starts with a
   * start-of-frame header, so any packet can arrive first or get lost.
   */
  encode(rgba: Uint8Array | Uint8ClampedArray, maxBytes: number): Uint8Array[];
}

export function createEncoder(width: number, height: number, chroma: Chroma): Encoder {
  const layout = createLayout(width, height, chroma);
  const { alignedWidth, alignedHeight } = layout;
  const planes = allocate(layout);
  /** Largest magnitude of each 4x2 group, 128 per 32x32 block. */
  const peaks = new Float32Array(layout.blockCount * 128);
  let sequence = 0;
  let index = FINEST_INDEX;

  function loadPicture(rgba: Uint8Array | Uint8ClampedArray): void {
    const luma = planes.low[0]![0]!;
    const half = chroma === "420";
    const cb = planes.low[1]![half ? 1 : 0]!;
    const cr = planes.low[2]![half ? 1 : 0]!;
    if (half) {
      cb.fill(0);
      cr.fill(0);
    }
    const chromaWidth = half ? alignedWidth >> 1 : alignedWidth;
    const weight = half ? 0.25 : 1;
    for (let y = 0; y < alignedHeight; y++) {
      const source = Math.min(y, height - 1) * width;
      const to = y * alignedWidth;
      const chromaRow = (half ? y >> 1 : y) * chromaWidth;
      for (let x = 0; x < alignedWidth; x++) {
        const at = 4 * (source + (x < width ? x : width - 1));
        const r = rgba[at]! / 255;
        const g = rgba[at + 1]! / 255;
        const b = rgba[at + 2]! / 255;
        const value = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        luma[to + x] = value - 0.5;
        const c = chromaRow + (half ? x >> 1 : x);
        const blue = ((b - value) / 1.8556) * weight;
        const red = ((r - value) / 1.5748) * weight;
        if (half) {
          cb[c]! += blue;
          cr[c]! += red;
        } else {
          cb[c] = blue;
          cr[c] = red;
        }
      }
    }
  }

  function transform(): void {
    for (let component = 0; component < 3; component++) {
      const low = planes.low[component]!;
      for (let level = topLevel(layout, component); level < LEVELS; level++) {
        analyse(
          low[level]!,
          alignedWidth >> level,
          alignedHeight >> level,
          low[level + 1]!,
          planes.bands[component]![level]!,
        );
      }
    }
  }

  function findPeaks(): void {
    peaks.fill(0);
    for (const band of layout.subbands) {
      const data = planes.bands[band.component]![band.level]![band.band]!;
      for (let y = 0; y < band.height; y++) {
        const at = y * band.width;
        const blockRow = band.firstBlock + (y >> 5) * band.blocksX;
        // 8x8 blocks are row-major; their 4x2 groups are column-major.
        const inBlock = ((y >> 3) & 3) * 32 + ((y >> 1) & 3);
        for (let x = 0; x < band.width; x += 4) {
          let peak = 0;
          for (let i = 0; i < 4; i++) {
            const value = Math.abs(data[at + x + i]!);
            if (value > peak) peak = value;
          }
          const slot =
            (blockRow + (x >> 5)) * 128 + inBlock + ((x >> 3) & 3) * 8 + ((x >> 2) & 1) * 4;
          if (peak > peaks[slot]!) peaks[slot] = peak;
        }
      }
    }
  }

  function bandCode(band: Subband, at: number): number {
    const index = at - FINENESS[band.level]![band.band]!;
    return codeAt(Math.max(0, Math.min(STEP_COUNT - 1, index)));
  }

  /** Upper bound of the frame's block bytes at one step; signs count in full. */
  function cost(at: number): number {
    let bytes = 0;
    for (const band of layout.subbands) {
      const scale = 1 / stepOf(bandCode(band, at));
      const end = (band.firstBlock + band.blocksX * band.blocksY) * 128;
      for (let block = band.firstBlock * 128; block < end; block += 128) {
        let size = 0;
        for (let group = block; group < block + 128; group += 8) {
          let most = 0;
          for (let i = group; i < group + 8; i++) {
            if (peaks[i]! > most) most = peaks[i]!;
          }
          const top = 32 - Math.clz32(most * scale);
          if (top === 0) continue;
          const base = top > 3 ? top - 3 : 0;
          size += 3;
          for (let i = group; i < group + 8; i++) {
            const bits = 32 - Math.clz32(peaks[i]! * scale);
            size += (bits > base ? bits : base) + (bits > 0 ? 1 : 0);
          }
        }
        if (size > 0) bytes += HEADER_BYTES + ((size + 3) & ~3);
      }
    }
    return bytes;
  }

  /** The finest step that fits, searched outwards from the last frame's. */
  function chooseStep(budget: number): void {
    let fits = cost(index) <= budget;
    while (fits && index > FINEST_INDEX) {
      if (cost(index - 1) > budget) return;
      index -= 1;
    }
    while (!fits && index < STEP_COUNT - 1) {
      index += 1;
      fits = cost(index) <= budget;
    }
  }

  const magnitudes = new Int32Array(8);
  const signs = new Uint8Array(128);
  /** Large enough for any block: 1024 coefficients of at most 18 bits. */
  const scratch = new Uint8Array(4096);

  /** Write one 32x32 block; returns its bytes, or 0 when all of it is zero. */
  function writeBlock(band: Subband, blockX: number, blockY: number, code: number): number {
    const data = planes.bands[band.component]![band.level]![band.band]!;
    const blockIndex = band.firstBlock + blockY * band.blocksX + blockX;
    const scale = 1 / stepOf(code);
    let ballot = 0;
    let count = 0;
    const tops = blockIndex * 128;
    for (let i = 0; i < 16; i++) {
      let most = 0;
      for (let j = 0; j < 8; j++) most = Math.max(most, peaks[tops + i * 8 + j]!);
      if (Math.floor(most * scale) > 0) {
        ballot |= 1 << i;
        count += 1;
      }
    }
    if (count === 0) return 0;
    let at = HEADER_BYTES + 3 * count;
    let signCount = 0;
    signs.fill(0);
    for (let i = 0, compact = 0; i < 16; i++) {
      if (((ballot >> i) & 1) === 0) continue;
      const group = tops + i * 8;
      let top = 0;
      for (let j = 0; j < 8; j++) {
        top = Math.max(top, 32 - Math.clz32(peaks[group + j]! * scale));
      }
      const base = top > 3 ? top - 3 : 0;
      let codeWord = 0;
      const left = blockX * 32 + (i & 3) * 8;
      const upper = blockY * 32 + (i >> 2) * 8;
      for (let j = 0; j < 8; j++) {
        const bits = Math.max(base, 32 - Math.clz32(peaks[group + j]! * scale));
        codeWord |= (bits - base) << (2 * j);
        if (bits === 0) continue;
        const x0 = left + (j >> 2) * 4;
        const y0 = upper + (j & 3) * 2;
        for (let p = 0; p < 8; p++) {
          const x = x0 + (p >> 1);
          const y = y0 + (p & 1);
          const inside = x < band.width && y < band.height;
          const value = inside ? data[y * band.width + x]! : 0;
          const magnitude = Math.floor(Math.abs(value) * scale);
          magnitudes[p] = magnitude;
          if (magnitude === 0) continue;
          if (value < 0) signs[signCount >> 3]! |= 1 << (signCount & 7);
          signCount += 1;
        }
        for (let plane = bits - 1; plane >= 0; plane--) {
          let byte = 0;
          for (let p = 0; p < 8; p++) byte |= ((magnitudes[p]! >> plane) & 1) << p;
          scratch[at++] = byte;
        }
      }
      scratch[HEADER_BYTES + 2 * compact] = codeWord & 0xff;
      scratch[HEADER_BYTES + 2 * compact + 1] = codeWord >> 8;
      scratch[HEADER_BYTES + 2 * count + compact] = UNIT_SCALE | base;
      compact += 1;
    }
    for (let i = 0; i < (signCount + 7) >> 3; i++) scratch[at++] = signs[i]!;
    while ((at & 3) !== 0) scratch[at++] = 0;
    const words = at >> 2;
    scratch[0] = ballot & 0xff;
    scratch[1] = ballot >> 8;
    scratch[2] = words & 0xff;
    scratch[3] = (words >> 8) | (sequence << 4);
    scratch[4] = code;
    scratch[5] = blockIndex & 0xff;
    scratch[6] = (blockIndex >> 8) & 0xff;
    scratch[7] = blockIndex >> 16;
    return at;
  }

  function writeFrameHeader(packet: Uint8Array, totalBlocks: number): void {
    const view = new DataView(packet.buffer, packet.byteOffset);
    view.setUint32(
      0,
      ((width - 1) | ((height - 1) << 14) | (sequence << 28) | (1 << 31)) >>> 0,
      true,
    );
    // sRGB / BT.709 matrix, full range, centred chroma: all remaining fields 0.
    view.setUint32(4, totalBlocks | (chroma === "444" ? 1 << 26 : 0), true);
  }

  return {
    encode(rgba, maxBytes) {
      loadPicture(rgba);
      transform();
      findPeaks();
      // A packet closes when the next block does not fit, so besides its own
      // header each may stay part empty; headers are all that adds bytes.
      const packetsAtMost = Math.ceil(maxBytes / (PACKET_BYTES / 2)) + 1;
      chooseStep(maxBytes - packetsAtMost * HEADER_BYTES);

      const packets: Uint8Array[] = [];
      let packet = new Uint8Array(PACKET_BYTES);
      let used = HEADER_BYTES;
      let blocks = 0;
      const flush = (): void => {
        packets.push(packet.subarray(0, used));
        packet = new Uint8Array(PACKET_BYTES);
        used = HEADER_BYTES;
      };
      for (const band of layout.subbands) {
        const code = bandCode(band, index);
        for (let y = 0; y < band.blocksY; y++) {
          for (let x = 0; x < band.blocksX; x++) {
            const size = writeBlock(band, x, y, code);
            if (size === 0) continue;
            blocks += 1;
            if (used > HEADER_BYTES && used + size > PACKET_BYTES) flush();
            if (used + size > packet.length) packet = new Uint8Array(used + size);
            packet.set(scratch.subarray(0, size), used);
            used += size;
          }
        }
      }
      flush();
      for (const each of packets) writeFrameHeader(each, blocks);
      sequence = (sequence + 1) & 7;
      return packets;
    },
  };
}

/** The blocks of one frame, ready to decode. */
export interface EncodedFrame {
  width: number;
  height: number;
  chroma: Chroma;
  /** Whole blocks back to back, without start-of-frame headers. */
  blocks: Uint8Array;
}

export interface Assembler {
  /** Add one packet; returns the frame it completes, or a frame worth showing. */
  push(packet: Uint8Array): EncodedFrame | null;
}

/** Show a frame with lost packets only when this share of it arrived. */
const MIN_ARRIVED = 0.8;
/** Refuse pictures larger than the encoder ever sends: the peer is untrusted. */
const MAX_PIXELS = 1920 * 1088;

/**
 * Collects packets into frames. Packets may be lost, repeated or reordered. A
 * frame that is still incomplete when the next one starts is shown if most of
 * it arrived (missing detail reads as blur), and skipped otherwise.
 */
export function createAssembler(): Assembler {
  let current: {
    sequence: number;
    total: number;
    width: number;
    height: number;
    chroma: Chroma;
    seen: Set<number>;
    parts: Uint8Array[];
    bytes: number;
    done: boolean;
  } | null = null;

  function take(): EncodedFrame | null {
    if (!current || current.done) return null;
    current.done = true;
    const blocks = new Uint8Array(current.bytes);
    let at = 0;
    for (const part of current.parts) {
      blocks.set(part, at);
      at += part.length;
    }
    const { width, height, chroma } = current;
    return { width, height, chroma, blocks };
  }

  return {
    push(packet) {
      if (packet.length < HEADER_BYTES || (packet.length & 3) !== 0) return null;
      const view = new DataView(packet.buffer, packet.byteOffset, packet.length);
      const first = view.getUint32(0, true);
      const second = view.getUint32(4, true);
      // Our sender starts every packet with a start-of-frame header.
      if (first >>> 31 !== 1 || ((second >>> 24) & 3) !== 0) return null;
      const width = (first & 0x3fff) + 1;
      const height = ((first >>> 14) & 0x3fff) + 1;
      const chroma: Chroma = ((second >>> 26) & 1) === 1 ? "444" : "420";
      if (width * height > MAX_PIXELS) return null;
      if (chroma === "420" && ((width | height) & 1) === 1) return null;
      const sequence = (first >>> 28) & 7;

      let partial: EncodedFrame | null = null;
      const ahead = current ? (sequence - current.sequence) & 7 : 1;
      if (ahead > 3) return null; // left over from an older frame
      if (!current || ahead !== 0) {
        if (current && current.seen.size >= current.total * MIN_ARRIVED) partial = take();
        current = {
          sequence,
          total: second & 0xffffff,
          width,
          height,
          chroma,
          seen: new Set(),
          parts: [],
          bytes: 0,
          done: false,
        };
      }
      for (let at = HEADER_BYTES; at + HEADER_BYTES <= packet.length; ) {
        const size = (view.getUint16(at + 2, true) & 0xfff) * 4;
        if (size < HEADER_BYTES || at + size > packet.length) break;
        const blockIndex = view.getUint32(at + 4, true) >>> 8;
        if (!current.seen.has(blockIndex)) {
          current.seen.add(blockIndex);
          current.parts.push(packet.subarray(at, at + size));
          current.bytes += size;
        }
        at += size;
      }
      return current.seen.size >= current.total ? (take() ?? partial) : partial;
    },
  };
}

export interface Decoder {
  /** Decode one frame to RGBA. The buffer is freshly allocated. */
  decode(frame: EncodedFrame): Uint8ClampedArray<ArrayBuffer>;
}

export function createDecoder(): Decoder {
  let layout: Layout | null = null;
  let planes: Planes | null = null;
  /** Block index to its band, so blocks can come in any order. */
  let owners: Subband[] = [];
  const magnitudes = new Int32Array(8);

  function prepare(frame: EncodedFrame): { layout: Layout; planes: Planes } {
    if (
      !layout ||
      !planes ||
      layout.width !== frame.width ||
      layout.height !== frame.height ||
      layout.chroma !== frame.chroma
    ) {
      layout = createLayout(frame.width, frame.height, frame.chroma);
      planes = allocate(layout);
      owners = [];
      for (const band of layout.subbands) {
        for (let i = 0; i < band.blocksX * band.blocksY; i++) owners.push(band);
      }
    }
    for (const band of layout.subbands) {
      planes.bands[band.component]![band.level]![band.band]!.fill(0);
    }
    return { layout, planes };
  }

  function readBlock(bytes: Uint8Array, start: number, end: number, target: Planes): void {
    const blockIndex =
      bytes[start + 5]! | (bytes[start + 6]! << 8) | (bytes[start + 7]! << 16);
    const band = owners[blockIndex];
    if (!band) return;
    const data = target.bands[band.component]![band.level]![band.band]!;
    const blockAt = blockIndex - band.firstBlock;
    const originX = (blockAt % band.blocksX) * 32;
    const originY = Math.floor(blockAt / band.blocksX) * 32;
    const step = stepOf(bytes[start + 4]!);
    const ballot = bytes[start]! | (bytes[start + 1]! << 8);
    let count = 0;
    for (let i = 0; i < 16; i++) count += (ballot >> i) & 1;
    const codeWords = start + HEADER_BYTES;
    const scales = codeWords + 2 * count;
    let at = scales + count;
    if (at > end) return;
    // Signs follow all magnitudes, so their start needs every group's size.
    let signAt = at;
    for (let i = 0; i < count; i++) {
      const word = bytes[codeWords + 2 * i]! | (bytes[codeWords + 2 * i + 1]! << 8);
      signAt += 8 * (bytes[scales + i]! & 15);
      for (let j = 0; j < 8; j++) signAt += (word >> (2 * j)) & 3;
    }
    if (signAt > end) return;
    let signBit = signAt * 8;
    for (let i = 0, compact = 0; i < 16; i++) {
      if (((ballot >> i) & 1) === 0) continue;
      const word = bytes[codeWords + 2 * compact]! | (bytes[codeWords + 2 * compact + 1]! << 8);
      const scaleCode = bytes[scales + compact]!;
      compact += 1;
      const base = scaleCode & 15;
      const scale = step * ((scaleCode >> 4) / 8 + 0.25);
      const left = originX + (i & 3) * 8;
      const upper = originY + (i >> 2) * 8;
      for (let j = 0; j < 8; j++) {
        const bits = base + ((word >> (2 * j)) & 3);
        if (bits === 0) continue;
        magnitudes.fill(0);
        for (let plane = 0; plane < bits; plane++) {
          const byte = bytes[at++]!;
          for (let p = 0; p < 8; p++) {
            magnitudes[p] = (magnitudes[p]! << 1) | ((byte >> p) & 1);
          }
        }
        const x0 = left + (j >> 2) * 4;
        const y0 = upper + (j & 3) * 2;
        for (let p = 0; p < 8; p++) {
          const magnitude = magnitudes[p]!;
          if (magnitude === 0) continue;
          const negative = ((bytes[signBit >> 3]! >> (signBit & 7)) & 1) === 1;
          signBit += 1;
          const x = x0 + (p >> 1);
          const y = y0 + (p & 1);
          if (x >= band.width || y >= band.height) continue;
          const value = (magnitude + 0.5) * scale;
          data[y * band.width + x] = negative ? -value : value;
        }
      }
    }
  }

  function toRgba(source: Planes, shape: Layout): Uint8ClampedArray<ArrayBuffer> {
    const { width, height, alignedWidth } = shape;
    const half = shape.chroma === "420";
    const luma = source.low[0]![0]!;
    const cb = source.low[1]![half ? 1 : 0]!;
    const cr = source.low[2]![half ? 1 : 0]!;
    const out = new Uint8ClampedArray(width * height * 4);
    const chromaWidth = half ? width >> 1 : width;
    const chromaHeight = half ? height >> 1 : height;
    const stride = half ? alignedWidth >> 1 : alignedWidth;
    for (const plane of [cb, cr]) {
      for (let i = 0; i < plane.length; i++) {
        const value = plane[i]!;
        if (value > 0.5) plane[i] = 0.5;
        else if (value < -0.5) plane[i] = -0.5;
      }
    }
    const blue = new Float32Array(width);
    const red = new Float32Array(width);
    for (let y = 0, to = 0; y < height; y++) {
      if (half) {
        // Chroma samples sit between pixel pairs: blend 3:1 with the nearest.
        const near = (y >> 1) * stride;
        const other = (y & 1) === 1 ? (y >> 1) + 1 : (y >> 1) - 1;
        const far = Math.max(0, Math.min(chromaHeight - 1, other)) * stride;
        for (let x = 0; x < width; x++) {
          const c = x >> 1;
          const side = (x & 1) === 1 ? c + 1 : c - 1;
          const d = side < 0 ? 0 : side >= chromaWidth ? chromaWidth - 1 : side;
          blue[x] =
            (9 * cb[near + c]! + 3 * (cb[near + d]! + cb[far + c]!) + cb[far + d]!) / 16;
          red[x] =
            (9 * cr[near + c]! + 3 * (cr[near + d]! + cr[far + c]!) + cr[far + d]!) / 16;
        }
      } else {
        for (let x = 0, at = y * stride; x < width; x++) {
          blue[x] = cb[at + x]!;
          red[x] = cr[at + x]!;
        }
      }
      for (let x = 0, at = y * alignedWidth; x < width; x++, to += 4) {
        // The format clamps each plane to its range before colour conversion.
        const value = Math.max(0, Math.min(1, luma[at + x]! + 0.5));
        const b = blue[x]!;
        const r = red[x]!;
        out[to] = 255 * (value + 1.5748 * r);
        out[to + 1] = 255 * (value - 0.187324 * b - 0.468124 * r);
        out[to + 2] = 255 * (value + 1.8556 * b);
        out[to + 3] = 255;
      }
    }
    return out;
  }

  return {
    decode(frame) {
      const ready = prepare(frame);
      const { blocks } = frame;
      for (let at = 0; at + HEADER_BYTES <= blocks.length; ) {
        const size = ((blocks[at + 2]! | (blocks[at + 3]! << 8)) & 0xfff) * 4;
        if (size < HEADER_BYTES || at + size > blocks.length) break;
        readBlock(blocks, at, at + size, ready.planes);
        at += size;
      }
      for (let component = 0; component < 3; component++) {
        const low = ready.planes.low[component]!;
        for (let level = LEVELS - 1; level >= topLevel(ready.layout, component); level--) {
          synthesise(
            low[level]!,
            ready.layout.alignedWidth >> level,
            ready.layout.alignedHeight >> level,
            low[level + 1]!,
            ready.planes.bands[component]![level]!,
          );
        }
      }
      return toRgba(ready.planes, ready.layout);
    },
  };
}
