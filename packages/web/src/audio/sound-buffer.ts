/**
 * Holds the game's sound between the emulator, which makes it in uneven lumps
 * (a late animation frame, a wait for the other player, a slow moment), and the
 * sound card, which takes it at a steady rate.
 *
 * It keeps a small reserve. While the game runs a little slow or fast, playback
 * bends its speed to match instead of running dry or falling behind. When the
 * game really stops, the sound fades out once and returns when the reserve is
 * back, rather than chopping on and off.
 *
 * Sound is an output only: nothing here reaches the emulation.
 */

/** The reserve to aim for: enough for a few late frames. */
export const TARGET_MS = 70;
/** Beyond this the sound lags the picture, so skip ahead. */
const MAX_MS = 250;
/**
 * Speed change when the reserve is empty (slower) or doubled (faster). It grows
 * gently at first, so the small, usual changes in the reserve are not heard.
 */
const MAX_BEND = 0.5;
/** The reserve moves with every lump; steer by its average over this long. */
const STEER_MS = 200;
/** Any jump in the wave is faded out over about this long, so it cannot click. */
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
  const step = inputRate / outputRate;
  const smoothing = 1 / ((outputRate * STEER_MS) / 1000);
  const fade = Math.exp(-1 / ((outputRate * DECLICK_MS) / 1000));

  // Room for the longest reserve; a longer push is cut to its end first.
  const size = max * 2;
  const ring = new Float32Array(size * 2);
  let write = 0;
  let filled = 0;
  /** Position between the oldest frame and the next one, 0..1. */
  let phase = 0;
  let average = target;
  let playing = false;
  let lastLeft = 0;
  let lastRight = 0;
  // What is left of the last jump, added to the output while it fades.
  let jumpLeft = 0;
  let jumpRight = 0;
  /** The next sample does not continue the last one. */
  let jumped = false;

  return {
    push(samples) {
      const from = Math.max(0, samples.length / 2 - max);
      for (let i = from; i < samples.length / 2; i++) {
        ring[write * 2] = samples[i * 2]!;
        ring[write * 2 + 1] = samples[i * 2 + 1]!;
        write = (write + 1) % size;
      }
      filled += samples.length / 2 - from;
      if (filled > max) {
        filled = target;
        average = target;
        jumped = true;
      }
    },
    pull(left, right) {
      if (!playing && filled >= target) {
        playing = true;
        average = filled;
        jumped = true;
      }
      for (let i = 0; i < left.length; i++) {
        // Reading between two frames needs both.
        if (playing && filled < 2) {
          playing = false;
          jumped = true;
        }
        let l = 0;
        let r = 0;
        if (playing) {
          const a = (write - filled + size) % size;
          const b = (a + 1) % size;
          l = ring[a * 2]! * (1 - phase) + ring[b * 2]! * phase;
          r = ring[a * 2 + 1]! * (1 - phase) + ring[b * 2 + 1]! * phase;
          average += (filled - average) * smoothing;
          const error = Math.max(-1, Math.min(1, (average - target) / target));
          phase += step * (1 + (MAX_BEND * (error + error ** 3)) / 2);
          const whole = Math.min(filled, Math.floor(phase));
          filled -= whole;
          phase -= Math.floor(phase);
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
