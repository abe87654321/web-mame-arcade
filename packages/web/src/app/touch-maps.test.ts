import { describe, expect, it } from "vitest";
import { BUTTON_BITS } from "../input/buttons";
import { createTouchControls } from "../input/touch";
import { createTouchMatchPlayer } from "./touch-game";
import { TOUCH_GAMES } from "./touch-maps";

/** A core whose memory is 0 but for these bytes. */
const core = (memory: Record<number, number[]>) => {
  const ram = new Map<number, number>();
  for (const [addr, bytes] of Object.entries(memory)) {
    bytes.forEach((byte, i) => ram.set(Number(addr) + i, byte));
  }
  return {
    ram,
    readMemory: (_cpu: string, _space: string, addr: number, len: number) =>
      Uint8Array.from({ length: len }, (_, i) => ram.get(addr + i) ?? 0),
  };
};

/** Values from the real games, with the place of the ship seen in the picture. */
const GAMES = {
  raiden2: {
    slot: 1,
    memory: {
      0x9d6f: [2],
      0x9f2c: [3],
      0x9f4c: [1],
      0xe53: [4],
      0xe5c: [1],
      0xe56: [0xd0, 0],
      0xe5a: [0x08, 0xff],
      0x836: [0x30, 0],
      0x83a: [0xc1, 0xfe],
    },
    state: { playing: true, ship: { x: 160, y: 251 }, credits: 1 },
    over: 0x9f2c,
  },
  twincobr: {
    slot: 0,
    memory: { 0x3187b: [4], 0x31871: [2], 0x31735: [1], 0x30022: [8, 0x2e, 0x3c, 0, 0x38, 0] },
    state: { playing: true, ship: { x: 120, y: 208 }, credits: 1 },
    over: 0x3187b,
  },
  jackal: {
    slot: 0,
    memory: { 0x1cb1: [1], 0x1478: [2], 0x123a: [1], 0xae1: [0x90, 152, 0, 128, 0, 0x24, 0x20] },
    state: { playing: true, ship: { x: 73, y: 136 }, credits: 1, ground: { x: 0, y: -0 } },
    over: 0x1cb1,
  },
  geminij: {
    slot: 0,
    memory: { 0xc004: [7], 0xc303: [3], 0xc012: [1], 0xcaf8: [0x3c, 0x20, 0x02, 0x44, 128, 204] },
    state: { playing: true, ship: { x: 95, y: 220 }, credits: 1 },
    over: 0xc303,
  },
  tigerh: {
    slot: 0,
    memory: { 0xc228: [0x50], 0xc22b: [1], 0xc803: [1], 0xc24e: [0, 0x21, 0, 0, 0x3c, 0x80] },
    state: { playing: true, ship: { x: 120, y: 214 }, credits: 1 },
    over: 0xc228,
  },
  gridlee: {
    slot: 0,
    memory: { 0x438: [3], 0x428: [0xc], 0x42b: [1], 0x1c2: [190, 130] },
    state: { playing: true, ship: { x: 130, y: 198 }, credits: 1 },
    over: 0x438,
  },
} as const;

describe("touch game maps", () => {
  it.each(Object.entries(GAMES))("reads %s", (driver, { slot, memory, state, over }) => {
    const map = TOUCH_GAMES[driver]!;
    const machine = core(memory as unknown as Record<number, number[]>);
    expect(map.read(machine, slot)).toEqual(state);
    machine.ram.set(over, 0);
    if (driver === "raiden2") expect(map.read(machine, slot).playing).toBe(false);
    else expect(map.read(machine, slot)).toMatchObject({ playing: false, ship: null });
  });

  it("finds player 2's ship in Raiden II when it is the only one", () => {
    const machine = core({
      0x9d6f: [1], 0x9f2c: [3], 0xd73: [4], 0xd76: [0xd0, 0], 0xd7a: [0x08, 0xff], 0xd7c: [1],
      0x836: [0x30, 0], 0x83a: [0xc1, 0xfe],
    });
    expect(TOUCH_GAMES.raiden2!.read(machine, 1).ship).toEqual({ x: 160, y: 251 });
    expect(TOUCH_GAMES.raiden2!.read(machine, 0).ship).toBeNull();
  });

  it("asks Jackal's player 2 for two coins, unless player 1 plays", () => {
    const map = TOUCH_GAMES.jackal!;
    const machine = core({ 0x123a: [1] });
    let missing = -1;
    let frame = 0;
    const player = createTouchMatchPlayer({
      core: machine,
      map,
      controls: createTouchControls({ ...map, settings: () => ({ sensitivity: 1, speed: 1 }) }),
      slot: () => 1,
      nextFrame: () => frame,
      now: () => frame * 16,
      autoContinue: () => false,
      onChange: (_phase, _credits, now) => (missing = now),
    });
    const run = (frames: number): void => {
      for (let i = 0; i < frames; i += 1) player.buttons(frame++, 0);
    };
    run(80);
    expect(missing).toBe(1);
    machine.ram.set(0x1cb1, 1);
    machine.ram.set(0x1478, 2);
    run(2);
    expect(missing).toBe(0);
  });

  it("does not take a Twin Cobra player who has not joined for one who plays", () => {
    // The game keeps three lives ready for player 2.
    const machine = core({ 0x3187b: [4], 0x31873: [3] });
    expect(TOUCH_GAMES.twincobr!.read(machine, 1).playing).toBe(false);
  });

  it("gives a ship only to the player whose turn it is", () => {
    const machine = core(GAMES.tigerh.memory as unknown as Record<number, number[]>);
    expect(TOUCH_GAMES.tigerh!.read(machine, 1)).toMatchObject({ playing: true, ship: null });
    machine.ram.set(0xc22b, 4);
    expect(TOUCH_GAMES.tigerh!.read(machine, 0).ship).toBeNull();
    expect(TOUCH_GAMES.tigerh!.read(machine, 1).ship).toEqual({ x: 120, y: 214 });
  });

  it("asks player 2 for both players' coins when they take turns", () => {
    const map = TOUCH_GAMES.tigerh!;
    const machine = core({});
    const seen: number[] = [];
    let frame = 0;
    const player = createTouchMatchPlayer({
      core: machine,
      map,
      controls: createTouchControls({ ...map, settings: () => ({ sensitivity: 1, speed: 1 }) }),
      slot: () => 1,
      nextFrame: () => frame,
      now: () => frame * 16,
      autoContinue: () => true,
      onChange: (_phase, _credits, missing) => seen.push(missing),
    });
    const run = (frames: number): number[] =>
      Array.from({ length: frames }, () => player.buttons(frame++, 0));
    run(60);
    player.coin();
    player.start();
    expect(seen.at(-1)).toBe(1);
    expect(run(100).some((mask) => mask & BUTTON_BITS.start)).toBe(false);
    machine.ram.set(0xc803, 1);
    run(40);
    player.coin();
    run(4);
    machine.ram.set(0xc803, 2);
    run(40);
    player.start();
    expect(seen.at(-1)).toBe(0);
    expect(run(60).some((mask) => mask & BUTTON_BITS.start)).toBe(true);
  });
});
