import { describe, expect, it } from "vitest";
import { createSoundBuffer, TARGET_MS } from "./sound-buffer";

const RATE = 48_000;
const BLOCK = 128;

/**
 * Play a steady tone whose samples arrive as `lump(ms)` says how many ms of
 * sound the game made in that millisecond, and return what is heard.
 */
function listen(ms: number, lump: (at: number) => number, outputRate = RATE): Float32Array {
  const buffer = createSoundBuffer(RATE, outputRate);
  const heard = new Float32Array(Math.floor((outputRate * ms) / 1000 / BLOCK) * BLOCK);
  let made = 0;
  let at = 0;
  for (let i = 0; i < heard.length; i += BLOCK) {
    for (; at < (i / outputRate) * 1000; at++) {
      const samples = new Float32Array(Math.round((lump(at) * RATE) / 1000) * 2);
      for (let n = 0; n < samples.length / 2; n++, made++) {
        samples[n * 2] = samples[n * 2 + 1] = 0.5 * Math.sin((made * 2 * Math.PI * 440) / RATE);
      }
      if (samples.length > 0) buffer.push(samples);
    }
    const block = heard.subarray(i, i + BLOCK);
    buffer.pull(block, new Float32Array(BLOCK));
  }
  return heard;
}

/** Times the sound went away, counted over 5 ms pieces from `fromMs` on. */
function dropouts(heard: Float32Array, fromMs: number, rate = RATE): number {
  const piece = rate / 200;
  let count = 0;
  let quiet = false;
  for (let i = (rate * fromMs) / 1000; i + piece <= heard.length; i += piece) {
    let sum = 0;
    for (let n = i; n < i + piece; n++) sum += heard[n]! ** 2;
    const now = Math.sqrt(sum / piece) < 0.15;
    if (now && !quiet) count += 1;
    quiet = now;
  }
  return count;
}

/** The tone's pitch over the whole recording from `fromMs` on, Hz. */
function pitch(heard: Float32Array, fromMs: number, rate = RATE): number {
  const from = (rate * fromMs) / 1000 + 1;
  let crossings = 0;
  for (let i = from; i < heard.length; i++) {
    if (heard[i - 1]! < 0 && heard[i]! >= 0) crossings += 1;
  }
  return (crossings * rate) / (heard.length - from);
}

const biggestStep = (heard: Float32Array): number =>
  heard.reduce((most, value, i) => Math.max(most, i > 0 ? Math.abs(value - heard[i - 1]!) : 0), 0);

/** 20 ms of sound every 20 ms, as MAME makes it. */
const steady = (at: number): number => (at % 20 === 0 ? 20 : 0);

describe("createSoundBuffer", () => {
  it("plays steady sound without a hole, soon after it starts", () => {
    expect(dropouts(listen(5000, steady), TARGET_MS + 20)).toBe(0);
  });

  it.each([1, 0.95, 0.8, 0.7, 0.5, 1.1, 1.2])("stays whole and in tune at %f speed", (speed) => {
    const heard = listen(10_000, (at) => steady(at) * speed);
    expect(dropouts(heard, 200)).toBe(0);
    expect(biggestStep(heard)).toBeLessThan(0.05);
    // Two hertz is a twelfth of a semitone, too little to hear in a game.
    expect(Math.abs(pitch(heard, 200) - 440)).toBeLessThan(2);
  });

  it("stays in tune while the game keeps waiting for the other player", () => {
    // 60 ms without a frame, four times a second, and nothing made up for it.
    const heard = listen(10_000, (at) => (at % 250 < 60 ? 0 : steady(at) * 1.1));
    expect(dropouts(heard, 500)).toBe(0);
    expect(Math.abs(pitch(heard, 500) - 440)).toBeLessThan(2);
  });

  it("hides late frames", () => {
    // Every half second the page hangs for 50 ms, then catches up.
    const heard = listen(10_000, (at) => {
      const hang = at % 500;
      if (hang > 200 && hang < 250) return 0;
      if (hang === 250) return 40;
      return steady(at);
    });
    expect(dropouts(heard, 200)).toBe(0);
  });

  it("goes quiet once, without a click, when the game stops for a while", () => {
    const heard = listen(4000, (at) => (at >= 2000 && at < 2500 ? 0 : steady(at)));
    expect(dropouts(heard, 200)).toBe(1);
    // A 440 Hz tone of this size moves 0.029 per sample by itself.
    expect(biggestStep(heard)).toBeLessThan(0.05);
  });

  it("does not stay behind after a burst", () => {
    const buffer = createSoundBuffer(RATE, RATE);
    buffer.push(new Float32Array(RATE * 2).fill(0.1));
    buffer.push(new Float32Array(RATE * 2).fill(0.5));
    const left = new Float32Array(RATE);
    buffer.pull(left, new Float32Array(RATE));
    const played = left.filter((value) => value > 0.4).length / RATE;
    expect(played * 1000).toBeLessThan(TARGET_MS * 1.5);
  });

  it("keeps the pitch on a sound card with another rate", () => {
    const heard = listen(6000, steady, 44_100);
    expect(dropouts(heard, 200, 44_100)).toBe(0);
    expect(Math.abs(pitch(heard, 200, 44_100) - 440)).toBeLessThan(2);
  });
});
