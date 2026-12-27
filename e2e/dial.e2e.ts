/**
 * Rotary-joystick isolation (T63, `0013-netplay-dial.patch`). MAME reads a
 * positional dial from the local keyboard, and its default keys (Z/X, N/M) are
 * also this app's default fire keys. Before the patch, firing online turned the
 * dial on the firing player's machine only, which is a desync.
 *
 * Two tabs boot the same core, start from one snapshot (as a real match does,
 * T53) and are stepped with the same masks while one of them also holds the
 * physical keys. Their hashes must agree, and the wire's B5/B6 bits must be what
 * turns the dial. No relay match is started, so nothing else steps the cores.
 *
 * Needs the built WASM core and the ROM (both gitignored). Not part of CI.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, type Page } from "@playwright/test";
import { mintToken } from "./support/token";

const here = dirname(fileURLToPath(import.meta.url));

/** Catalogue drivers whose controls include a rotary joystick. */
const DIAL_DRIVERS = ["gwar"];
const B5 = 0x0100;
const B6 = 0x0200;
/** Long enough for the game to finish its self-test and read the controls. */
const BOOT = Number(process.env.WMA_DIAL_BOOT ?? 900);
/** ~15 dial positions: not a multiple of half a turn, so both directions differ. */
const SPAN = 100;

interface GameEntry {
  driver: string;
  coreVersion: string;
}
interface DialCore {
  step(frame: number, inputs: [number, number, number, number]): void;
  save(): Uint8Array;
  load(state: Uint8Array, frame: number): void;
  hash(): number;
}
type DialWindow = { __WMA_CORE__: DialCore };

const games = JSON.parse(
  readFileSync(resolve(here, "../packages/web/public/games.json"), "utf8"),
) as GameEntry[];

/** Step `count` frames from `first`, yielding so queued key events are handled. */
function run(page: Page, first: number, count: number, mask: number): Promise<number> {
  return page.evaluate(
    async ({ first, count, mask }) => {
      const core = (window as unknown as DialWindow).__WMA_CORE__;
      for (let frame = first; frame < first + count; frame++) {
        core.step(frame, [mask, mask, 0, 0]);
        if (frame % 4 === 0) await new Promise((done) => setTimeout(done, 0));
      }
      return core.hash();
    },
    { first, count, mask },
  );
}

const save = (page: Page): Promise<number[]> =>
  page.evaluate(() =>
    Array.from((window as unknown as DialWindow).__WMA_CORE__.save()),
  );

const load = (page: Page, state: number[], frame: number): Promise<void> =>
  page.evaluate(
    ({ state, frame }) =>
      (window as unknown as DialWindow).__WMA_CORE__.load(Uint8Array.from(state), frame),
    { state, frame },
  );

for (const driver of DIAL_DRIVERS) {
  const entry = games.find((game) => game.driver === driver);
  const coreDir = resolve(
    here,
    `../packages/web/public/static/cores/${driver}/${entry?.coreVersion}`,
  );
  const romZip = resolve(here, `../roms/${driver}.zip`);

  test(`${driver}: the dial follows the wire, not the local keyboard`, async ({ browser }) => {
    test.skip(
      !existsSync(coreDir) || !existsSync(romZip),
      `missing core/ROM for ${driver}; build with core/build-wasm.sh ${driver}`,
    );
    const context = await browser.newContext();
    const open = async (sub: string): Promise<Page> => {
      const page = await context.newPage();
      const room = `dial-${driver}-${sub}-${Date.now().toString(36)}`;
      await page.goto(
        `/?token=${mintToken("dev", `dial-${sub}`)}#/game/${driver}/room/${room}`,
      );
      await page.waitForFunction(
        () => (window as unknown as Partial<DialWindow>).__WMA_CORE__ !== undefined,
        undefined,
        { timeout: 120_000 },
      );
      return page;
    };

    try {
      const p1 = await open("p1");
      const p2 = await open("p2");
      await run(p1, 0, BOOT, 0);
      const start = await save(p1);
      await load(p1, start, BOOT - 1);
      await load(p2, start, BOOT - 1);

      // Same masks; p2 also holds MAME's own dial keys for both players.
      await p2.bringToFront();
      await p2.keyboard.down("KeyX");
      await p2.keyboard.down("KeyM");
      const keys = await run(p2, BOOT, SPAN, 0);
      await p2.keyboard.up("KeyX");
      await p2.keyboard.up("KeyM");
      const idle = await run(p1, BOOT, SPAN, 0);
      expect(keys, "local keys changed the game state").toBe(idle);

      // The wire bits turn the dial, identically on both peers, in each direction.
      const turned: number[] = [];
      for (const mask of [B5, B6]) {
        await load(p1, start, BOOT - 1);
        await load(p2, start, BOOT - 1);
        const a = await run(p1, BOOT, SPAN, mask);
        const b = await run(p2, BOOT, SPAN, mask);
        expect(b, `peers disagree for mask ${mask}`).toBe(a);
        turned.push(a);
      }
      expect(new Set([idle, ...turned]).size, "B5/B6 did not turn the dial").toBe(3);

      // A snapshot taken mid-turn carries the dial position.
      const mid = BOOT + 20;
      await load(p1, start, BOOT - 1);
      await run(p1, BOOT, 20, B6);
      const midState = await save(p1);
      const forward = await run(p1, mid, SPAN, B5);
      await load(p2, midState, mid - 1);
      expect(await run(p2, mid, SPAN, B5), "snapshot lost the dial position").toBe(forward);
    } finally {
      await context.close();
    }
  });
}
