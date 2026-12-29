import { describe, expect, it } from "vitest";
import { CoreCapabilityError } from "../core/errors";
import { BUTTON_BITS } from "../input/buttons";
import { createStreamTouch, readTouchMessage, readTouchReport, type TouchReport } from "./stream-touch";
import { TOUCH_GAMES } from "./touch-maps";

const map = TOUCH_GAMES.raiden!;
const SETTINGS = { t: "settings", sensitivity: 1, speed: 1, autoContinue: false };

/** Raiden with player 2's ship in the air, and a network that delays each message. */
function setup(game = map) {
  const ram = new Uint8Array(0x2000);
  const put = (addr: number, word: number): void => {
    ram[addr] = word & 0xff;
    ram[addr + 1] = word >> 8;
  };
  const ship = 0x11ba + 0x70;
  put(ship, 0x1201);
  put(ship + 2, 176);
  put(ship + 4, 250);
  put(ship + 0xa, 0x408);
  put(0xd4c, 48);
  put(0xd4e, 200);
  let clock = 5000;
  let frame = 0;
  let broken = false;
  const sent: [number, TouchReport][] = [];
  const touch = createStreamTouch({
    core: {
      readMemory: (_cpu, _space, addr, len) => {
        if (broken) throw new CoreCapabilityError("readMemory", "test");
        return ram.slice(addr, addr + len);
      },
    },
    map: game,
    now: () => clock,
    send: (slot, report) => sent.push([slot, report]),
  });
  const run = (frames: number, slot = 1): number[] =>
    Array.from({ length: frames }, () => {
      clock += 16;
      return touch.buttons(slot, frame++, 0);
    });
  return { touch, run, sent, wait: (ms: number) => (clock += ms), breakCore: () => (broken = true) };
}

describe("stream touch", () => {
  it("leaves a player without fingers alone", () => {
    const g = setup();
    g.touch.receive(1, { t: "coin" });
    expect(g.touch.buttons(1, 0, 0x10)).toBe(0x10);
    expect(g.sent).toEqual([]);
  });

  it("steers a guest's ship and tells its phone about the game", () => {
    const g = setup();
    g.touch.receive(1, SETTINGS);
    expect(g.sent).toEqual([[1, { t: "state", phase: "ready", credits: 0, missing: 1 }]]);
    g.run(20);
    expect(g.sent.at(-1)![1].phase).toBe("playing");
    g.touch.receive(1, { t: "down", id: 7, at: { x: 50, y: 250 }, time: 100 });
    g.run(6);
    g.touch.receive(1, { t: "move", id: 7, at: { x: 90, y: 250 } });
    expect(g.run(4).every((mask) => mask & BUTTON_BITS.right)).toBe(true);
    // Player 1 is not steered by it.
    expect(g.run(1, 0)).toEqual([0]);
  });

  it("measures a tap on the phone's clock, however late its messages come", () => {
    const g = setup();
    g.touch.receive(1, SETTINGS);
    g.run(20);
    g.touch.receive(1, { t: "down", id: 1, at: { x: 40, y: 200 }, time: 100 });
    g.wait(400);
    g.touch.receive(1, { t: "up", id: 1, time: 180, cancelled: false });
    expect(g.run(4).some((mask) => mask & BUTTON_BITS.left)).toBe(true);
  });

  it("takes two taps for a double tap by the phone's clock, and reports the fire", () => {
    const g = setup({ ...map, doubleTap: true });
    g.touch.receive(1, SETTINGS);
    g.run(20);
    expect(g.sent.at(-1)![1].firing).toBe(true);
    const tap = (time: number): void => {
      g.touch.receive(1, { t: "down", id: 1, at: { x: 40, y: 200 }, time });
      g.touch.receive(1, { t: "up", id: 1, time: time + 80, cancelled: false });
    };
    tap(100);
    // The network holds the second one up.
    g.wait(500);
    tap(300);
    g.run(1);
    expect(g.sent.at(-1)![1]).toMatchObject({ phase: "playing", firing: false });
  });

  it("forgets a guest that is gone", () => {
    const g = setup();
    g.touch.receive(1, SETTINGS);
    g.run(20);
    g.touch.drop(1);
    expect(g.run(10).every((mask) => mask === 0)).toBe(true);
  });

  it("keeps the game running on a core whose memory cannot be read", () => {
    const g = setup();
    g.touch.receive(1, SETTINGS);
    g.breakCore();
    expect(g.touch.buttons(1, 0, 0x10)).toBe(0x10);
  });

  it("drops what is not a message and limits the settings", () => {
    for (const data of [
      null, 3, "down", {}, { t: "fly" }, { t: "down", id: 1, time: 2 },
      { t: "move", id: 1, at: { x: "1", y: 2 } }, { t: "up", id: 1, time: Infinity },
      { t: "settings", speed: 1 },
    ]) {
      expect(readTouchMessage(data)).toBeNull();
    }
    expect(readTouchMessage({ t: "settings", sensitivity: 99, speed: 0 })).toEqual({
      t: "settings", sensitivity: 3, speed: 0.3, autoContinue: false,
    });
    expect(readTouchReport({ t: "state", phase: "won", credits: 1, missing: 0 })).toBeNull();
    const report = { t: "state", phase: "playing", credits: 1, missing: 0 };
    expect(readTouchReport(report)).toEqual(report);
    expect(readTouchReport({ ...report, phase: "asked", firing: false })).toMatchObject({
      phase: "asked", firing: false,
    });
    expect(readTouchReport({ ...report, firing: 1 })).toEqual(report);
  });
});
