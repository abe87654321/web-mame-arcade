/**
 * Whose controls count in games where players take turns (T74,
 * `0020-own-controls.patch`). As upright cabinets these boards read player one's
 * stick for both players, so online player two could not move. Gridlee's trackball
 * was also read from the local keyboard, which moved it on one peer only.
 *
 * One tab starts a two-player game and steps to player two's turn, then replays the
 * same frames with nothing held, player two's stick, player one's stick, and MAME's
 * own keys. Only player two's stick may change the picture. No relay match is
 * started, so nothing else steps the core.
 *
 * Needs the built WASM core and the ROM (both gitignored). Not part of CI.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, type Page } from "@playwright/test";
import { mintToken } from "./support/token";

const here = dirname(fileURLToPath(import.meta.url));

/** A frame in player two's first turn when nobody moves, per driver. */
const PLAYER_TWO_TURN: Record<string, number> = { gridlee: 3300, commando: 2700, rygar: 2400 };
const RIGHT = 0x0008;
const START = 0x0400;
const COIN = 0x0800;
const SPAN = 40;

interface TurnCore {
  step(frame: number, inputs: [number, number, number, number]): void;
  save(): Uint8Array;
  load(state: Uint8Array, frame: number): void;
  hash(): number;
}
type TurnWindow = { __WMA_CORE__: TurnCore; __turn__: Uint8Array };

const games = JSON.parse(
  readFileSync(resolve(here, "../packages/web/public/games.json"), "utf8"),
) as { driver: string; coreVersion: string }[];

for (const [driver, turn] of Object.entries(PLAYER_TWO_TURN)) {
  const entry = games.find((game) => game.driver === driver);
  const coreDir = resolve(
    here,
    `../packages/web/public/static/cores/${driver}/${entry?.coreVersion}`,
  );

  test(`${driver}: player two plays their own turn`, async ({ page }) => {
    test.skip(
      !existsSync(coreDir) || !existsSync(resolve(here, `../roms/${driver}.zip`)),
      `missing core/ROM for ${driver}; build with core/build-wasm.sh ${driver}`,
    );
    const room = `turn-${driver}-${Date.now().toString(36)}`;
    await page.goto(`/?token=${mintToken("dev", "turn")}#/game/${driver}/room/${room}`);
    await page.waitForFunction(
      () => (window as unknown as Partial<TurnWindow>).__WMA_CORE__ !== undefined,
      undefined,
      { timeout: 120_000 },
    );

    // Both players put coins in, then player two presses start.
    await page.evaluate(
      ({ turn, START, COIN }) => {
        const w = window as unknown as TurnWindow;
        for (let frame = 0; frame < turn; frame++) {
          const coin = frame >= 900 && frame < 1100 && frame % 40 < 6 ? COIN : 0;
          const start = frame >= 1140 && frame < 1500 && frame % 60 < 6 ? START : 0;
          w.__WMA_CORE__.step(frame, [coin, coin | start, 0, 0]);
        }
        w.__turn__ = w.__WMA_CORE__.save().slice();
      },
      { turn, START, COIN },
    );

    const play = async (p1: number, p2: number): Promise<{ hash: number; picture: string }> => {
      const hash = await page.evaluate(
        async ({ turn, SPAN, p1, p2 }) => {
          const w = window as unknown as TurnWindow;
          w.__WMA_CORE__.load(w.__turn__, turn - 1);
          for (let frame = turn; frame < turn + SPAN; frame++) {
            w.__WMA_CORE__.step(frame, [p1, p2, 0, 0]);
            // let queued key events in
            if (frame % 4 === 0) await new Promise((done) => setTimeout(done, 0));
          }
          return w.__WMA_CORE__.hash();
        },
        { turn, SPAN, p1, p2 },
      );
      return { hash, picture: await picture(page) };
    };

    const idle = await play(0, 0);
    expect((await play(0, RIGHT)).picture, "player two cannot move").not.toBe(idle.picture);
    expect((await play(RIGHT, 0)).picture, "player one moved player two").toBe(idle.picture);

    await page.keyboard.down("ArrowRight");
    const keys = await play(0, 0);
    await page.keyboard.up("ArrowRight");
    expect(keys.hash, "local keys changed the game state").toBe(idle.hash);
  });
}

async function picture(page: Page): Promise<string> {
  // The room panel lies over the canvas and can hide the player.
  await page.addStyleTag({ content: ".lobby-room { display: none !important; }" });
  await page.waitForTimeout(200);
  return createHash("sha1").update(await page.locator("#canvas").screenshot()).digest("hex");
}
