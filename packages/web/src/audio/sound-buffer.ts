/**
 * Holds the game's sound between the emulator, which makes it in uneven lumps
 * (a late animation frame, a wait for the other player, a slow moment), and the
 * sound card, which takes it at a steady rate.
 *
 * It keeps a small reserve. A match that keeps waiting for the other player,
 * or a slow computer, makes less than one second of sound per second; catching up
 * makes more. Playing that faster or slower would put the music
 * out of tune, so the pitch never changes. Instead a few milliseconds are left
 * out or repeated now and then, where the wave looks the same on both sides, and
 * the two sides are blended (WSOLA time stretching). When the game really stops,
 * the sound fades out once and returns when the reserve is back.
 *
 * Sound is an output only: nothing here reaches the emulation.
 */

/** The reserve to aim for: enough for a few late frames. */
export const TARGET_MS = 90;
/** Beyond this the sound lags the picture, so skip ahead. */
const MAX_MS = 250;
/** Leave the reserve alone while its average is this close to the target. */
const TOLERANCE_MS = 15;
/** Repeat at once when the reserve itself gets this small. */
const LOW_MS = 30;
/** The reserve moves with every lump; judge it by its average over this long. */
const AVERAGE_MS = 200;
/** Shortest and longest piece to leave out or repeat: a period of a low note. */
const MIN_SPLICE_MS = 4;
const MAX_SPLICE_MS = 20;
/** Most to repeat while no new sound comes; more would hum through a pause. */
const MAX_REPEAT_MS = 60;
/** How long the two sides of a splice are compared and blended. */
const BLEND_MS = 10;
/** Compare every fourth sample first, then every one around the best place. */
const COARSE = 4;
/** Any other jump in the wave is faded out over about this long, so it cannot click. */
const DECLICK_MS = 4;

export interface SoundBuffer {
  /** Add interleaved stereo samples. */
  push(samples: Float32Array): void;
  /** Fill both channels completely. */
  pull(left: Float32Array, right: Float32Array): void;
}

export function createSoundBuffer(inputRate: number, outputRate: number): SoundBuffer {
  const frames = (ms: number): number => Math.round((inputRate * ms) / 1000);
  const target = frames(TARGET_MS);
  const max = frames(MAX_MS);
  const tolerance = frames(TOLERANCE_MS);
  const low = frames(LOW_MS);
  const minSplice = frames(MIN_SPLICE_MS);
  const maxSplice = frames(MAX_SPLICE_MS);
  const blend = frames(BLEND_MS);
  const maxRepeat = frames(MAX_REPEAT_MS);
  const step = inputRate / outputRate;
  const smoothing = 1 / ((outputRate * AVERAGE_MS) / 1000);
  const fade = Math.exp(-1 / ((outputRate * DECLICK_MS) / 1000));

  // Room for the longest reserve plus what was just played, which may repeat.
  const size = max * 2;
  const ring = new Float32Array(size * 2);
  /** Frames ever written, and the one being played (with a fraction). */
  let written = 0;
  let position = 0;
  let average = target;
  let playing = false;
  /** During a splice: how far ahead (or back) the other side is. */
  let shift = 0;
  let blended = 0;
  /** Frames repeated since the last push. */
  let repeated = 0;
  let lastLeft = 0;
  let lastRight = 0;
  // What is left of the last jump, added to the output while it fades.
  let jumpLeft = 0;
  let jumpRight = 0;
  /** The next sample does not continue the last one. */
  let jumped = false;

  const sample = (at: number, channel: number): number => {
    const whole = Math.floor(at);
    const part = at - whole;
    const a = ring[(whole % size) * 2 + channel]!;
    return part === 0 ? a : a + (ring[((whole + 1) % size) * 2 + channel]! - a) * part;
  };
  const mono = (at: number): number => {
    const i = (at % size) * 2;
    return ring[i]! + ring[i + 1]!;
  };

  /** How alike the wave is at `from` and `to`, -1..1. */
  function likeness(from: number, to: number, every: number): number {
    let product = 0;
    let fromPower = 0;
    let toPower = 0;
    for (let i = 0; i < blend; i += every) {
      const a = mono(from + i);
      const b = mono(to + i);
      product += a * b;
      fromPower += a * a;
      toPower += b * b;
    }
    return product / (Math.sqrt(fromPower * toPower) + 1e-9);
  }

  /** Start leaving out (`direction` 1) or repeating (-1) the best-fitting piece. */
  function splice(direction: 1 | -1): void {
    const from = Math.floor(position);
    const oldest = Math.max(0, written - size);
    const fits = (length: number): boolean => {
      const to = from + direction * length;
      return to >= oldest && Math.max(from, to) + blend + 2 <= written;
    };
    let best = 0;
    let score = Number.NEGATIVE_INFINITY;
    const consider = (length: number, every: number): void => {
      if (length < minSplice || length > maxSplice || !fits(length)) return;
      const value = likeness(from, from + direction * length, every);
      if (value > score) {
        score = value;
        best = length;
      }
    };
    for (let length = minSplice; length <= maxSplice; length += COARSE) consider(length, COARSE);
    if (best === 0) return;
    const near = best;
    score = Number.NEGATIVE_INFINITY;
    for (let length = near - COARSE + 1; length < near + COARSE; length++) consider(length, 1);
    shift = direction * best;
    blended = 0;
    average -= shift;
    if (direction < 0) repeated += best;
  }

  return {
    push(samples) {
      const count = samples.length / 2;
      for (let i = Math.max(0, count - size); i < count; i++) {
        const at = ((written + i) % size) * 2;
        ring[at] = samples[i * 2]!;
        ring[at + 1] = samples[i * 2 + 1]!;
      }
      written += count;
      repeated = 0;
      if (written - position > max) {
        position = written - target;
        average = target;
        shift = 0;
        jumped = true;
      }
    },
    pull(left, right) {
      if (!playing && written - position >= target) {
        playing = true;
        average = written - position;
        jumped = true;
      }
      if (playing && shift === 0) {
        const reserve = written - position;
        if (average > target + tolerance && reserve > target) splice(1);
        else if ((average < target - tolerance || reserve < low) && repeated < maxRepeat) splice(-1);
      }
      for (let i = 0; i < left.length; i++) {
        // Reading between two frames needs both.
        if (playing && written - position - Math.max(0, shift) < 2) {
          playing = false;
          shift = 0;
          jumped = true;
        }
        let l = 0;
        let r = 0;
        if (playing) {
          l = sample(position, 0);
          r = sample(position, 1);
          if (shift !== 0) {
            const share = blended / blend;
            l += (sample(position + shift, 0) - l) * share;
            r += (sample(position + shift, 1) - r) * share;
            blended += step;
            if (blended >= blend) {
              position += shift;
              shift = 0;
            }
          }
          position += step;
          average += (written - position - average) * smoothing;
        }
        if (jumped) {
          jumpLeft = lastLeft - l;
          jumpRight = lastRight - r;
          jumped = false;
        }
        lastLeft = left[i] = l + jumpLeft;
        lastRight = right[i] = r + jumpRight;
        jumpLeft *= fade;
        jumpRight *= fade;
      }
    },
  };
}
