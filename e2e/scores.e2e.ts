/**
 * The score of both players in every game (T89), with the real core and ROM. Two scripted
 * players play the same frames each time, so they always end with the same scores; the
 * numbers below were read off the picture of that last frame.
 *
 * Needs the built cores and the ROMs (both gitignored); a game without them is skipped, as in
 * CI. Run: pnpm --filter @wma/e2e test:e2e scores.e2e.ts
 * With SHOTS=<directory> it saves the last picture of each game.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import { mintToken } from "./support/token";

const here = dirname(fileURLToPath(import.meta.url));
const games = JSON.parse(
  readFileSync(resolve(here, "../packages/web/public/games.json"), "utf8"),
) as { driver: string; coreVersion: string }[];

interface Plan {
  /** When the game takes coins; 700 if not given. */
  boot?: number;
  frames: number;
  /** Only player 2 presses Start: here that starts a game for two, and player 1's for one. */
  second?: boolean;
  /** Player 1 presses Start again, this long after the first coins, to join player 2. */
  joins?: number;
  /** Picks the random moves; 7 if not given. */
  seed?: number;
  scores: [number, number];
}

const PLANS: Record<string, Plan> = {
  raiden: { frames: 3000, scores: [1500, 1160] },
  raiden2: { frames: 3000, scores: [3100, 3820] },
  twincobr: { frames: 3400, joins: 1560, scores: [3190, 660] },
  jackal: { frames: 3000, scores: [300, 200] },
  geminij: { frames: 2700, scores: [1360, 4500] },
  tigerh: { frames: 3000, scores: [370, 910] },
  gridlee: { frames: 3600, second: true, scores: [300, 300] },
  twinbee: { frames: 3800, boot: 1950, second: true, scores: [450, 700] },
  tankfrce: { frames: 3400, boot: 900, scores: [800, 400] },
  commando: { frames: 3300, scores: [700, 900] },
  rygar: { frames: 3600, seed: 33, scores: [1010, 1480] },
  gwar: { frames: 3400, boot: 1500, scores: [300, 1300] },
};

test.describe.configure({ mode: "parallel" });

for (const { driver, coreVersion } of games) {
  test(`${driver}: reads both players' scores`, async ({ page }) => {
    test.skip(
      !existsSync(resolve(here, `../packages/web/public/static/cores/${driver}/${coreVersion}`)) ||
        !existsSync(resolve(here, `../roms/${driver}.zip`)),
      `missing core/ROM for ${driver}`,
    );
    const plan = PLANS[driver]!;
    // In a room nothing runs until the match starts, so the test can step the game itself.
    const room = `scores-${driver}-${Date.now().toString(36)}`;
    await page.goto(`/?token=${mintToken("dev", room)}#/game/${driver}/room/${room}`);
    await page.waitForFunction(() => "__WMA_CORE__" in window, undefined, { timeout: 120_000 });
    const result = await page.evaluate(
      async ({ driver, frames, boot = 700, second = false, joins = -1, seed = 7 }) => {
        const { __WMA_CORE__: core } = window as unknown as {
          __WMA_CORE__: {
            step(frame: number, inputs: number[]): void;
            readMemory(cpu: string, space: string, addr: number, len: number): Uint8Array;
            readScore(slot: number): number;
            setSilent?(on: boolean): void;
            renderNow?(): void;
          };
        };
        // Bits of docs/contracts/input-packet.md.
        const [UP, DOWN, LEFT, RIGHT, B1, B2, START, COIN] = [1, 2, 4, 8, 16, 32, 0x400, 0x800];
        const random = (): number => {
          seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
          return (seed >>> 8) / 0x1000000;
        };
        const ways = [UP, UP, UP | LEFT, UP | RIGHT, RIGHT, LEFT, RIGHT, DOWN, 0, UP, DOWN | RIGHT];
        const held = [0, 0];
        const left = [0, 0];
        /** Gridlee scores by catching a ball: go to its shadow. */
        const chase = (): number => {
          const sprites = core.readMemory(":maincpu", "program", 0, 0x80);
          const ship = core.readMemory(":maincpu", "program", 0x1c0, 4);
          for (let at = 0; at < sprites.length; at += 4) {
            if (sprites[at] !== 0x3e) continue;
            const x = sprites[at + 3]! - ship[3]!;
            const y = sprites[at + 2]! - ship[2]!;
            return (x > 3 ? RIGHT : x < -3 ? LEFT : 0) | (y > 3 ? DOWN : y < -3 ? UP : 0);
          }
          return 0;
        };
        const play = (slot: number, time: number, frame: number): number => {
          if (time <= 0) return 0;
          if (time < 400) {
            const coin = time < 240 && time % 80 >= slot * 30 && time % 80 < slot * 30 + 6;
            const start = slot === 0 ? 380 : 300;
            const starts = time >= start && time < start + 8 && (slot === 1 || !second);
            return (coin ? COIN : 0) | (starts ? START : 0);
          }
          if (driver === "gridlee") return chase();
          left[slot]! -= 1;
          if (left[slot]! < 0) {
            left[slot] = 8 + Math.floor(random() * 30);
            held[slot] = ways[Math.floor(random() * ways.length)]!;
          }
          const joining = slot === 0 && joins >= 0 && time >= joins && time < joins + 8;
          return held[slot]! | (joining ? START : 0) | (frame % 10 < 5 ? B1 : 0) | (random() < 0.004 ? B2 : 0);
        };
        core.setSilent?.(true);
        for (let frame = 0; frame < frames; frame += 1) {
          if (frame === frames - 1) core.setSilent?.(false);
          core.step(frame, [play(0, frame - boot, frame), play(1, frame - boot, frame), 0, 0]);
          if (frame % 200 === 0) await new Promise((done) => setTimeout(done));
        }
        core.renderNow?.();
        const picture = document.querySelector<HTMLCanvasElement>("#canvas")!.toDataURL();
        return { scores: [core.readScore(0), core.readScore(1)], picture };
      },
      { driver, frames: plan.frames, boot: plan.boot, second: plan.second, joins: plan.joins, seed: plan.seed },
    );
    if (process.env.SHOTS) {
      mkdirSync(process.env.SHOTS, { recursive: true });
      writeFileSync(
        resolve(process.env.SHOTS, `${driver}.png`),
        Buffer.from(result.picture.split(",")[1]!, "base64"),
      );
    }
    expect(result.scores).toEqual(plan.scores);
  });
}
