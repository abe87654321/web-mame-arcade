import { describe, expect, it } from "vitest";
import type { FrameInputs } from "../core/types";
import { BUTTON_BITS } from "../input/buttons";
import { createTouchControls } from "../input/touch";
import { createPacer } from "../netplay/pacer";
import { createEnemyHold } from "./enemy-hold";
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

describe("what stays the player's", () => {
  /** Runs `keep` on memory in which every byte of `after` is 1 more, but for `same`. */
  const kept = (driver: string, set: Record<number, number>, same: number[] = []): number[] => {
    const { keep, ram } = TOUCH_GAMES[driver]!.player!;
    const before = new Uint8Array(ram.size);
    for (const [addr, value] of Object.entries(set)) before[Number(addr) - ram.addr] = value;
    const after = before.map((value) => value + 1);
    for (const addr of [...same, ...Object.keys(set).map(Number)]) {
      after[addr - ram.addr] = before[addr - ram.addr]!;
    }
    const held = before.slice();
    keep(before, after, held);
    return [...held.keys()].filter((i) => held[i] !== before[i]).map((i) => i + ram.addr);
  };
  const range = (from: number, to: number): number[] =>
    Array.from({ length: to - from }, (_, i) => from + i);

  it("is the ship and the shots in Twin Cobra", () => {
    const ship = { 0x30022: 8, 0x30023: 0x2e };
    expect(kept("twincobr", ship)).toEqual(range(0x30024, 0x30028));
    // One that explodes stays with the enemies, and so does a shot that hit.
    expect(kept("twincobr", { 0x30022: 8, 0x30023: 0x14 })).toEqual([]);
    const shot = { 0x30d21: 1, 0x30d22: 8, 0x30d23: 0x15 };
    expect(kept("twincobr", shot, [0x30d3e, 0x30d3f])).toContain(0x30d26);
    expect(kept("twincobr", shot)).toEqual([]);
  });

  it("is the ship and the shots in Gemini Wing", () => {
    const ship = { 0xcafa: 2, 0xcafb: 0x44 };
    expect(kept("geminij", ship)).toEqual(range(0xcafc, 0xcb00));
    expect(kept("geminij", { 0xcafa: 6, 0xcafb: 0x44 })).toEqual([]);
    const shot = { 0xcae0: 0xc, 0xcae2: 0x41, 0xcae3: 0x41 };
    expect(kept("geminij", shot)).toEqual(range(0xcae4, 0xcae8));
    expect(kept("geminij", { ...shot, 0xcae0: 0 })).toEqual([]);
  });

  it("is the ship and the shots in Raiden II, without the scrolling", () => {
    const { keep, ram } = TOUCH_GAMES.raiden2!.player!;
    const before = new Uint8Array(ram.size);
    const set = (to: Uint8Array, addr: number, value: number): void => {
      to[addr - ram.addr] = value & 0xff;
      to[addr + 1 - ram.addr] = value >> 8;
    };
    const get = (addr: number): number => held[addr - ram.addr]! | (held[addr + 1 - ram.addr]! << 8);
    set(before, 0x83a, 600);
    set(before, 0xd72, 0x400);
    set(before, 0xd7a, 700);
    set(before, 0x5300, 1);
    set(before, 0x530a, 800);
    set(before, 0x5342, 0x5290);
    const after = before.slice();
    set(after, 0x83a, 601);
    set(after, 0xd7a, 703);
    set(after, 0x530a, 809);
    set(after, 0x5342, 0x5370);
    const held = before.slice();
    keep(before, after, held);
    expect([get(0x83a), get(0xd7a), get(0x530a), get(0x5342)]).toEqual([600, 702, 808, 0x5290]);
  });

  it("finds the memory of a 68000 in a saved state, where its bytes are swapped", () => {
    const ram = Uint8Array.from([1, 2, 3, 4]);
    let state = Uint8Array.from([9, 2, 1, 4, 3, 9]);
    const hold = createEnemyHold(
      {
        step: () => (state = Uint8Array.from([9, 6, 5, 8, 7, 9])),
        save: () => state.slice(),
        load: (to?: Uint8Array) => {
          state = to!.slice();
          return Promise.resolve();
        },
        readMemory: (_cpu, _space, addr, len) => ram.slice(addr, addr + len),
      },
      {
        ram: { addr: 0, size: 4 },
        swapped: true,
        sprites: { addr: 0, size: 0 },
        keep: (before, after, held) => {
          expect([...before]).toEqual([1, 2, 3, 4]);
          held[0] = after[0]!;
        },
      },
    );
    expect(hold(5, 0)).toBe(true);
    expect([...state]).toEqual([9, 2, 5, 4, 3, 9]);
  });
});
