import { describe, expect, it } from "vitest";
import { BUTTON_BITS } from "./buttons";
import { createDial } from "./dial";

const { b5: BACK, b6: ON } = BUTTON_BITS;
const around = (value: number): number => ((value % 8) + 8) % 8;

/** A game that gets each button `delay` frames after it was chosen. `phase` is hidden from the dial. */
function setup(delay: number, start: number, phase: number) {
  const dial = createDial();
  const masks = new Map<number, number>();
  let place = start + phase;
  let frame = 0;
  const aim = (): number => around(Math.round(place));
  /** The directions that the game showed, without repeats. */
  const run = (frames: number, wanted: number | null) => {
    const seen = [aim()];
    let last = 0;
    for (let i = 1; i <= frames; i += 1) {
      const mask = dial.turn(aim(), wanted, frame, frame + delay);
      dial.sent(frame + delay, mask);
      masks.set(frame + delay, mask);
      if (mask) last = i;
      const now = masks.get(frame) ?? 0;
      place += (now & ON ? 0.15 : 0) - (now & BACK ? 0.15 : 0);
      frame += 1;
      if (aim() !== seen.at(-1)) seen.push(aim());
    }
    return { seen, last };
  };
  return { dial, run, aim, jump: (to: number) => (place = to) };
}

describe("a dial that a finger turns", () => {
  it.each([0, 3, 8])("goes the short way and does not come back, %i frames ahead", (delay) => {
    for (const phase of [-0.45, -0.2, 0, 0.2, 0.45]) {
      for (let from = 0; from < 8; from += 1) {
        for (let to = 0; to < 8; to += 1) {
          const { run } = setup(delay, from, phase);
          run(20, null);
          const { seen, last } = run(80 + delay, to);
          const way = around(to - from);
          const clicks = Math.min(way, 8 - way);
          expect(seen.at(-1)).toBe(to);
          expect(seen.length - 1).toBe(clicks);
          // Half a turn is the longest, and takes about half a second.
          expect(last).toBeLessThanOrEqual(Math.ceil(clicks / 0.15) + 12 + delay);
        }
      }
    }
  });

  it("stands still when nobody aims, and when it is there", () => {
    const { run } = setup(0, 3, 0.3);
    expect(run(50, null)).toEqual({ seen: [3], last: 0 });
    run(20, 3);
    expect(run(50, 3)).toEqual({ seen: [3], last: 0 });
  });

  it("ends a turn after the finger has lifted, but not for a player who is gone", () => {
    const flick = setup(0, 0, 0);
    flick.run(1, 2);
    expect(flick.run(40, null).seen).toEqual([0, 1, 2]);
    expect(flick.run(40, null)).toEqual({ seen: [2], last: 0 });
    const gone = setup(0, 0, 0);
    gone.run(1, 2);
    gone.dial.forget();
    expect(gone.run(40, null).last).toBe(0);
  });

  it("finds its way after the game turned the player without the dial", () => {
    const g = setup(8, 0, 0);
    g.run(80, 2);
    g.jump(6.4);
    expect(g.run(80, 2).seen.at(-1)).toBe(2);
    expect(g.run(50, 2).last).toBe(0);
  });
});
