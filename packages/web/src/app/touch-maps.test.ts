import { describe, expect, it } from "vitest";
import { BUTTON_BITS } from "../input/buttons";
import { createTouchControls } from "../input/touch";
import { createGameControls, createTouchMatchPlayer, type TouchPhase } from "./touch-game";
import { TOUCH_GAMES, type TouchGameMap } from "./touch-maps";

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
  twinbee: {
    slot: 1,
    memory: {
      0x1e980: [0, 3, 0, 3, 0, 1, 0, 2],
      0x1f080: [0x51, 0, 0xa0, 0, 0xa3, 0x40],
      0x1f0ce: [1, 0x40],
    },
    state: { playing: true, ship: { x: 136, y: 171.25 }, credits: 2, step: 1.25 },
    over: 0x1e983,
  },
  tankfrce: {
    slot: 1,
    memory: { 0x2fc277: [4, 0xa], 0x2fc297: [0x82, 0x81], 0x2fc241: [3] },
    state: { playing: true, ship: null, drives: true, credits: 3 },
    over: 0x2fc277,
  },
  commando: {
    slot: 1,
    memory: { 0xe000: [3, 4], 0xe019: [3], 0xe030: [0x12], 0xe100: [0xff] },
    state: { playing: true, ship: null, drives: true, credits: 12 },
    over: 0xe000,
  },
  rygar: {
    slot: 1,
    memory: { 0xc029: [3], 0xc030: [0x8e, 0xc1], 0xc03a: [2], 0xc18e: [3], 0xc1be: [1, 1, 0, 4] },
    state: { playing: true, ship: null, drives: true, grounded: false, credits: 2 },
    over: 0xc029,
  },
} as const;

/** Plays one seat of a match of this game, whose memory a test sets. */
const playerOf =
  (map: TouchGameMap) =>
  (slot: number, memory: Record<number, number[]>, auto = false) => {
    const machine = core(memory);
    const seen: { phase: TouchPhase; credits: number; missing: number; firing?: boolean }[] = [];
    let frame = 0;
    let next: number | null = null;
    const controls = createGameControls(map, () => ({ sensitivity: 1, speed: 1 }));
    const player = createTouchMatchPlayer({
      core: machine,
      map,
      controls,
      slot: () => slot,
      nextFrame: () => next ?? frame,
      now: () => frame * 16,
      autoContinue: () => auto,
      onChange: (phase, credits, missing, firing) =>
        seen.push({ phase, credits, missing, ...(firing === undefined ? {} : { firing }) }),
    });
    const run = (frames: number): number[] =>
      Array.from({ length: frames }, () => {
        const mask = player.buttons(frame, 0);
        frame += 1;
        return mask;
      });
    const count = (masks: number[], button: keyof typeof BUTTON_BITS): number =>
      masks.filter((mask) => mask & BUTTON_BITS[button]).length;
    const set = (addr: number, ...bytes: number[]): void =>
      bytes.forEach((byte, i) => machine.ram.set(addr + i, byte));
    return { controls, player, run, count, set, seen, next: (at: number) => (next = at) };
  };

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

  describe("TwinBee", () => {
    const map = TOUCH_GAMES.twinbee!;
    const setup = playerOf(map);
    const FLYING = GAMES.twinbee.memory as unknown as Record<number, number[]>;

    it("does not take the title screen with a credit for a game", () => {
      const machine = core({ 0x1e980: [0, 0, 0, 0, 0, 1, 0, 1], 0x1ed80: [0x51] });
      expect(map.read(machine, 0)).toMatchObject({ playing: false, ship: null, credits: 1 });
    });

    it("fires by itself until a double tap, and tells the menu", () => {
      const g = setup(1, FLYING);
      g.run(60);
      // The game fires once per press, so it is pressed again and again.
      expect(g.count(g.run(40), "b1")).toBe(20);
      expect(g.seen.at(-1)).toMatchObject({ phase: "playing", firing: true });
      for (const at of [2000, 2200]) {
        g.controls.down(1, { x: 50, y: 300 }, at);
        g.controls.up(1, at + 80);
      }
      expect(g.count(g.run(40), "b1")).toBe(0);
      expect(g.seen.at(-1)).toMatchObject({ phase: "playing", firing: false });
      g.controls.down(1, { x: 50, y: 300 }, 5000);
      g.controls.down(2, { x: 90, y: 300 }, 5000);
      expect(g.count(g.run(40), "b2")).toBe(4);
    });

    it("types a name when the game is over, and then goes on", () => {
      const g = setup(1, FLYING, true);
      g.run(80);
      g.set(0x1e983, 0);
      g.set(0x1ea41, 4);
      const typing = g.run(300);
      expect(g.count(typing, "b1")).toBeGreaterThan(100);
      expect(g.count(typing, "start")).toBe(0);
      g.set(0x1f630, 2);
      const after = g.run(200);
      expect(g.count(after, "b1")).toBe(0);
      expect(g.count(after, "start")).toBeGreaterThan(0);
    });

    it("lets Start take a life from the partner when the game offers it", () => {
      const g = setup(1, FLYING);
      g.run(80);
      g.player.start();
      expect(g.count(g.run(40), "start")).toBe(0);
      g.set(0x1f080, 0);
      g.set(0x1ec25, 2);
      g.run(2);
      expect(g.seen.at(-1)!.phase).toBe("asked");
      g.player.start();
      expect(g.count(g.run(40), "start")).toBe(4);
      g.set(0x1ec25, 0);
      g.run(2);
      expect(g.seen.at(-1)!.phase).toBe("playing");
    });

    it("keeps trying the coin while the machine warms up", () => {
      const g = setup(0, {});
      g.player.coin();
      g.player.start();
      g.run(2700);
      expect(g.seen.at(-1)!.phase).toBe("starting");
      g.set(0x1e987, 1);
      expect(g.count(g.run(200), "start")).toBeGreaterThan(0);
    });

    it("stops at the finger online, also when a bell made the ship faster", () => {
      const DELAY = 8;
      for (const step of [1.25, 4]) {
        const g = setup(1, { ...FLYING, 0x1f0ce: [step, (step % 1) * 256] });
        const masks: number[] = [];
        let x = 136;
        let most = 0;
        for (let frame = 0; frame < 300; frame += 1) {
          if (frame === 100) {
            g.controls.down(1, { x: 50, y: 300 }, 0);
            g.controls.move(1, { x: 90, y: 300 });
          }
          masks.push(g.run(1)[0]!);
          // The match runs the frame that was sent DELAY frames ago. A direction
          // counts when it was held in two frames, and shows one frame later.
          const held = (at: number, bit: number): number =>
            (masks[at] ?? 0) & (masks[at - 1] ?? 0) & bit;
          const at = frame - DELAY - 1;
          x += (held(at, BUTTON_BITS.right) ? step : 0) - (held(at, BUTTON_BITS.left) ? step : 0);
          most = Math.max(most, x);
          g.next(frame - DELAY + 1);
          const word = Math.round((x + 24) * 256);
          g.set(0x1f082, word >> 8, word & 0xff);
        }
        expect(Math.abs(x - 176)).toBeLessThanOrEqual(Math.max(1, step / 2));
        expect(most).toBeLessThanOrEqual(176 + step / 2);
        expect(masks.slice(-60).every((mask) => (mask & 0xf) === 0)).toBe(true);
      }
    });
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

  describe("Tank Force", () => {
    const setup = playerOf(TOUCH_GAMES.tankfrce!);
    const ROUND = GAMES.tankfrce.memory as unknown as Record<number, number[]>;
    const TANK = 0x2fc298;

    it("holds the finger's direction and keeps firing", () => {
      const g = setup(1, ROUND);
      g.run(60);
      g.controls.down(1, { x: 100, y: 200 }, 0);
      g.controls.move(1, { x: 100, y: 180 });
      const masks = g.run(40);
      expect(g.count(masks, "up")).toBe(40);
      // One shot per press.
      expect(g.count(masks, "b1")).toBe(20);
      // A second finger does nothing: the game has one button.
      g.controls.down(2, { x: 200, y: 200 }, 0);
      const both = g.run(40);
      expect(g.count(both, "up")).toBe(40);
      expect(g.count(both, "b2")).toBe(0);
    });

    it("presses nothing while there is no tank, and goes on with the next one", () => {
      const g = setup(1, ROUND);
      g.run(60);
      g.controls.down(1, { x: 100, y: 200 }, 0);
      g.controls.move(1, { x: 120, y: 200 });
      g.set(TANK, 1);
      expect(g.run(60).every((mask) => mask === 0)).toBe(true);
      expect(g.seen.at(-1)!.phase).toBe("playing");
      g.set(TANK, 0x80);
      expect(g.count(g.run(20), "right")).toBe(20);
    });

    it("is still in the game between two rounds, and skips nothing there with fire", () => {
      const g = setup(1, ROUND, true);
      g.run(60);
      for (const step of [[4, 0x16], [6, 6], [8, 6], [4, 0x12], [0x10, 4]]) {
        g.set(0x2fc277, ...step);
        expect(g.run(200).every((mask) => mask === 0)).toBe(true);
        expect(g.seen.at(-1)!.phase).toBe("playing");
      }
    });

    it("comes back with one coin while the partner plays on", () => {
      const g = setup(1, { ...ROUND, 0x2fc241: [0] }, true);
      g.run(80);
      g.set(TANK, 0);
      const coins = g.run(110);
      expect(g.count(coins, "coin")).toBe(4);
      g.set(0x2fc241, 1);
      const after = g.run(100);
      expect(g.count(after, "start")).toBeGreaterThan(0);
      expect(g.count(after, "coin")).toBe(0);
    });

    it("does not take the demo or the title screen for a game", () => {
      for (const step of [0xe, 2, 0xc, 0xa]) {
        const machine = core({ ...ROUND, 0x2fc277: [step, 0xa] });
        expect(TOUCH_GAMES.tankfrce!.read(machine, 1)).toMatchObject({ playing: false });
      }
    });
  });

  describe("Commando", () => {
    const setup = playerOf(TOUCH_GAMES.commando!);
    /** Player 1's turn. */
    const FIGHT = { 0xe000: [3, 4], 0xe019: [0], 0xe030: [0], 0xe100: [0xff] };

    it("runs in eight directions and throws a grenade without stopping", () => {
      const g = setup(0, FIGHT);
      g.run(60);
      g.controls.down(1, { x: 100, y: 200 }, 0);
      g.controls.move(1, { x: 109, y: 191 });
      const masks = g.run(40);
      expect(g.count(masks, "up")).toBe(40);
      expect(g.count(masks, "right")).toBe(40);
      expect(g.count(masks, "b1")).toBe(20);
      expect(g.count(masks, "b2")).toBe(0);
      g.controls.down(2, { x: 200, y: 200 }, 0);
      const both = g.run(40);
      expect(g.count(both, "up")).toBe(40);
      expect(g.count(both, "b2")).toBe(4);
    });

    it("presses nothing in the partner's turn, and plays on in its own", () => {
      const g = setup(1, FIGHT);
      g.run(60);
      g.controls.down(1, { x: 100, y: 200 }, 0);
      g.controls.move(1, { x: 100, y: 190 });
      g.controls.down(2, { x: 200, y: 200 }, 0);
      expect(g.run(60).every((mask) => mask === 0)).toBe(true);
      expect(g.seen.at(-1)!.phase).toBe("playing");
      g.set(0xe019, 1);
      const mine = g.run(20);
      expect(g.count(mine, "up")).toBe(20);
      // The grenade was not saved up for later.
      expect(g.count(mine, "b2")).toBe(0);
    });

    it("presses nothing while he falls, or between two areas", () => {
      const g = setup(0, FIGHT);
      g.run(60);
      g.set(0xe100, 0x3f);
      expect(g.run(40).every((mask) => mask === 0)).toBe(true);
      g.set(0xe100, 0xff);
      for (const step of [1, 2, 5, 6, 7, 8]) {
        g.set(0xe001, step);
        expect(g.run(40).every((mask) => mask === 0)).toBe(true);
        expect(g.seen.at(-1)!.phase).toBe("playing");
      }
    });

    it("types the name after a high score, but not the partner's", () => {
      const naming = { ...FIGHT, 0xe001: [9] };
      const mine = setup(0, naming);
      mine.run(60);
      expect(mine.count(mine.run(40), "b1")).toBe(20);
      const other = setup(1, naming);
      other.run(60);
      expect(other.run(40).every((mask) => mask === 0)).toBe(true);
    });

    it("goes on for both with player 2's two coins, and never with player 1's one", () => {
      const lost = (slot: number) => {
        const g = setup(slot, FIGHT, true);
        g.run(80);
        g.set(0xe000, 1, 0);
        return g;
      };
      const two = lost(1);
      for (const credits of [1, 2]) {
        // The first coin also waits until the lost game has been seen.
        expect(two.count(two.run(credits === 1 ? 105 : 25), "coin")).toBeGreaterThan(0);
        two.set(0xe030, credits);
      }
      expect(two.count(two.run(100), "start")).toBeGreaterThan(0);
      expect(lost(0).run(300).every((mask) => mask === 0)).toBe(true);
    });

    it("does not take the title screen or the demo for a game", () => {
      for (const step of [0, 1, 2, 4]) {
        const machine = core({ ...FIGHT, 0xe000: [step, 4] });
        expect(TOUCH_GAMES.commando!.read(machine, 0)).toMatchObject({ playing: false, drives: false });
      }
    });
  });

  describe("Rygar", () => {
    const setup = playerOf(TOUCH_GAMES.rygar!);
    /** Player 1's turn in a game for two. */
    const FIGHT = {
      0xc029: [3], 0xc030: [0x9e, 0xc0], 0xc09e: [1], 0xc18e: [3],
      0xc0ce: [1, 0, 0, 4], 0xc1be: [1, 0, 0, 4],
    };
    const CONT = [0x43, 0x4f, 0x4e, 0x54];
    const doubleTap = (g: ReturnType<typeof setup>): void => {
      for (const at of [1000, 1200]) {
        g.controls.down(1, { x: 100, y: 200 }, at);
        g.controls.up(1, at + 70);
      }
    };

    it("jumps with a second finger and runs on", () => {
      const g = setup(0, FIGHT);
      g.run(60);
      g.controls.down(1, { x: 100, y: 200 }, 0);
      g.controls.move(1, { x: 110, y: 200 });
      g.run(1);
      g.controls.down(2, { x: 200, y: 200 }, 0);
      const masks = g.run(40);
      expect(g.count(masks, "right")).toBe(40);
      expect(g.count(masks.slice(0, 4), "b2")).toBe(4);
      expect(g.count(masks, "b2")).toBe(4);
    });

    it("attacks less often where an attack stops him: running on the ground", () => {
      const g = setup(0, FIGHT);
      g.run(60);
      expect(g.count(g.run(96), "b1")).toBe(48);
      g.controls.down(1, { x: 100, y: 200 }, 0);
      g.controls.move(1, { x: 110, y: 200 });
      // Two frames each.
      expect(g.count(g.run(96), "b1")).toBe((2 * 96) / TOUCH_GAMES.rygar!.runAttack!);
      g.set(0xc0cf, 1);
      expect(g.count(g.run(96), "b1")).toBe(48);
      // Up or down a rope, or crouching, he does not run.
      g.set(0xc0cf, 0);
      g.controls.move(1, { x: 110, y: 230 });
      expect(g.count(g.run(96), "b1")).toBe(48);
    });

    it("attacks once per tap while the automatic attacks are off", () => {
      const g = setup(0, FIGHT);
      g.run(60);
      doubleTap(g);
      expect(g.count(g.run(60), "b1")).toBe(0);
      expect(g.seen.at(-1)!.firing).toBe(false);
      g.controls.down(1, { x: 100, y: 200 }, 5000);
      expect(g.count(g.run(5), "b1")).toBe(0);
      g.controls.up(1, 5070);
      const masks = g.run(40);
      // One press, long enough for the game to notice.
      expect(masks.slice(0, 5).map((mask) => mask & BUTTON_BITS.b1)).toEqual([16, 16, 16, 16, 0]);
      expect(g.count(masks, "b1")).toBe(4);
    });

    it("presses nothing in the partner's turn, and saves nothing up", () => {
      const g = setup(1, FIGHT);
      g.run(60);
      doubleTap(g);
      g.controls.down(1, { x: 100, y: 200 }, 5000);
      g.controls.up(1, 5070);
      g.controls.down(1, { x: 100, y: 200 }, 6000);
      g.controls.move(1, { x: 110, y: 200 });
      g.controls.down(2, { x: 200, y: 200 }, 6100);
      expect(g.run(60).every((mask) => mask === 0)).toBe(true);
      expect(g.seen.at(-1)!.phase).toBe("playing");
      g.set(0xc030, 0x8e, 0xc1);
      expect(g.run(20)).toEqual(Array(20).fill(BUTTON_BITS.right));
    });

    it.each([0, 1])("goes on with one coin and player %i's own Start", (slot) => {
      const g = setup(slot, { ...FIGHT, 0xc030: slot ? [0x8e, 0xc1] : [0x9e, 0xc0] }, true);
      g.run(80);
      g.set(0xd14c, ...CONT);
      const before = g.run(95);
      // Both buttons at once would skip the countdown.
      expect(g.count(before.slice(1), "b1") + g.count(before, "b2")).toBe(0);
      expect(g.seen.at(-1)).toMatchObject({ phase: "continuing", missing: 1 });
      expect(g.count(g.run(20), "coin")).toBeGreaterThan(0);
      g.set(0xc03a, 1);
      expect(g.count(g.run(60), "start")).toBeGreaterThan(0);
      g.set(0xc03a, 0);
      g.set(0xd14c, 0, 0, 0, 0);
      g.run(20);
      expect(g.seen.at(-1)!.phase).toBe("playing");
    });

    it("leaves the partner's countdown alone", () => {
      const g = setup(1, FIGHT, true);
      g.run(80);
      g.set(0xd14c, ...CONT);
      expect(g.run(400).every((mask) => mask === 0)).toBe(true);
      expect(g.seen.at(-1)!.phase).toBe("playing");
    });

    it("does not pay for a game that player 1 cannot start for both", () => {
      const lost = (slot: number) => {
        const g = setup(slot, FIGHT, true);
        g.run(80);
        g.set(0xc029, 0);
        return g;
      };
      expect(lost(0).run(300).every((mask) => mask === 0)).toBe(true);
      const two = lost(1);
      two.run(20);
      expect(two.seen.at(-1)).toMatchObject({ phase: "continuing", missing: 2 });
    });

    it("types the name after a high score, but not the partner's", () => {
      const naming = { ...FIGHT, 0xc09e: [5] };
      const mine = setup(0, naming);
      mine.run(60);
      expect(mine.count(mine.run(40), "b1")).toBe(20);
      const other = setup(1, naming);
      other.run(60);
      expect(other.run(40).every((mask) => mask === 0)).toBe(true);
    });

    it("does not take the title screen or the demo for a game", () => {
      for (const memory of [{ ...FIGHT, 0xc029: [2] }, { ...FIGHT, 0xc02e: [0x20] }]) {
        expect(TOUCH_GAMES.rygar!.read(core(memory), 0)).toMatchObject({
          playing: false,
          drives: false,
        });
      }
    });
  });

  describe("Guerrilla War", () => {
    const map = TOUCH_GAMES.gwar!;
    const setup = playerOf(map);
    /** Player 1 is on foot and player 2 is out. */
    const FIGHT = { 0xe3ad: [0x88], 0xe3bd: [0], 0xe3ec: [3], 0xe421: [0xff] };
    const both = { ...FIGHT, 0xe421: [0], 0xe450: [2] };
    const { b1, b5, b6, right } = BUTTON_BITS;

    it("reads each player's aim, on foot and in a tank, and the credits", () => {
      const machine = core({ ...both, 0xe3aa: [0x12], 0xe3d3: [0xe], 0xe437: [6] });
      expect(map.read(machine, 0)).toEqual({
        playing: true, ship: null, drives: true, credits: 12, aim: 7,
      });
      expect(map.read(machine, 1).aim).toBe(3);
      machine.ram.set(0xe3bd, 1);
      expect(map.read(machine, 0)).toMatchObject({ playing: true, aim: 7, holdFire: true });
    });

    it("does not take the title, the countdown or the demo for a game", () => {
      for (const step of [0, 0x20, 4, 6, 0x22, 0xa2]) {
        const machine = core({ ...both, 0xe3ad: [step] });
        for (const slot of [0, 1]) {
          expect(map.read(machine, slot)).toMatchObject({ playing: false, drives: false });
        }
      }
    });

    it("does not take the memory test for a game", () => {
      for (const byte of [0x55, 0xaa, 0xff]) {
        const machine = core({ 0xe3aa: Array(200).fill(byte) });
        expect(map.read(machine, 0)).toMatchObject({ playing: false, drives: false });
      }
    });

    it("keeps the coin until the memory test is over", () => {
      const g = setup(0, { 0xe3aa: [0xff] });
      g.player.coin();
      g.player.start();
      expect(g.run(200).every((mask) => mask === 0)).toBe(true);
      g.set(0xe3aa, 0);
      expect(g.count(g.run(80), "coin")).toBeGreaterThan(0);
      g.set(0xe3aa, 1);
      expect(g.count(g.run(80), "start")).toBeGreaterThan(0);
    });

    it("turns the gun where he runs, and elsewhere with a second finger", () => {
      const g = setup(0, FIGHT);
      g.run(60);
      g.controls.down(1, { x: 50, y: 250 }, 0);
      g.controls.move(1, { x: 70, y: 250 });
      expect(g.run(1)[0]! & (right | b5 | b6)).toBe(right | b6);
      g.set(0xe3d3, 4);
      g.run(5);
      expect(g.run(1)[0]! & (right | b5 | b6)).toBe(right);
      g.controls.down(2, { x: 150, y: 250 }, 0);
      g.controls.move(2, { x: 150, y: 230 });
      expect(g.run(1)[0]! & (right | b5 | b6)).toBe(right | b5);
      expect(g.count(g.run(20), "b2")).toBe(0);
    });

    it("throws a grenade when a second finger taps, and runs on", () => {
      const g = setup(0, FIGHT);
      g.run(60);
      g.controls.down(1, { x: 50, y: 250 }, 0);
      g.controls.move(1, { x: 70, y: 250 });
      g.controls.down(2, { x: 150, y: 250 }, 0);
      expect(g.count(g.run(20), "b2")).toBe(0);
      g.controls.up(2, 100);
      const masks = g.run(20);
      expect(g.count(masks, "b2")).toBe(4);
      expect(g.count(masks, "right")).toBe(20);
    });

    it("taps to fire on foot, and holds the button in a tank", () => {
      const g = setup(0, FIGHT);
      g.run(60);
      expect(g.count(g.run(40), "b1")).toBe(20);
      g.set(0xe3bd, 1);
      expect(g.count(g.run(40), "b1")).toBe(40);
    });

    it("writes the name after a high score, and pays only after that", () => {
      const g = setup(0, FIGHT, true);
      g.run(80);
      g.set(0xe3ec, 0);
      const typing = g.run(300);
      expect(g.count(typing.slice(20), "b1")).toBe(140);
      expect(g.count(typing, "coin") + g.count(typing, "start")).toBe(0);
      g.set(0xe3bd, 0xff);
      g.set(0xe3ad, 0x20);
      const after = g.run(200);
      // Button 1 would cut the countdown short.
      expect(after.every((mask) => (mask & b1) === 0)).toBe(true);
      expect(g.count(after, "coin")).toBeGreaterThan(0);
    });

    it("asks player 2 for one coin, which pays for both", () => {
      const g = setup(1, {});
      g.run(80);
      expect(g.seen.at(-1)).toMatchObject({ missing: 1 });
      g.player.coin();
      g.run(5);
      expect(g.seen.at(-1)).toMatchObject({ missing: 0, credits: 2 });
      g.set(0xe3aa, 2);
      g.run(80);
      expect(g.seen.at(-1)).toMatchObject({ missing: 0, credits: 2 });
      const one = setup(1, { 0xe3aa: [1] });
      one.run(80);
      expect(one.seen.at(-1)).toMatchObject({ missing: 1 });
      // Player 1 plays, so player 2 pays for one.
      for (const [addr, byte] of [[0xe3ad, 0x88], [0xe3ec, 3], [0xe421, 0xff]] as const) {
        one.set(addr, byte);
      }
      one.run(5);
      expect(one.seen.at(-1)).toMatchObject({ missing: 0 });
    });
  });
});
