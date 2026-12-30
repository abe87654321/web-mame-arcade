/**
 * Every game with touch controls (T76) on an emulated phone, played alone with the
 * real core and ROM: Coin and Start in the Config menu start a game, a tap and a
 * drag move the ship to the right place (in TwinBee only a drag, and a double tap
 * turns the fire off), a second finger uses the second button without moving it, and a lost game continues. Where the enemies can be slowed, the ship is not.
 *
 * Needs the built cores and the ROMs (both gitignored); a game without them is
 * skipped, as in CI. Run: pnpm --filter @wma/e2e test:e2e touch-games.e2e.ts
 * Tank Force, Commando, Rygar and Guerrilla War have a stick, and their own tests in
 * touch-tank.e2e.ts, touch-commando.e2e.ts, touch-rygar.e2e.ts and touch-gwar.e2e.ts.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, type Page } from "@playwright/test";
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
  twinbee: { at: [80, 200], by: [40, 25] },
};

/** Where the game counts its scrolling, a word that is big-endian in Twin Cobra. */
const SCROLLS: Record<string, number> = { raiden2: 0x83a, twincobr: 0x3173a, geminij: 0xc03a };

const near = (value: number, wanted: number): void =>
  expect(Math.abs(value - wanted)).toBeLessThanOrEqual(3);

/** Opens the game's page and starts it from the Config menu, until the ship obeys. */
async function begin(page: Page, driver: string, coreVersion: string) {
  test.skip(
    !existsSync(resolve(here, `../packages/web/public/static/cores/${driver}/${coreVersion}`)) ||
      !existsSync(resolve(here, `../roms/${driver}.zip`)),
    `missing core/ROM for ${driver}`,
  );
  await page.goto(`/#/game/${driver}`);
  await page.locator(".touch-layer").waitFor({ state: "attached", timeout: 120_000 });
  const touch = await touchGame(page, driver);
  const { flyTo, state } = touch;

  // The coin goes in as soon as the game takes one, and a tap does not start it.
  await page.getByRole("button", { name: "Config" }).tap();
  await page.getByRole("button", { name: "Coin" }).tap();
  await expect(page.getByText("Credits: 1")).toBeVisible();
  await page.getByRole("button", { name: "Start" }).tap();
  await expect(page.locator(".touch-game")).toHaveClass(/playing/, { timeout: 60_000 });

  // The ship cannot be steered at once in every game, so try until it obeys.
  const { at } = PLANS[driver]!;
  await expect(async () => {
    await flyTo(at, 0);
    await page.waitForTimeout(1500);
    const { ship } = await state(0);
    near(ship!.x, at[0]);
    near(ship!.y, at[1]);
  }).toPass({ timeout: 90_000, intervals: [50] });
  return touch;
}

// The page's home language is 中文; these specs assert the English wording, so
// the persisted locale is pinned to "en" (see e2e/support/locale.ts).
test.use({
  viewport: { width: 390, height: 664 },
  hasTouch: true,
  isMobile: true,
  storageState: {
    cookies: [],
    origins: [
      {
        origin: "http://localhost:5173",
        localStorage: [{ name: "wma.locale", value: "en" }],
      },
    ],
  },
});

for (const { driver, coreVersion } of games.filter((game) => PLANS[game.driver])) {
  test(`${driver}: is played with fingers`, async ({ page }) => {
    test.setTimeout(420_000);
    const plan = PLANS[driver]!;
    const { send, tap, state, px, read } = await begin(page, driver, coreVersion);
    const game = page.locator(".touch-game");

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

    // After the last steps of the drag it rests under the finger, without trembling.
    await page.waitForTimeout(200);
    const rest: number[] = [];
    for (let i = 0; i < 15; i += 1) {
      rest.push((await state(0)).ship!.x);
      await page.waitForTimeout(30);
    }
    // Jackal's jeep goes to and fro by a step.
    expect(Math.max(...rest) - Math.min(...rest)).toBeLessThanOrEqual(driver === "jackal" ? 4 : 2);
    if (driver === "twinbee") {
      // It follows the first finger while the second one bombs.
      const still = (await state(0)).ship!;
      const [mx, my] = px(-30, -20);
      await send("touchStart", [[100 + dx, 600 + dy], [300, 400]]);
      await expect
        .poll(async () => (await read(0x1ef10)) + (await read(0x1ef20)), { intervals: [30] })
        .toBeGreaterThan(0);
      await send("touchMove", [[100 + dx + mx, 600 + dy + my], [340, 300]]);
      await page.waitForTimeout(800);
      const { ship } = await state(0);
      near(ship!.x, still.x - 30);
      near(ship!.y, still.y - 20);
    }
    const before = plan.second ? await read(plan.second) : 0;
    const still = (await state(0)).ship!;
    if (driver !== "twinbee") {
      await send("touchStart", [[100 + dx, 600 + dy], [300, 400]]);
      await page.waitForTimeout(80);
      await send("touchMove", [[60, 540], [340, 300]]);
      await page.waitForTimeout(400);
      const { ship } = await state(0);
      near(ship!.x, still.x);
      near(ship!.y, still.y);
    }
    if (plan.second) expect(await read(plan.second)).toBe(before - 1);
    if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/${driver}.png` });
    await send("touchEnd", []);

    if (driver === "twinbee") {
      // Three shots at most are in the air; with the fire off there are soon none.
      const shots = async (): Promise<number> => {
        let count = 0;
        for (let i = 0; i < 20; i += 1) {
          for (const at of [0x1edd0, 0x1ede0, 0x1edf0]) count += (await read(at)) & 1;
          await page.waitForTimeout(30);
        }
        return count;
      };
      const doubleTap = async (): Promise<void> => {
        await tap(195, 610);
        await page.waitForTimeout(100);
        await tap(195, 610);
      };
      await expect(page.locator(".touch-fire")).toHaveText("Auto fire on");
      expect(await shots()).toBeGreaterThan(0);
      await doubleTap();
      await expect(page.locator(".touch-fire")).toHaveText("Auto fire off");
      await page.waitForTimeout(1500);
      expect(await shots()).toBe(0);
      await doubleTap();
      await expect(page.locator(".touch-fire")).toHaveText("Auto fire on");
    }

    // Nobody steers any more, so all the ships are soon lost.
    await expect(game).not.toHaveClass(/playing/, { timeout: 240_000 });
    await expect(page.locator(".touch-hint strong")).toHaveText("Continuing…");
    await expect(game).toHaveClass(/playing/, { timeout: 60_000 });
  });
  if (!SCROLLS[driver]) continue;
  test(`${driver}: slow enemies do not slow the player`, async ({ page }) => {
    test.setTimeout(420_000);
    const { tap, state, px, picture, read } = await begin(page, driver, coreVersion);
    const scroll = SCROLLS[driver]!;
    const scrolled = async (): Promise<number> => {
      const [a, b] = [await read(scroll), await read(scroll + 1)];
      return driver === "twincobr" ? (a << 8) | b : (b << 8) | a;
    };
    /** Pixels a second of the ship, which crosses the picture, and of the ground. */
    const measure = async (): Promise<{ ship: number; ground: number }> => {
      const to = async (x: number): Promise<void> => {
        const [dx, dy] = px(x, PLANS[driver]!.at[1]);
        await tap(picture.x + dx, picture.y + dy);
      };
      await to(40);
      await page.waitForTimeout(2000);
      const look = async () => ({
        x: (await state(0)).ship!.x,
        ground: await scrolled(),
        at: await page.evaluate(() => performance.now()),
      });
      await to(190);
      await page.waitForTimeout(150);
      const a = await look();
      await page.waitForTimeout(500);
      const b = await look();
      const seconds = (b.at - a.at) / 1000;
      const ground = Math.abs(((b.ground - a.ground) << 16) >> 16);
      return { ship: (b.x - a.x) / seconds, ground: ground / seconds };
    };
    // The ship may be shot down on the way.
    await expect(async () => {
      const speed = async (percent: string) => {
        await page.getByRole("button", { name: "Config" }).tap();
        await page.getByLabel("Enemy speed").fill(percent);
        await page.getByRole("button", { name: "Close" }).tap();
        return measure();
      };
      const full = await speed("100");
      const slow = await speed("50");
      expect(full.ship).toBeGreaterThan(40);
      expect(slow.ship / full.ship).toBeGreaterThan(0.8);
      expect(slow.ground / full.ground).toBeGreaterThan(0.3);
      expect(slow.ground / full.ground).toBeLessThan(0.7);
    }).toPass({ timeout: 180_000, intervals: [500] });
  });
}
