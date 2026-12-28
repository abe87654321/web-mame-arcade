import { describe, expect, it } from "vitest";
import { CoreCapabilityError } from "../core/errors";
import { BUTTON_BITS } from "../input/buttons";
import { createTouchControls } from "../input/touch";
import { createPacer } from "../netplay/pacer";
import { createTouchGame, TOUCH_GAMES, type TouchPhase } from "./touch-game";

const map = TOUCH_GAMES.raiden!;

/** Raiden's work RAM, as far as the controls read it. */
function setup() {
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
    poke(0xba9, 0);
  };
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
    expect(map.read(core)).toEqual({ playing: true, ship: { x: 112, y: 209 }, credits: 0 });
    ram[0x11c4] = 0;
    expect(map.read(core)).toEqual({ playing: true, ship: null, credits: 0 });
    ram[0xba9] = 2;
    expect(map.read(core).playing).toBe(false);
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
      expect(held(g.run(80), "coin")).toBe(0);
      const masks = g.run(20);
      expect(held(masks, "coin")).toBe(auto ? 4 : 0);
      expect(g.phases).toEqual(auto ? ["playing", "ready", "starting"] : ["playing", "ready"]);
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
    const g = setup();
    g.setReady(false);
    expect(g.run(5)).toEqual([]);
    g.setReady(true);
    expect(g.run(5)).toHaveLength(5);
    // The title screen goes on, so that it can take a coin.
    g.game.pause(true);
    expect(g.run(5, BUTTON_BITS.left)).toEqual(Array(5).fill(BUTTON_BITS.left));
    g.play();
    g.run(1);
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
