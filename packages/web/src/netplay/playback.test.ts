import { describe, expect, it } from "vitest";
import { encodeInput, type InputPacket } from "@wma/protocol";
import type { FrameInputs } from "../core/types";
import { createPlayback } from "./playback";

const FRAME_MS = 20;

function packet(player: number, firstFrame: number, inputs: number[]): Uint8Array {
  return encodeInput({
    version: 1,
    player,
    ackFrame: 0,
    firstFrame,
    inputs,
  } satisfies InputPacket);
}

function playback(overrides: Partial<Parameters<typeof createPlayback>[0]> = {}) {
  return createPlayback({
    players: [0, 1],
    startFrame: 0,
    bufferMs: 60,
    frameMs: FRAME_MS,
    ...overrides,
  });
}

/** Stage the same mask range [from, to] for both players, in wire-sized chunks. */
function feed(
  pb: ReturnType<typeof createPlayback>,
  from: number,
  to: number,
  mask = 0x10,
): void {
  for (let start = from; start <= to; start += 8) {
    const end = Math.min(start + 7, to);
    const inputs = Array.from({ length: end - start + 1 }, () => mask);
    pb.onBytes(packet(0, start, inputs));
    pb.onBytes(packet(1, start, inputs));
  }
}

/**
 * Play against a live game for `ms`: both players' input for a frame arrives at its
 * time plus `lateness(frame)`. Reports how far behind live each frame was shown.
 */
function live(
  pb: ReturnType<typeof createPlayback>,
  ms: number,
  lateness: (frame: number) => number = () => 0,
  viewerFrameMs = FRAME_MS,
) {
  const behind: number[] = [];
  const stepped: number[] = [];
  let sent = 0;
  let arrived = 0;
  for (let now = 0; now <= ms; now += viewerFrameMs) {
    // The relay's socket keeps the order, so one late frame holds up the rest.
    while (sent * FRAME_MS <= now) {
      arrived = Math.max(arrived, sent * FRAME_MS + lateness(sent));
      if (arrived > now) break;
      feed(pb, sent, sent, sent & 0xff);
      sent += 1;
    }
    const first = pb.frame();
    pb.tick(now).forEach((masks, i) => {
      expect(masks[0]).toBe((first + i) & 0xff);
      stepped.push(first + i);
      behind.push(now / FRAME_MS - (first + i));
    });
  }
  expect(stepped).toEqual(stepped.map((_, i) => i)); // nothing skipped or repeated
  return behind;
}

const worst = (values: number[]): number => Math.max(...values);

describe("createPlayback", () => {
  it("does not step before the buffer is filled", () => {
    const pb = playback();
    feed(pb, 0, 1); // two of the three frames of buffer
    expect(pb.tick(0)).toEqual([]);
    expect(pb.frame()).toBe(0);
    feed(pb, 2, 2);
    expect(pb.tick(FRAME_MS)).toEqual([[0x10, 0x10, 0, 0]]);
  });

  it("stays just the buffer behind live (T65)", () => {
    expect(worst(live(playback(), 20_000))).toBeLessThanOrEqual(4);
  });

  it("falls back while the inputs are late, then returns within seconds (T65, T79)", () => {
    const behind = live(playback(), 60_000, (frame) => (frame === 500 ? 300 : 0));
    expect(worst(behind.slice(0, 490))).toBeLessThanOrEqual(4);
    expect(worst(behind.slice(500, 700))).toBeGreaterThan(10);
    expect(worst(behind.slice(500, 700))).toBeLessThanOrEqual(20);
    expect(worst(behind.slice(700, 750))).toBeLessThanOrEqual(8);
    expect(worst(behind.slice(1000))).toBeLessThanOrEqual(5);
  });

  it("stops running dry on a connection that is late again and again (T65)", () => {
    const pb = playback();
    const behind = live(pb, 30_000, (frame) => (frame % 50 === 49 ? 160 : 0));
    // A frame shown later than the one before it means the picture stopped.
    const stops = behind.slice(1).filter((value, i) => value > behind[i]! + 1.5).length;
    expect(stops).toBeLessThan(8);
    expect(worst(behind.slice(-200))).toBeLessThanOrEqual(16);
  });

  it("does not fall behind when the players wait for each other again and again (T80)", () => {
    const frameMs = 1000 / 60;
    const pb = playback({ players: [0], frameMs, bufferMs: 33 });
    const behind: number[] = [];
    let live = 0;
    for (let i = 0; i < 3600; i++) {
      // Four times a second the players' game stops for 50 ms.
      if (i % 15 >= 3) pb.onBytes(packet(0, live++, [1]));
      pb.tick(i * frameMs);
      behind.push(live - pb.frame());
    }
    expect(worst(behind.slice(60))).toBeLessThanOrEqual(3);
  });

  it("plays one frame per refresh although the refreshes wobble (T79)", () => {
    const frameMs = 1000 / 60;
    const pb = playback({ players: [0], frameMs, bufferMs: 33 });
    const steps: number[] = [];
    for (let i = 0; i < 1200; i++) {
      pb.onBytes(packet(0, i, [1]));
      // A 60 Hz display, up to 1.5 ms early or late, on a clock of whole ms.
      steps.push(pb.tick(Math.floor(i * frameMs + 10 + 1.5 * Math.sin(i * 1.7))).length);
    }
    expect(steps.slice(60).filter((count) => count !== 1)).toEqual([]);
  });

  it("follows a game whose clock differs from the viewer's (T65)", () => {
    for (const viewerFrameMs of [19.6, 20.4, 7, 33]) {
      const behind = live(playback(), 60_000, () => 0, viewerFrameMs);
      expect(worst(behind)).toBeLessThanOrEqual(7);
    }
  });

  it("does not take a paused game for a slow network (T65)", () => {
    const behind = live(playback(), 20_000, (frame) => (frame >= 300 ? 5000 : 0));
    // Everything after the pause is 250 frames late by itself.
    expect(worst(behind.slice(400)) - 250).toBeLessThanOrEqual(5);
  });

  it("returns to the buffer after a hidden tab, not past it (T65)", () => {
    const pb = playback();
    feed(pb, 0, 99);
    for (let now = 0; now < 2000; now += FRAME_MS) pb.tick(now);
    feed(pb, 100, 3099); // a minute without a tick
    for (let i = 0; i < 500; i++) pb.tick(62_000);
    expect(pb.frame()).toBeGreaterThanOrEqual(3100 - 4);
    expect(pb.frame()).toBeLessThanOrEqual(3100 - 2);
  });

  it("plays the last frames when no more follow (T65)", () => {
    const pb = playback();
    feed(pb, 0, 9);
    for (let now = 0; now < 80 * FRAME_MS; now += FRAME_MS) pb.tick(now);
    expect(pb.frame()).toBe(10);
    feed(pb, 10, 10); // less than a buffer, and then the match is over
    for (let now = 80 * FRAME_MS; now < 90 * FRAME_MS; now += FRAME_MS) pb.tick(now);
    expect(pb.frame()).toBe(11);
  });

  it("stalls while an input is missing, then resumes without skipping", () => {
    const pb = playback();
    pb.onBytes(packet(0, 0, [0x1, 0x1, 0x1, 0x1, 0x1, 0x1])); // frames 0..5
    pb.onBytes(packet(1, 0, [0x2, 0x2, 0x2])); // frames 0..2 only
    for (let now = 0; now < 10 * FRAME_MS; now += FRAME_MS) pb.tick(now);
    expect(pb.frame()).toBe(3); // frame 3 needs player 1
    pb.onBytes(packet(1, 3, [0x2, 0x2, 0x2])); // frames 3..5
    const stepped: FrameInputs[] = [];
    for (let now = 10 * FRAME_MS; now < 30 * FRAME_MS; now += FRAME_MS) {
      stepped.push(...pb.tick(now));
    }
    expect(stepped).toEqual(Array.from({ length: 3 }, () => [0x1, 0x2, 0, 0]));
  });

  it("catches up in bounded bursts and never skips when it starts far behind (T57)", () => {
    const pb = playback({ startFrame: 100, maxPerTick: 4 });
    for (let f = 100; f < 180; f++) feed(pb, f, f, f);
    const stepped: number[] = [];
    for (let i = 0; i < 100; i++) {
      const burst = pb.tick(i).map((masks) => masks[0]!);
      expect(burst.length).toBeLessThanOrEqual(4);
      stepped.push(...burst);
    }
    expect(stepped.length).toBeGreaterThan(50);
    expect(stepped).toEqual(stepped.map((_, i) => 100 + i));
  });

  it("seek drops the timeline and resumes at frame + 1", () => {
    const pb = playback();
    feed(pb, 0, 10);
    pb.tick(0);
    pb.seek(4);
    expect(pb.frame()).toBe(5);
    feed(pb, 5, 12, 0xaa);
    expect(pb.tick(FRAME_MS)[0]?.[0]).toBe(0xaa);
  });

  it("ignores malformed packets without crashing", () => {
    const pb = playback();
    expect(() => pb.onBytes(new Uint8Array([1, 2, 3]))).not.toThrow();
    feed(pb, 0, 5);
    expect(pb.tick(0)).toHaveLength(1);
  });
});
