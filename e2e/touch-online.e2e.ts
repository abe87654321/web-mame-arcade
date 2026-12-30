/**
 * Online matches between a computer and a phone (T76), with the real cores and
 * ROMs of every game with touch controls: the phone player flies their own ship with
 * fingers, the computer player keeps the keyboard, and both games stay the same.
 *
 * Needs the built cores and the ROMs (both gitignored); a game without them is
 * skipped, as in CI. Run: pnpm --filter @wma/e2e test:e2e touch-online.e2e.ts
 * Tank Force, Commando, Rygar and Guerrilla War have a stick, and their own tests in
 * touch-tank.e2e.ts, touch-commando.e2e.ts, touch-rygar.e2e.ts and touch-gwar.e2e.ts.
 */
import { englishContext } from "./support/locale";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, type Page } from "@playwright/test";
import { collectHashes, desyncFrames } from "./support/hashes";
import { mintToken } from "./support/token";
import { touchGame, touchState } from "./support/touch";

const here = dirname(fileURLToPath(import.meta.url));
const games = JSON.parse(
  readFileSync(resolve(here, "../packages/web/public/games.json"), "utf8"),
) as { driver: string; coreVersion: string; controls?: string }[];
/**
 * Where to fly and how far to drag from there, and what the second finger uses up,
 * for player 1 and 2. In the games marked `turns`, only one plays at a time.
 */
const PLANS: Record<
  string,
  {
    at: [number, number];
    by: [number, number];
    second?: [number, number];
    turns?: true;
    /** Only player 2's Start begins a game for both, and both play at once. */
    together?: true;
  }
> = {
  raiden: { at: [75, 195], by: [25, -15], second: [0xb93, 0xbb9] },
  raiden2: { at: [70, 230], by: [30, 25] },
  twincobr: { at: [80, 220], by: [30, 25], second: [0x3004d, 0x300ad] },
  jackal: { at: [60, 150], by: [40, 20] },
  geminij: { at: [70, 190], by: [40, 20], second: [0xc302, 0xc342] },
  tigerh: { at: [90, 200], by: [30, -20], turns: true },
  gridlee: { at: [90, 170], by: [50, 20], turns: true },
  twinbee: { at: [80, 200], by: [40, 25], together: true },
};

const near = (value: number, wanted: number): void =>
  expect(Math.abs(value - wanted)).toBeLessThanOrEqual(4);

for (const { driver, coreVersion } of games.filter((game) => PLANS[game.driver]))
for (const phoneSlot of [1, 0]) {
  test(`${driver} online: a phone is player ${phoneSlot + 1} against a computer`, async ({ browser }) => {
    test.setTimeout(300_000);
    test.skip(
      !existsSync(resolve(here, `../packages/web/public/static/cores/${driver}/${coreVersion}`)) ||
        !existsSync(resolve(here, `../roms/${driver}.zip`)),
      `missing core/ROM for ${driver}`,
    );
    const plan = PLANS[driver]!;
    const room = `touch-${phoneSlot}-${Date.now().toString(36)}`;
    const desktop = await englishContext(browser, { viewport: { width: 700, height: 600 } });
    const mobile = await englishContext(browser, {
      viewport: { width: 390, height: 664 },
      hasTouch: true,
      isMobile: true,
    });
    const computer = await desktop.newPage();
    const phone = await mobile.newPage();
    const pages = phoneSlot === 0 ? [phone, computer] : [computer, phone];
    const hashes = [collectHashes(computer), collectHashes(phone)] as const;
    const desyncs = [desyncFrames(computer), desyncFrames(phone)] as const;
    for (const [i, page] of pages.entries()) {
      await page.goto(`/?token=${mintToken("dev", `touch-p${i + 1}`)}#/game/${driver}/room/${room}`);
      await expect(page.locator(".lobby-slot")).toHaveCount(i + 1, { timeout: 60_000 });
    }
    // No touch controls over the room's own buttons.
    await expect(phone.locator(".touch-game")).toBeHidden();
    // The headless hit-test misses the lobby's buttons, as in netplay.e2e.ts.
    const press = (page: Page, selector: string): Promise<void> =>
      page.locator(selector).evaluate((el) => (el as HTMLElement).click());
    for (const page of pages) await press(page, ".ready-toggle");
    const host = pages[0]!;
    await expect(host.locator(".start-game")).toBeEnabled({ timeout: 60_000 });
    await press(host, ".start-game");

    await expect(phone.locator(".touch-hint")).toBeVisible({ timeout: 60_000 });
    await expect(computer.locator(".touch-game")).toHaveCount(0);

    // The phone pays and starts from its menu, the computer with its keys.
    await phone.getByRole("button", { name: "Config" }).tap();
    await expect(phone.getByLabel("Enemy speed")).toHaveCount(0);
    const coin = phone.getByRole("button", { name: "Coin" });
    await coin.tap();
    const forTwo = async (): Promise<void> => {
      await expect(async () => {
        await computer.keyboard.press("Digit5", { delay: 200 });
        await expect(phone.getByText(/Credits: [2-9]/)).toBeVisible({ timeout: 2000 });
      }).toPass({ timeout: 120_000 });
    };
    if (plan.together && phoneSlot === 0) await forTwo();
    else if (plan.turns || plan.together) {
      // Player 2's Start is for a game of two, so the phone pays for both.
      if (phoneSlot === 1) {
        await expect(phone.getByRole("button", { name: "Start" })).toBeDisabled();
        await coin.tap();
      }
    } else {
      await forTwo();
    }
    if (plan.together && phoneSlot === 0) {
      await phone.getByRole("button", { name: "Close" }).tap();
      await computer.keyboard.press("Digit1", { delay: 200 });
    } else await phone.getByRole("button", { name: "Start" }).tap();
    await phone.locator(".touch-game.playing").waitFor({ state: "attached", timeout: 120_000 });

    // In most games player 2's Start starts a game for both; otherwise the other joins.
    if (!plan.turns) {
      await expect(async () => {
        if (!(await touchState(computer, driver, 1 - phoneSlot)).playing) {
          await computer.keyboard.press("Digit1", { delay: 200 });
        }
        // For a moment the last demo's players are still there.
        await computer.waitForTimeout(1000);
        expect((await touchState(computer, driver, 1 - phoneSlot)).playing).toBe(true);
      }).toPass({ timeout: 60_000, intervals: [1000] });
    }

    const { send, flyTo, px, read } = await touchGame(phone, driver);
    /** A player's ship; there is none for a moment after it was hit, or until its turn. */
    const ship = async (page: Page, slot: number) => {
      const { ship } = await touchState(page, driver, slot);
      expect(ship).not.toBeNull();
      return ship!;
    };

    // This player's own ship flies there.
    await expect(async () => {
      await flyTo(plan.at, phoneSlot);
      await phone.waitForTimeout(1800);
      const at = await ship(phone, phoneSlot);
      near(at.x, plan.at[0]);
      near(at.y, plan.at[1]);
    }).toPass({ timeout: 150_000, intervals: [50] });

    // The computer's keys still fly the other ship. It may just have been hit.
    if (!plan.turns) {
      await expect(async () => {
        if (!(await touchState(computer, driver, 1 - phoneSlot)).playing) {
          await computer.keyboard.press("Digit5", { delay: 200 });
          await computer.keyboard.press("Digit1", { delay: 200 });
        }
        const other = await ship(computer, 1 - phoneSlot);
        const key = other.x > plan.at[0] + 40 ? "ArrowLeft" : "ArrowRight";
        await computer.keyboard.press(key, { delay: 400 });
        const { x } = await ship(computer, 1 - phoneSlot);
        expect(Math.abs(x - other.x)).toBeGreaterThan(5);
      }).toPass({ timeout: 60_000, intervals: [200] });
    }

    // A drag moves it by the same distance. Any of this starts over when an enemy
    // hits the ship in the middle of it.
    const [dx, dy] = px(...plan.by);
    await expect(async () => {
      const from = await ship(phone, phoneSlot);
      await send("touchStart", [[100, 600]]);
      try {
        await phone.waitForTimeout(80);
        await send("touchMove", [[100 + dx, 600 + dy]]);
        await phone.waitForTimeout(1800);
        const at = await ship(phone, phoneSlot);
        near(at.x, from.x + plan.by[0]);
        near(at.y, from.y + plan.by[1]);
      } finally {
        await send("touchEnd", []);
      }
      await flyTo(plan.at, phoneSlot);
      await phone.waitForTimeout(1800);
    }).toPass({ timeout: 90_000, intervals: [50] });

    // Two fingers use the second button, and the ship stays.
    await expect(async () => {
      const count = plan.second?.[phoneSlot];
      const had = count ? await read(count) : 0;
      const still = await ship(phone, phoneSlot);
      await send("touchStart", [[100, 600], [300, 400]]);
      try {
        await phone.waitForTimeout(700);
        if (count) expect(await read(count)).toBe(had - 1);
        const after = await ship(phone, phoneSlot);
        near(after.x, still.x);
        near(after.y, still.y);
        if (process.env.SHOTS) {
          await phone.screenshot({ path: `${process.env.SHOTS}/online-${driver}-${phoneSlot}.png` });
        }
      } finally {
        await send("touchEnd", []);
      }
    }).toPass({ timeout: 60_000, intervals: [1500] });

    // Both games agree, on frames that had all of these buttons in them.
    const enough = Math.max(...hashes[0].keys(), ...hashes[1].keys()) + 60;
    await expect
      .poll(() => Math.min(Math.max(...hashes[0].keys()), Math.max(...hashes[1].keys())), {
        timeout: 60_000,
      })
      .toBeGreaterThanOrEqual(enough);
    const shared = [...hashes[0].keys()].filter((frame) => hashes[1].has(frame));
    expect(shared.length).toBeGreaterThan(5);
    for (const frame of shared) expect(hashes[1].get(frame)).toBe(hashes[0].get(frame));
    expect([...desyncs[0], ...desyncs[1]]).toEqual([]);
    await desktop.close();
    await mobile.close();
  });
}
