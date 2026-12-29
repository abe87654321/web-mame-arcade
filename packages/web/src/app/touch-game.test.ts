import { describe, expect, it } from "vitest";
import { CoreCapabilityError } from "../core/errors";
import { BUTTON_BITS } from "../input/buttons";
import { createTouchControls } from "../input/touch";
import { createPacer, type Pacer } from "../netplay/pacer";
import { createTouchGame, createTouchMatchPlayer, type TouchPhase } from "./touch-game";
import { TOUCH_GAMES } from "./touch-maps";

const map = TOUCH_GAMES.raiden!;

/** Raiden's work RAM, as far as the controls read it. */
function setup(started = true) {
  const ram = new Uint8Array(0x2000);
  const poke = (addr: number, word: number): void => {
    ram[addr] = word & 0xff;
    ram[addr + 1] = (word >> 8) & 0xff;
  };
  const masks: number[] = [];
  const phases: TouchPhase[] = [];
  let credits = 0;
  let auto = false;
  let ready = true;
  let clock = 0;
  const controls = createTouchControls({
    ...map,
    settings: () => ({ sensitivity: 1, speed: 1 }),
  });
  const game = createTouchGame({
    core: {
      step: (frame, inputs) => {
        expect(frame).toBe(masks.length);
        masks.push(inputs[0]);
      },
      save: () => ram.slice(),
      load: () => Promise.resolve(),
      readMemory: (_cpu, _space, addr, len) => {
        if (!ready) throw new Error("netplay_read_bytes failed");
        return ram.slice(addr, addr + len);
      },
    },
    map,
    controls,
    pacer: createPacer({ frameMs: 10, now: () => clock, maxDebt: 2 }),
    now: () => clock,
    autoContinue: () => auto,
    enemySpeed: () => 1,
    onChange: (phase, count) => {
      if (phase !== (phases.at(-1) ?? "ready")) phases.push(phase);
      credits = count;
    },
  });
  const run = (frames: number, buttons = 0): number[] => {
    const from = masks.length;
    for (let i = 0; i < frames; i += 1) {
      game.tick(buttons);
      clock += 10;
    }
    return masks.slice(from);
  };
  /** Player 1 in a paid game, at the start position of the first stage. */
  const play = (): void => {
    poke(0x11ba, 0x1201);
    poke(0x11bc, 0xb0);
    poke(0x11be, 0xfa);
    poke(0x11c4, 0x0308);
    poke(0xd4c, 0x30);
    poke(0xd4e, 0xcb);
    poke(0x40a, 0);
  };
  // The game has done its memory test, and stands on its title screen.
  if (started) run(60);
  return {
    game,
    controls,
    run,
    play,
    poke,
    phases,
    credits: () => credits,
    setAuto: (on: boolean) => (auto = on),
    setReady: (on: boolean) => (ready = on),
  };
}

const held = (masks: number[], button: keyof typeof BUTTON_BITS): number =>
  masks.filter((mask) => mask & BUTTON_BITS[button]).length;

describe("touch game", () => {
  it("reads Raiden's ship position on the screen", () => {
    const ram = new Uint8Array(0x2000);
    ram.set([0x01, 0x12, 0xb0, 0x00, 0xfa, 0x00, 0x5a, 0x0d, 0xd0, 0x0e, 0x08, 0x03], 0x11ba);
    ram.set([0x30, 0x00, 0xcb, 0x00], 0xd4c);
    const core = {
      readMemory: (_c: string, _s: string, addr: number, len: number) => ram.slice(addr, addr + len),
    };
    expect(map.read(core, 0)).toEqual({ playing: true, ship: { x: 112, y: 209 }, credits: 0 });
    ram[0x11c4] = 0;
    expect(map.read(core, 0)).toEqual({ playing: true, ship: null, credits: 0 });
    ram[0x40a] = 4;
    expect(map.read(core, 0).playing).toBe(false);
  });

  it("inserts a coin until the game counts it, then presses Start until it runs", () => {
    const g = setup();
    g.game.start();
    expect(g.run(40).every((mask) => mask === 0)).toBe(true);
    g.game.coin();
    expect(g.credits()).toBe(1);
    // Not counted, so it goes in again.
    expect(held(g.run(40), "coin")).toBe(8);
    g.poke(0x404, 1);
    expect(held(g.run(100), "coin")).toBe(0);
    expect(g.credits()).toBe(1);
    g.game.start();
    expect(held(g.run(60), "start")).toBe(8);
    g.poke(0x404, 0);
    g.play();
    expect(held(g.run(60), "start")).toBe(0);
    expect(g.phases).toEqual(["starting", "playing"]);
    expect(g.credits()).toBe(0);
  });

  it("does not take a memory test for a coin or a game", () => {
    const g = setup(false);
    g.setAuto(true);
    g.game.coin();
    g.run(2);
    // Patterns that stay for a while, and one that comes and goes.
    g.poke(0x404, 0x55);
    g.play();
    g.run(5);
    g.poke(0x40a, 4);
    g.run(30);
    for (const pattern of [1, 2, 4, 8]) {
      g.poke(0x404, pattern);
      g.run(20);
    }
    g.poke(0x404, 0);
    expect(held(g.run(55), "coin")).toBe(0);
    expect(g.phases).toEqual([]);
    expect(held(g.run(60), "coin")).toBeGreaterThan(0);
    g.poke(0x404, 1);
    g.run(40);
    expect(held(g.run(60), "coin")).toBe(0);
    expect(g.credits()).toBe(1);
  });

  it("takes over credits that were paid before it could count them", () => {
    const g = setup(false);
    g.poke(0x404, 6);
    g.run(80);
    expect(g.credits()).toBe(6);
    // Nor does it lose count when many go in at the same moment.
    g.poke(0x404, 15);
    g.run(80);
    expect(g.credits()).toBe(15);
  });

  it("fires by itself during a game only, and drops one bomb per press", () => {
    const g = setup();
    expect(held(g.run(20), "b1")).toBe(0);
    g.play();
    expect(held(g.run(40), "b1")).toBe(20);
    g.controls.down(1, { x: 10, y: 10 }, 0);
    g.controls.down(2, { x: 90, y: 10 }, 0);
    expect(held(g.run(60), "b2")).toBe(4);
    expect(held(g.run(60), "b2")).toBe(0);
  });

  it("continues a lost game by itself only when that is on", () => {
    for (const auto of [false, true]) {
      const g = setup();
      g.setAuto(auto);
      g.run(200);
      expect(g.phases).toEqual([]);
      g.play();
      g.run(20);
      g.poke(0x11ba, 0);
      expect(held(g.run(90), "coin")).toBe(0);
      const masks = g.run(20);
      expect(held(masks, "coin")).toBe(auto ? 4 : 0);
      expect(g.phases).toEqual(auto ? ["playing", "continuing", "starting"] : ["playing", "ready"]);
    }
  });

  it("uses a credit that is already there to continue", () => {
    const g = setup();
    g.setAuto(true);
    g.poke(0x404, 1);
    g.play();
    g.run(20);
    g.poke(0x11ba, 0);
    const masks = g.run(200);
    expect(held(masks, "coin")).toBe(0);
    expect(held(masks, "start")).toBeGreaterThan(0);
  });

  it("waits while MAME loads, and stands still while a game is paused", () => {
    const g = setup(false);
    g.setReady(false);
    expect(g.run(5)).toEqual([]);
    g.setReady(true);
    expect(g.run(5)).toHaveLength(5);
    // The title screen goes on, so that it can take a coin.
    g.game.pause(true);
    expect(g.run(5, BUTTON_BITS.left)).toEqual(Array(5).fill(BUTTON_BITS.left));
    g.play();
    g.run(8);
    expect(g.run(5)).toEqual([]);
    g.game.pause(false);
    expect(g.run(5)).toHaveLength(5);
  });

  it("reports a core that cannot read memory", () => {
    const game = createTouchGame({
      core: {
        step: () => {},
        save: () => new Uint8Array(0),
        load: () => Promise.resolve(),
        readMemory: () => {
          throw new CoreCapabilityError("readMemory", "T32b");
        },
      },
      map,
      controls: createTouchControls({ ...map, settings: () => ({ sensitivity: 1, speed: 1 }) }),
      pacer: createPacer({ frameMs: 10, now: () => 0, maxDebt: 2 }),
      now: () => 0,
      autoContinue: () => false,
      enemySpeed: () => 1,
      onChange: () => {},
    });
    expect(() => game.tick(0)).toThrow(CoreCapabilityError);
  });
});

describe("touch match player", () => {
  /** Player two in a match that runs buttons `delay` frames after they are sent. */
  function match(delay: number) {
    const ram = new Uint8Array(0x2000);
    const put = (addr: number, word: number): void => {
      ram[addr] = word & 0xff;
      ram[addr + 1] = (word >> 8) & 0xff;
    };
    const ship = 0x11ba + 0x70;
    let x = 176;
    let y = 250;
    put(ship, 0x1201);
    put(ship + 0xa, 0x408);
    put(0xd4c, 48);
    put(0xd4e, 200);
    const sent = new Map<number, number>();
    let frame = 0;
    let clock = 0;
    const controls = createTouchControls({
      ...map,
      settings: () => ({ sensitivity: 1, speed: 1 }),
    });
    const player = createTouchMatchPlayer({
      core: { readMemory: (_cpu, _space, addr, len) => ram.slice(addr, addr + len) },
      map,
      controls,
      slot: () => 1,
      nextFrame: () => frame,
      now: () => clock,
      onChange: () => {},
      autoContinue: () => false,
    });
    const place = (): { x: number; y: number } => ({ x: x - 48 - 16, y: 256 - (y - 200) });
    const run = (frames: number): { x: number; y: number }[] =>
      Array.from({ length: frames }, () => {
        put(ship + 2, x);
        put(ship + 4, y);
        sent.set(frame + delay, player.buttons(frame + delay, 0));
        const mask = sent.get(frame) ?? 0;
        if (mask & BUTTON_BITS.left) x -= 2;
        if (mask & BUTTON_BITS.right) x += 2;
        // One pixel and two in turn, as Raiden does.
        if (mask & BUTTON_BITS.up) y += 1 + (frame % 2);
        if (mask & BUTTON_BITS.down) y -= 1 + (frame % 2);
        frame += 1;
        clock += 16;
        return place();
      });
    return { controls, run, sent, place };
  }

  it.each([0, 3, 8])("stops at the finger when buttons count %i frames later", (delay) => {
    const g = match(delay);
    g.run(5);
    const from = g.place();
    g.controls.down(1, { x: 50, y: 250 }, 80);
    g.run(5);
    g.controls.move(1, { x: 90, y: 210 });
    const path = g.run(80);
    const wanted = { x: from.x + 40, y: from.y - 40 };
    // It never flies past, and then it stays.
    expect(Math.max(...path.map((at) => at.x))).toBeLessThanOrEqual(wanted.x + 1);
    expect(Math.min(...path.map((at) => at.y))).toBeGreaterThanOrEqual(wanted.y - 1);
    for (const at of path.slice(-20)) {
      expect(Math.abs(at.x - wanted.x)).toBeLessThanOrEqual(1);
      expect(Math.abs(at.y - wanted.y)).toBeLessThanOrEqual(1);
    }
  });

  it("fires and bombs for player two", () => {
    const g = match(3);
    g.run(40);
    g.controls.down(1, { x: 50, y: 250 }, 0);
    g.controls.down(2, { x: 90, y: 250 }, 0);
    g.run(40);
    const masks = [...g.sent.values()];
    expect(held(masks, "b1")).toBe(40);
    expect(held(masks, "b2")).toBe(4);
  });
});

describe("a game with a slow stick", () => {
  /** Tiger-Heli: a direction moves the ship from its second frame on, and shows a frame later. */
  function heli(speed: number, delay: number | null) {
    const ram = new Uint8Array(0x10000);
    ram[0xc228] = 1;
    ram[0xc22b] = 1;
    ram[0xc253] = 0x80;
    ram[0xc803] = 1;
    let x = 60 * 128;
    let shown = x;
    let last = 0;
    let frame = 0;
    let clock = 0;
    const tigerh = TOUCH_GAMES.tigerh!;
    const step = (mask: number): void => {
      shown = x;
      const both = mask & last;
      if (both & BUTTON_BITS.right) x += 230;
      if (both & BUTTON_BITS.left) x -= 230;
      last = mask;
      ram[0xc251] = shown & 0xff;
      ram[0xc252] = shown >> 8;
      frame += 1;
      clock += 16;
    };
    ram[0xc24f] = 40;
    const controls = createTouchControls({
      ...tigerh,
      settings: () => ({ sensitivity: 1, speed }),
    });
    const common = {
      map: tigerh,
      controls,
      now: () => clock,
      onChange: () => {},
      autoContinue: () => false,
    };
    const readMemory = (_cpu: string, _space: string, addr: number, len: number) =>
      ram.slice(addr, addr + len);
    if (delay === null) {
      const game = createTouchGame({
        ...common,
        core: {
          step: (_frame, inputs) => step(inputs[0]),
          save: () => new Uint8Array(),
          load: () => Promise.resolve(),
          readMemory,
        },
        pacer: { due: () => 1, consume: () => {}, reset: () => {} } as unknown as Pacer,
        enemySpeed: () => 1,
      });
      const run = (frames: number) =>
        Array.from({ length: frames }, () => (game.tick(0), shown / 128));
      return { controls, run };
    }
    const sent = new Map<number, number>();
    const player = createTouchMatchPlayer({
      ...common,
      core: { readMemory },
      slot: () => 0,
      nextFrame: () => frame,
    });
    const run = (frames: number) =>
      Array.from({ length: frames }, () => {
        sent.set(frame + delay, player.buttons(frame + delay, 0));
        step(sent.get(frame) ?? 0);
        return shown / 128;
      });
    return { controls, run };
  }

  it.each([null, 0, 3])("rests under the finger, alone and online (%s)", (delay) => {
    const g = heli(1, delay);
    g.run(20);
    g.controls.down(1, { x: 50, y: 250 }, 320);
    g.run(20);
    g.controls.move(1, { x: 80, y: 250 });
    const path = g.run(120);
    expect(Math.max(...path)).toBeLessThanOrEqual(92);
    const rest = path.slice(-40);
    expect(Math.max(...rest) - Math.min(...rest)).toBe(0);
    expect(Math.abs(rest[0]! - 90)).toBeLessThanOrEqual(2);
  });

  it("still moves at a low top speed", () => {
    const g = heli(0.3, null);
    g.run(20);
    g.controls.down(1, { x: 50, y: 250 }, 320);
    g.run(20);
    g.controls.move(1, { x: 200, y: 250 });
    const path = g.run(100);
    const share = (path.at(-1)! - path[0]!) / 100 / (230 / 128);
    expect(share).toBeGreaterThan(0.2);
    expect(share).toBeLessThan(0.4);
  });
});
