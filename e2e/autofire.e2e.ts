/**
 * The auto-fire toggle against a real core (left Ctrl / the pad's X): on the
 * title screen the port must stay empty (the game-state gate), in play the
 * ship must fire on its own, and toggling back off must quiet the port again.
 * The pad's X toggles only the slot its pad is assigned to.
 *
 * It looks at the game's input ports in the core's state dump, like
 * play-alone.e2e.ts. Needs the built core and ROM (both gitignored), so it is
 * skipped in CI.
 * Run: pnpm --filter @wma/e2e test:e2e autofire.e2e.ts
 *
 * Timing notes from probing the real core: after start, the ship's "flying"
 * flag (the gate's open condition) is set only a few game-seconds in, and the
 * dev machine runs at roughly 0.4x real time, so the in-play polls are
 * generous. Coin and start are held down for a second, because a quicker
 * press is missed by the 16 ms input sampler. Raiden takes player two in only
 * when both have a coin and player one also starts, so the two-player test
 * coins both, starts pad one's player first, then the keyboard's.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, type Page } from "@playwright/test";

const here = dirname(fileURLToPath(import.meta.url));
const games = JSON.parse(
  readFileSync(resolve(here, "../packages/web/public/games.json"), "utf8"),
) as { driver: string; coreVersion: string }[];

interface PadButton {
  pressed: boolean;
  touched: boolean;
  value: number;
}
interface Pad {
  buttons: PadButton[];
}
interface PlayWindow {
  __WMA_CORE__?: {
    debugInfo(): string;
    readMemory(space: string, region: string, addr: number, count: number): Uint8Array;
  };
  Module: {
    HEAPU8: Uint8Array;
    _malloc(size: number): number;
    _free(at: number): void;
    _netplay_debug_state(at: number, size: number): number;
  };
  __PADS__: Pad[];
}

/** b1's bit number in the dump (docs/contracts/input-packet.md). */
const B1 = 4;

/**
 * Player `player`'s controls held by the game, by bit, read straight from the
 * module as play-alone.e2e.ts does for p=0. The dump labels a field by its
 * MAME port player; b1 carries the right one (raiden's player-two controls
 * use PORT_PLAYER), which is all this test needs.
 */
const held = (page: Page, player: 0 | 1): Promise<number[]> =>
  page.evaluate(({ player }) => {
    const { Module } = window as unknown as PlayWindow;
    const size = 1 << 18;
    const at = Module._malloc(size);
    const length = Module._netplay_debug_state(at, size);
    const dump = new TextDecoder().decode(Module.HEAPU8.slice(at, at + length));
    Module._free(at);
    return [...dump.matchAll(new RegExp(`^F b=(\\d+) p=${player} .*\\blast=(\\d)`, "gm"))]
      .filter((field) => field[2] === "1")
      .map((field) => Number(field[1]));
  }, { player });

const bothPorts = (page: Page): Promise<[number[], number[]]> =>
  Promise.all([held(page, 0), held(page, 1)]);

const emulatedSeconds = (page: Page): Promise<number> =>
  page.evaluate(() =>
    Number(
      /t=(\d+\.\d+)/.exec((window as unknown as PlayWindow).__WMA_CORE__?.debugInfo() ?? "")?.[1] ??
        0,
    ),
  );

/** Raiden's per-player record: bit 0 of the flags is in-game, the kind at
 *  +0xa is non-zero once the ship flies (the gate's open condition). */
const raidenFlying = (page: Page, slot: 0 | 1): Promise<boolean> =>
  page.evaluate((slot) => {
    const core = (window as unknown as PlayWindow).__WMA_CORE__;
    if (!core) return false;
    const b = (addr: number) => core.readMemory(":maincpu", "program", addr, 1)[0]!;
    const record = 0x11ba + slot * 0x70;
    return (b(record) & 1) !== 0 && b(record + 0xa) !== 0;
  }, slot);

const skipIfMissing = ({ driver, coreVersion }: { driver: string; coreVersion: string }): void => {
  test.skip(
    !existsSync(resolve(here, `../packages/web/public/static/cores/${driver}/${coreVersion}`)) ||
      !existsSync(resolve(here, `../roms/${driver}.zip`)),
    `missing core/ROM for ${driver}`,
  );
};

/** `count` standard-mapping pads; they assign to slots 0, 1, ... in order. */
const connectPads = (page: Page, count: number): Promise<unknown> =>
  page.addInitScript((count) => {
    const pads = Array.from({ length: count }, (_, index) => ({
      id: `test pad ${index}`,
      index,
      connected: true,
      mapping: "standard",
      timestamp: 0,
      buttons: Array.from({ length: 17 }, () => ({ pressed: false, touched: false, value: 0 })),
      axes: [0, 0, 0, 0],
    }));
    (window as unknown as { __PADS__: Pad[] }).__PADS__ = pads;
    navigator.getGamepads = () => pads as unknown as (Gamepad | null)[];
  }, count);

const padButton = (page: Page, pad: number, index: number, pressed: boolean): Promise<void> =>
  page.evaluate(
    ([pad, index, on]) => {
      (window as unknown as { __PADS__: Pad[] }).__PADS__[pad]!.buttons[index]!.pressed = on;
    },
    [pad, index, pressed] as const,
  );

const padToggle = (page: Page, pad: number): Promise<void> =>
  page.evaluate((pad) => {
    (window as unknown as { __PADS__: Pad[] }).__PADS__[pad]!.buttons[2]!.pressed = true;
  }, pad).then(() => page.waitForTimeout(200)).then(() => padButton(page, pad, 2, false));

/** One second is many sampler frames; the game is guaranteed to see it. */
const holdKey = async (page: Page, key: string): Promise<void> => {
  await page.keyboard.down(key);
  await page.waitForTimeout(1000);
  await page.keyboard.up(key);
};
const holdPad = async (page: Page, pad: number, index: number): Promise<void> => {
  await padButton(page, pad, index, true);
  await page.waitForTimeout(1000);
  await padButton(page, pad, index, false);
};

const raiden = games.find(({ driver }) => driver === "raiden");
if (!raiden) throw new Error("raiden is missing from games.json");

test("raiden: left Ctrl toggles the keyboard player's auto-fire", async ({ page }) => {
  skipIfMissing(raiden);
  await page.goto(`/#/game/raiden`);
  await expect.poll(() => emulatedSeconds(page), { timeout: 120_000 }).toBeGreaterThan(1);

  // On: the title screen has no ship, so the gate keeps the port empty.
  await page.keyboard.down("ControlLeft");
  await page.keyboard.up("ControlLeft");
  await page.waitForTimeout(500);
  expect(await held(page, 0)).toEqual([]);

  // A coin and start: the ship spawns and fires on its own.
  await holdKey(page, "Digit5");
  await holdKey(page, "Digit1");
  await expect
    .poll(() => held(page, 0), { timeout: 120_000, message: "auto-fire taps b1 in play" })
    .toContain(B1);

  // Off: the port goes quiet again.
  await page.keyboard.down("ControlLeft");
  await page.keyboard.up("ControlLeft");
  await expect.poll(() => held(page, 0), { timeout: 30_000, message: "auto-fire off" }).toEqual([]);
});

test("raiden: the pad's X toggles only its own slot", async ({ page }) => {
  skipIfMissing(raiden);
  // Pad 0 takes slot 0 (P1 keeps its keyboard too); pad 1 fills slot 1.
  await connectPads(page, 2);
  await page.goto(`/#/game/raiden`);
  await expect.poll(() => emulatedSeconds(page), { timeout: 120_000 }).toBeGreaterThan(1);

  // A rising edge of X on pad 1 turns slot 1 on; the title gate keeps it quiet.
  await padToggle(page, 1);
  await page.waitForTimeout(300);
  expect(await bothPorts(page)).toEqual([[], []]);

  // Both players in: coins for both, pad 1's start first, then the keyboard's
  // (raiden only takes player two in that order).
  await holdKey(page, "Digit5");
  await holdPad(page, 1, 8);
  await holdPad(page, 1, 9);
  await holdKey(page, "Digit1");
  await expect
    .poll(() => raidenFlying(page, 1), {
      timeout: 120_000,
      message: "player 2's ship flies",
    })
    .toBe(true);
  await expect
    .poll(() => bothPorts(page), {
      timeout: 30_000,
      message: "slot 1 auto-fires in play while slot 0 stays quiet",
    })
    .toEqual([[], [B1]]);

  // X again: slot 1 goes off, whatever slot 0 does.
  await padToggle(page, 1);
  await expect
    .poll(() => bothPorts(page), { timeout: 30_000, message: "slot 1 auto-fire off" })
    .toEqual([[], []]);
});
