import { describe, expect, it } from "vitest";
import type { FrameInputs } from "../core/types";
import { BUTTON_BITS } from "../input/buttons";
import { createTouchControls } from "../input/touch";
import { createPacer } from "../netplay/pacer";
import { createTouchGame } from "./touch-game";
import { TOUCH_GAMES } from "./touch-maps";

const SHIP = 0x11ba;
const record = (i: number): number => SHIP + i * 0x70;
const SHOT = record(28);
const ENEMY = record(8);
const SCROLL = 0xd4e;
/** Where the stand-in keeps its memory in a saved state. */
const OFFSET = 100;
/** Frames before the controls notice a game. */
const START = 7;

/** A stand-in for Raiden: a ship, one shot, one enemy and the scrolling. */
function setup(speed: number) {
  const ram = new Uint8Array(0x8000);
  const get = (addr: number): number => ram[addr]! | (ram[addr + 1]! << 8);
  const put = (addr: number, value: number): void => {
    ram[addr] = value & 0xff;
    ram[addr + 1] = (value >> 8) & 0xff;
  };
  put(SHIP, 0x1201);
  put(SHIP + 2, 176);
  put(SHIP + 4, 1000);
  put(SHIP + 0xa, 0x308);
  put(0xd4c, 48);
  put(SCROLL, 953);
  put(SHOT, 4);
  put(SHOT + 4, 1010);
  put(SHOT + 0xa, 0x102);
  put(ENEMY + 4, 1200);
  put(0x7000, 0x8d70);
  let next = 0;
  let muted = false;
  let hit = false;
  /** Nothing moves until the controls have noticed the game. */
  let starting = true;
  const heard: number[] = [];
  const masks: number[] = [];
  let clock = 0;
  const step = (frame: number, inputs: FrameInputs): void => {
    expect(frame).toBe(next);
    next += 1;
    if (!muted) {
      heard.push(frame - START);
      masks.push(inputs[0]);
    }
    if (starting) return;
    put(SCROLL, get(SCROLL) + 1);
    put(ENEMY + 4, get(ENEMY + 4) - 2);
    put(SHIP + 4, get(SHIP + 4) + 1);
    if (inputs[0] & BUTTON_BITS.left) put(SHIP + 2, get(SHIP + 2) - 2);
    if (hit) put(SHOT + 0x14, 0x9817);
    else put(SHOT + 4, get(SHOT + 4) + 8);
  };
  const game = createTouchGame({
    core: {
      step,
      save: () => {
        const state = new Uint8Array(OFFSET + ram.length).fill(7);
        state.set(ram, OFFSET);
        return state;
      },
      load: (state?: Uint8Array, frame?: number) => {
        ram.set(state!.subarray(OFFSET));
        next = frame! + 1;
        return Promise.resolve();
      },
      setMuted: (on) => (muted = on),
      readMemory: (_cpu, _space, addr, len) => ram.slice(addr, addr + len),
    },
    map: TOUCH_GAMES.raiden!,
    controls: createTouchControls({
      ...TOUCH_GAMES.raiden!,
      settings: () => ({ sensitivity: 1, speed: 1 }),
    }),
    pacer: createPacer({ frameMs: 10, now: () => clock, maxDebt: 2 }),
    now: () => clock,
    autoContinue: () => false,
    enemySpeed: () => speed,
    onChange: () => {},
  });
  const run = (frames: number, buttons = 0): void => {
    for (let i = 0; i < frames; i += 1) {
      game.tick(buttons);
      clock += 10;
    }
  };
  run(START);
  starting = false;
  heard.length = 0;
  masks.length = 0;
  return { run, get, heard, masks, setHit: () => (hit = true) };
}

describe("enemy speed", () => {
  it.each([1, 0.75, 0.5])("slows the enemies to %f and not the player", (speed) => {
    const g = setup(speed);
    g.run(40, BUTTON_BITS.left);
    const scrolled = g.get(SCROLL) - 953;
    expect(scrolled).toBe(40 * speed);
    expect(1200 - g.get(ENEMY + 4)).toBe(80 * speed);
    expect(176 - g.get(SHIP + 2)).toBe(80);
    // On the screen the ship has not moved up or down, and the shot flew on.
    expect(g.get(SHIP + 4) - 1000 - scrolled).toBe(0);
    expect(g.get(SHOT + 4) - 1010 - scrolled).toBe(40 * 7);
    // Each frame is heard once, and counted without a gap.
    expect(g.heard).toEqual(Array.from({ length: 40 * speed }, (_, i) => i));
  });

  it("fires as often as at full speed", () => {
    const g = setup(0.5);
    g.run(16);
    expect(g.masks.map((mask) => (mask & BUTTON_BITS.b1 ? 1 : 0))).toEqual([1, 0, 1, 0, 1, 0, 1, 0]);
  });

  it("leaves a hit to the frame in which the enemy feels it", () => {
    const g = setup(0.5);
    g.setHit();
    g.run(1);
    expect(g.get(SHOT + 0x14)).toBe(0);
    g.run(1);
    expect(g.get(SHOT + 0x14)).toBe(0x9817);
  });
});
