import { describe, expect, it } from "vitest";
import { createPacer, GAME_FRAME_MS } from "./pacer";

function run(hz: number, seconds: number): number[] {
  let t = 0;
  const pacer = createPacer({ frameMs: GAME_FRAME_MS, now: () => t, maxDebt: 2 });
  const perTick: number[] = [];
  for (let i = 0; i < hz * seconds; i++) {
    t = (i * 1000) / hz;
    const due = pacer.due();
    pacer.consume(due);
    perTick.push(due);
  }
  return perTick;
}

describe("createPacer", () => {
  it.each([30, 60, 75, 120, 144, 240])("owes 60 frames a second at %i Hz", (hz) => {
    const total = run(hz, 10).reduce((sum, due) => sum + due, 0);
    expect(Math.abs(total - 600)).toBeLessThanOrEqual(2);
  });

  it("gives a wobbling 60 Hz display one frame per callback", () => {
    let t = 0;
    const pacer = createPacer({ frameMs: GAME_FRAME_MS, now: () => t, maxDebt: 2 });
    for (let i = 0; i < 120; i++) {
      t = i * GAME_FRAME_MS + (i % 2 ? 1.5 : -1.5);
      expect(pacer.due()).toBe(1);
      pacer.consume(1);
    }
  });

  it("follows a speed that changes during the game", () => {
    let t = 0;
    let speed = 1;
    const pacer = createPacer({ frameMs: () => 10 / speed, now: () => t, maxDebt: 2 });
    const frames = (ms: number): number => {
      let total = 0;
      for (let i = 0; i < ms; i += 1) {
        t += 1;
        const due = pacer.due();
        pacer.consume(due);
        total += due;
      }
      return total;
    };
    expect(Math.abs(frames(1000) - 100)).toBeLessThanOrEqual(2);
    speed = 0.5;
    expect(Math.abs(frames(1000) - 50)).toBeLessThanOrEqual(2);
  });

  it("bounds the backlog after a hitch and forgives it on a stall", () => {
    let t = 0;
    const pacer = createPacer({ frameMs: GAME_FRAME_MS, now: () => t, maxDebt: 2 });
    pacer.due();
    t = 5000;
    expect(pacer.due()).toBe(2);
    pacer.stall();
    expect(pacer.due()).toBe(1);
  });

  it("owes nothing for time spent paused", () => {
    let t = 0;
    const pacer = createPacer({ frameMs: GAME_FRAME_MS, now: () => t, maxDebt: 8 });
    pacer.due();
    pacer.consume(1);
    pacer.reset();
    t = 60_000;
    expect(pacer.due()).toBe(1);
  });
});
