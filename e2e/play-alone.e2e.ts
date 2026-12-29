/**
 * Play alone on a computer with the page's own controls (T78): the buttons that
 * the Controls panel names, on the keyboard and on a gamepad, must be the ones
 * the game gets. MAME's own keys (Ctrl and Alt fire) must not play too.
 *
 * It looks at the game's input ports in the core's state dump. Needs the built
 * cores and ROMs (both gitignored), so it is skipped in CI.
 * Run: pnpm --filter @wma/e2e test:e2e play-alone.e2e.ts
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, type Page } from "@playwright/test";

const here = dirname(fileURLToPath(import.meta.url));
const games = JSON.parse(
  readFileSync(resolve(here, "../packages/web/public/games.json"), "utf8"),
) as { driver: string; coreVersion: string }[];

interface PlayWindow {
  __WMA_CORE__?: { debugInfo(): string };
  Module: {
    HEAPU8: Uint8Array;
    _malloc(size: number): number;
    _free(at: number): void;
    _netplay_debug_state(at: number, size: number): number;
  };
  __PAD__: { buttons: { pressed: boolean; value: number }[]; axes: number[] };
}

/** Bits of docs/contracts/input-packet.md. */
const BIT = { up: 0, left: 2, b1: 4, b2: 5, coin: 11 };

/**
 * Player 1's controls in the game, by bit; `down` for those that are held. Read
 * straight from the module: Tank Force's dump is longer than `debugState()` gives.
 */
const controls = (page: Page, down: boolean): Promise<number[]> =>
  page.evaluate((onlyDown) => {
    const { Module } = window as unknown as PlayWindow;
    const size = 1 << 18;
    const at = Module._malloc(size);
    const length = Module._netplay_debug_state(at, size);
    const dump = new TextDecoder().decode(Module.HEAPU8.slice(at, at + length));
    Module._free(at);
    return [...dump.matchAll(/^F b=(\d+) p=0 .*\blast=(\d)/gm)]
      .filter((field) => !onlyDown || field[2] === "1")
      .map((field) => Number(field[1]));
  }, down);
const held = (page: Page): Promise<number[]> => controls(page, true);

const emulatedSeconds = (page: Page): Promise<number> =>
  page.evaluate(() =>
    Number(
      /t=(\d+\.\d+)/.exec((window as unknown as PlayWindow).__WMA_CORE__?.debugInfo() ?? "")?.[1] ??
        0,
    ),
  );

for (const { driver, coreVersion } of games) {
  test(`${driver}: the keyboard and a gamepad play alone`, async ({ page }) => {
    test.skip(
      !existsSync(resolve(here, `../packages/web/public/static/cores/${driver}/${coreVersion}`)) ||
        !existsSync(resolve(here, `../roms/${driver}.zip`)),
      `missing core/ROM for ${driver}`,
    );
    await page.addInitScript(() => {
      const pad = {
        id: "test pad",
        index: 0,
        connected: true,
        mapping: "standard",
        timestamp: 0,
        buttons: Array.from({ length: 17 }, () => ({ pressed: false, touched: false, value: 0 })),
        axes: [0, 0, 0, 0],
      };
      (window as unknown as PlayWindow).__PAD__ = pad;
      navigator.getGamepads = () => [pad] as unknown as (Gamepad | null)[];
    });
    await page.goto(`/#/game/${driver}`);
    await expect.poll(() => emulatedSeconds(page), { timeout: 120_000 }).toBeGreaterThan(1);

    const buttons = await controls(page, false);
    expect(buttons, "the page gives the game its buttons").toContain(BIT.b1);
    const check = async (bit: number, press: () => Promise<unknown>, release: () => Promise<unknown>) => {
      // Not every game has a second button, and Gridlee has a trackball.
      if (!buttons.includes(bit)) return;
      await press();
      await expect.poll(() => held(page), { message: `bit ${bit} pressed` }).toEqual([bit]);
      await release();
      await expect.poll(() => held(page), { message: `bit ${bit} released` }).toEqual([]);
    };
    const key = (code: string) =>
      [() => page.keyboard.down(code), () => page.keyboard.up(code)] as const;
    const button = (index: number) => {
      const set = (pressed: boolean) => () =>
        page.evaluate(
          ([at, on]) => {
            (window as unknown as PlayWindow).__PAD__.buttons[at]!.pressed = on;
          },
          [index, pressed] as const,
        );
      return [set(true), set(false)] as const;
    };
    const stick = (axis: number, value: number) => {
      const set = (to: number) => () =>
        page.evaluate(
          ([at, position]) => {
            (window as unknown as PlayWindow).__PAD__.axes[at] = position;
          },
          [axis, to] as const,
        );
      return [set(value), set(0)] as const;
    };

    await check(BIT.b1, ...key("KeyZ"));
    await check(BIT.b2, ...key("KeyX"));
    await check(BIT.left, ...key("ArrowLeft"));
    await check(BIT.coin, ...key("Digit5"));
    await check(BIT.b1, ...button(0));
    await check(BIT.b2, ...button(1));
    await check(BIT.left, ...stick(0, -1));
    await check(BIT.up, ...stick(1, -1));

    // MAME's own fire keys are not in the Controls panel.
    await page.keyboard.down("ControlLeft");
    await page.keyboard.down("AltLeft");
    await page.waitForTimeout(300);
    expect(await held(page)).toEqual([]);
    await page.keyboard.up("AltLeft");
    await page.keyboard.up("ControlLeft");

    // The game runs at the arcade machine's speed, as far as this computer can.
    const from = { game: await emulatedSeconds(page), clock: Date.now() };
    await page.waitForTimeout(3000);
    const speed = (await emulatedSeconds(page)) - from.game;
    const seconds = (Date.now() - from.clock) / 1000;
    console.log(`${driver}: ${Math.round((100 * speed) / seconds)}% speed`);
    expect(speed / seconds).toBeLessThan(1.1);
  });
}
