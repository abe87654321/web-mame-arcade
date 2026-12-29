/**
 * Every game with touch controls (T76) on an emulated phone, played alone with the
 * real core and ROM: Coin and Start in the Config menu start a game, a tap and a
 * drag move the ship to the right place, a second finger uses the second button
 * without moving it, and a lost game continues.
 *
 * Needs the built cores and the ROMs (both gitignored); a game without them is
 * skipped, as in CI. Run: pnpm --filter @wma/e2e test:e2e touch-games.e2e.ts
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import { touchGame } from "./support/touch";

const here = dirname(fileURLToPath(import.meta.url));
const games = JSON.parse(
  readFileSync(resolve(here, "../packages/web/public/games.json"), "utf8"),
) as { driver: string; coreVersion: string; controls?: string }[];

/** Somewhere quiet to fly to, and how far to drag from there; then what the second finger uses up. */
const PLANS: Record<string, { at: [number, number]; by: [number, number]; second?: number }> = {
  raiden: { at: [95, 195], by: [20, -15], second: 0xb93 },
  raiden2: { at: [70, 230], by: [30, 25], second: 0x9ee8 },
  twincobr: { at: [80, 220], by: [30, 25], second: 0x3004d },
  jackal: { at: [60, 150], by: [40, 20] },
  geminij: { at: [70, 190], by: [40, 20], second: 0xc302 },
  tigerh: { at: [90, 200], by: [30, -20], second: 0xc221 },
  gridlee: { at: [90, 170], by: [50, 20] },
};

test.use({ viewport: { width: 390, height: 664 }, hasTouch: true, isMobile: true });

for (const { driver, coreVersion } of games.filter((game) => game.controls === "phone")) {
  test(`${driver}: is played with fingers`, async ({ page }) => {
    test.setTimeout(420_000);
    test.skip(
      !existsSync(resolve(here, `../packages/web/public/static/cores/${driver}/${coreVersion}`)) ||
        !existsSync(resolve(here, `../roms/${driver}.zip`)),
      `missing core/ROM for ${driver}`,
    );
    const plan = PLANS[driver]!;
    await page.goto(`/#/game/${driver}`);
    await page.locator(".touch-layer").waitFor({ state: "attached", timeout: 120_000 });
    const { send, tap, state, px, picture, read } = await touchGame(page, driver);
    const near = (value: number, wanted: number): void =>
      expect(Math.abs(value - wanted)).toBeLessThanOrEqual(3);

    // The coin goes in as soon as the game takes one, and a tap does not start it.
    await page.getByRole("button", { name: "Config" }).tap();
    await page.getByRole("button", { name: "Coin" }).tap();
    await expect(page.getByText("Credits: 1")).toBeVisible();
    await page.getByRole("button", { name: "Start" }).tap();
    const game = page.locator(".touch-game");
    await expect(game).toHaveClass(/playing/, { timeout: 60_000 });

    // The ship cannot be steered at once in every game, so tap until it obeys.
    await expect(async () => {
      const [x, y] = px(...plan.at);
      await tap(picture.x + x, picture.y + y);
      await page.waitForTimeout(1500);
      const { ship } = await state(0);
      near(ship!.x, plan.at[0]);
      near(ship!.y, plan.at[1]);
    }).toPass({ timeout: 90_000, intervals: [50] });

    // The finger is below the picture; only the distance it moves counts.
    const from = (await state(0)).ship!;
    const [dx, dy] = px(...plan.by);
    await send("touchStart", [[100, 600]]);
    await page.waitForTimeout(80);
    await send("touchMove", [[100 + dx, 600 + dy]]);
    await expect(async () => {
      const { ship } = await state(0);
      near(ship!.x, from.x + plan.by[0]);
      near(ship!.y, from.y + plan.by[1]);
    }).toPass({ timeout: 10_000, intervals: [50] });

    // The last steps of the drag.
    await page.waitForTimeout(200);
    const before = plan.second ? await read(plan.second) : 0;
    const still = (await state(0)).ship!;
    await send("touchStart", [[100 + dx, 600 + dy], [300, 400]]);
    await page.waitForTimeout(80);
    await send("touchMove", [[60, 540], [340, 300]]);
    await page.waitForTimeout(400);
    const { ship } = await state(0);
    near(ship!.x, still.x);
    near(ship!.y, still.y);
    if (plan.second) expect(await read(plan.second)).toBe(before - 1);
    if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/${driver}.png` });
    await send("touchEnd", []);

    // Nobody steers any more, so all the ships are soon lost.
    await expect(game).not.toHaveClass(/playing/, { timeout: 240_000 });
    await expect(page.locator(".touch-hint strong")).toHaveText("Continuing…");
    await expect(game).toHaveClass(/playing/, { timeout: 60_000 });
  });
}
