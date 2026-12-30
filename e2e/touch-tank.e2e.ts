/**
 * Tank Force with fingers (T85) on an emulated phone, with the real core and ROM:
 * alone, in an online match with a computer, and in stream play. The finger is a
 * stick here, so these tests hold directions where the others fly to places.
 *
 * Needs the built core and the ROM (both gitignored); skipped without them, as in
 * CI. Run: pnpm --filter @wma/e2e test:e2e touch-tank.e2e.ts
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
const { coreVersion } = (
  JSON.parse(readFileSync(resolve(here, "../packages/web/public/games.json"), "utf8")) as {
    driver: string;
    coreVersion: string;
  }[]
).find((game) => game.driver === "tankfrce")!;

const PHONE = { viewport: { width: 390, height: 664 }, hasTouch: true, isMobile: true };
const COMPUTER = { viewport: { width: 700, height: 600 } };

test.beforeEach(() => {
  test.skip(
    !existsSync(resolve(here, `../packages/web/public/static/cores/tankfrce/${coreVersion}`)) ||
      !existsSync(resolve(here, "../roms/tankfrce.zip")),
    "missing core/ROM for tankfrce",
  );
});

interface Tank {
  x: number;
  y: number;
  facing: number;
  /** For some frames after each shot. */
  shot: boolean;
}

/** The tank of player `slot` on the page that runs the game, or null between two. */
async function tank(host: Page, slot: number): Promise<Tank | null> {
  if (!(await touchState(host, "tankfrce", slot)).playing) return null;
  return host.evaluate((player) => {
    const core = (
      window as unknown as {
        __WMA_CORE__: { readMemory(c: string, s: string, a: number, n: number): Uint8Array };
      }
    ).__WMA_CORE__;
    // The players have these two records, in no fixed order. A record that is not in
    // use keeps its last values; that is the first one while only one tank is there.
    for (const at of [0x300380, 0x300300]) {
      const record = core.readMemory(":c117", "program", at, 0x20);
      if (record[3] !== player) continue;
      return { x: record[0xd]!, y: record[0x10]!, facing: record[7]! & 3, shot: record[0x1b] !== 0 };
    }
    return null;
  }, slot);
}

const there = async (host: Page, slot: number): Promise<Tank> => {
  const found = await tank(host, slot);
  expect(found).not.toBeNull();
  return found!;
};

/** Coin and Start in the phone's Config menu, until its game runs. */
async function begin(phone: Page): Promise<void> {
  await expect(phone.locator(".touch-hint")).toBeVisible({ timeout: 120_000 });
  await expect(phone.locator(".touch-hint")).toContainText("Drag and hold to drive");
  await phone.getByRole("button", { name: "Config" }).tap();
  // There is nothing to slow down in this game.
  await expect(phone.getByLabel("Top speed of the ship")).toHaveCount(0);
  await phone.getByRole("button", { name: "Coin" }).tap();
  await expect(phone.getByText(/Credits: [1-9]/)).toBeVisible();
  await phone.getByRole("button", { name: "Start" }).tap();
  await phone.locator(".touch-game.playing").waitFor({ state: "attached", timeout: 90_000 });
}

/** Which way a tank faces, as the game counts it, and the way that takes it. */
const WAYS = { up: [0, 0, -1], right: [1, 1, 0], down: [2, 0, 1], left: [3, -1, 0] } as const;

/** Up out of the base, to the side and back, on one finger. */
async function drive(phone: Page, host: Page, slot: number): Promise<void> {
  const { send } = await touchGame(phone, "tankfrce", host);
  // Any of this starts over when the tank is hit, or meets a wall, in the middle of it.
  await expect(async () => {
    const finger = { x: 200, y: 560 };
    /** The finger goes this way and stays; the tank turns and drives on by itself. */
    const hold = async (way: keyof typeof WAYS): Promise<void> => {
      const [facing, right, down] = WAYS[way];
      for (let i = 0; i < 4; i += 1) {
        finger.x += right * 10;
        finger.y += down * 10;
        await send("touchMove", [[finger.x, finger.y]]);
        await phone.waitForTimeout(16);
      }
      await expect.poll(async () => (await there(host, slot)).facing, { timeout: 2000 }).toBe(facing);
      const from = await there(host, slot);
      await expect
        .poll(async () => {
          const at = await there(host, slot);
          return (at.x - from.x) * right + (at.y - from.y) * down;
        }, { timeout: 2000 })
        .toBeGreaterThan(8);
    };
    await send("touchStart", [[finger.x, finger.y]]);
    try {
      await hold("up");
      await hold(slot === 0 ? "left" : "right");
      // A second finger neither stops it nor takes over.
      const from = await there(host, slot);
      await send("touchStart", [[finger.x, finger.y], [60, 300]]);
      await send("touchMove", [[finger.x, finger.y], [60, 400]]);
      await phone.waitForTimeout(300);
      const after = await there(host, slot);
      expect(after.facing).toBe(from.facing);
      expect(Math.abs(after.x - from.x)).toBeGreaterThan(5);
      await send("touchMove", [[finger.x, finger.y]]);
      await hold(slot === 0 ? "right" : "left");
    } finally {
      await send("touchEnd", []);
    }
    await phone.waitForTimeout(400);
    const still = await there(host, slot);
    await phone.waitForTimeout(300);
    const { x, y } = await there(host, slot);
    expect([x, y]).toEqual([still.x, still.y]);
  }).toPass({ timeout: 150_000, intervals: [1000] });
}

/** How often a shot had just been fired, in 20 looks. */
async function shots(host: Page, slot: number): Promise<number> {
  let count = 0;
  for (let i = 0; i < 20; i += 1) {
    if ((await there(host, slot)).shot) count += 1;
    await host.waitForTimeout(30);
  }
  return count;
}

test("tankfrce: is played with one finger", async ({ browser }) => {
  test.setTimeout(420_000);
  const page = await (await englishContext(browser, PHONE)).newPage();
  await page.goto("/#/game/tankfrce");
  await begin(page);
  await drive(page, page, 0);
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/tankfrce.png` });

  const { tap } = await touchGame(page, "tankfrce");
  const doubleTap = async (): Promise<void> => {
    await tap(195, 610);
    await page.waitForTimeout(100);
    await tap(195, 610);
  };
  const label = page.locator(".touch-fire");
  await expect(label).toHaveText("Auto fire on");
  await expect(async () => expect(await shots(page, 0)).toBeGreaterThan(0)).toPass({ timeout: 60_000 });
  await doubleTap();
  await expect(label).toHaveText("Auto fire off");
  await page.waitForTimeout(500);
  await expect(async () => expect(await shots(page, 0)).toBe(0)).toPass({ timeout: 60_000 });
  await doubleTap();
  await expect(label).toHaveText("Auto fire on");

  // Nobody drives any more, so the tanks or the base are soon lost.
  const game = page.locator(".touch-game");
  await expect(game).not.toHaveClass(/playing/, { timeout: 240_000 });
  await expect(page.locator(".touch-hint strong")).toHaveText("Continuing…");
  await expect(game).toHaveClass(/playing/, { timeout: 60_000 });
  await page.context().close();
});

for (const phoneSlot of [1, 0]) {
  test(`tankfrce online: a phone is player ${phoneSlot + 1} against a computer`, async ({ browser }) => {
    test.setTimeout(300_000);
    const room = `tank-${phoneSlot}-${Date.now().toString(36)}`;
    const computer = await (await englishContext(browser, COMPUTER)).newPage();
    const phone = await (await englishContext(browser, PHONE)).newPage();
    const pages = phoneSlot === 0 ? [phone, computer] : [computer, phone];
    const hashes = [collectHashes(computer), collectHashes(phone)] as const;
    const desyncs = [desyncFrames(computer), desyncFrames(phone)] as const;
    for (const [i, page] of pages.entries()) {
      await page.goto(`/?token=${mintToken("dev", `tank-p${i + 1}`)}#/game/tankfrce/room/${room}`);
      await expect(page.locator(".lobby-slot")).toHaveCount(i + 1, { timeout: 60_000 });
    }
    // The headless hit-test misses the lobby's buttons, as in netplay.e2e.ts.
    const press = (page: Page, selector: string): Promise<void> =>
      page.locator(selector).evaluate((el) => (el as HTMLElement).click());
    for (const page of pages) await press(page, ".ready-toggle");
    await expect(pages[0]!.locator(".start-game")).toBeEnabled({ timeout: 60_000 });
    await press(pages[0]!, ".start-game");
    await begin(phone);

    // The computer's player joins the running game, and drives with the keys.
    await expect(async () => {
      if (!(await touchState(computer, "tankfrce", 1 - phoneSlot)).playing) {
        await computer.keyboard.press("Digit5", { delay: 200 });
        await computer.keyboard.press("Digit1", { delay: 200 });
        await computer.waitForTimeout(500);
      }
      await computer.keyboard.press("ArrowUp", { delay: 700 });
      const before = await there(computer, 1 - phoneSlot);
      await computer.keyboard.press(before.x > 136 ? "ArrowRight" : "ArrowLeft", { delay: 500 });
      expect(Math.abs((await there(computer, 1 - phoneSlot)).x - before.x)).toBeGreaterThan(5);
    }).toPass({ timeout: 90_000, intervals: [500] });

    await drive(phone, phone, phoneSlot);
    if (process.env.SHOTS) await phone.screenshot({ path: `${process.env.SHOTS}/tank-online-${phoneSlot}.png` });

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
    for (const page of pages) await page.context().close();
  });
}

for (const phoneSlot of [1, 0]) {
  test(`tankfrce stream: a phone ${phoneSlot ? "joins" : "hosts"} a computer`, async ({ browser }) => {
    test.setTimeout(420_000);
    const room = `tank-${Date.now().toString(36)}`;
    const sides = phoneSlot ? [COMPUTER, PHONE] : [PHONE, COMPUTER];
    const pages: Page[] = [];
    for (const [i, side] of sides.entries()) {
      const page = await (await englishContext(browser, side)).newPage();
      pages.push(page);
      await page.goto(`/?token=${mintToken("dev", `tank-s${i + 1}`)}#/game/tankfrce/room/${room}/stream`);
      if (i > 0) continue;
      await expect(page.locator(".viewer-status")).toContainText("hosting", { timeout: 120_000 });
      await expect
        .poll(() => touchState(page, "tankfrce", 0).then(() => true, () => false), { timeout: 60_000 })
        .toBe(true);
    }
    const [host, guest] = pages as [Page, Page];
    await expect
      .poll(() => guest.evaluate(() => document.querySelector("video")?.videoWidth ?? 0), { timeout: 60_000 })
      .toBeGreaterThan(0);
    const phone = pages[phoneSlot]!;
    await begin(phone);
    await drive(phone, host, phoneSlot);
    if (process.env.SHOTS) await phone.screenshot({ path: `${process.env.SHOTS}/tank-stream-${phoneSlot}.png` });
    for (const page of pages) await page.context().close();
  });
}
