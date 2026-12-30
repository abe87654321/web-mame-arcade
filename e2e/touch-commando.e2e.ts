/**
 * Commando with fingers (T86) on an emulated phone, with the real core and ROM:
 * alone, in an online match with a computer, and in stream play. The finger is a
 * stick with eight directions, and online the two players take turns.
 *
 * Needs the built core and the ROM (both gitignored); skipped without them, as in
 * CI. Run: pnpm --filter @wma/e2e test:e2e touch-commando.e2e.ts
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
).find((game) => game.driver === "commando")!;

const PHONE = { viewport: { width: 390, height: 664 }, hasTouch: true, isMobile: true };
const COMPUTER = { viewport: { width: 700, height: 600 } };

test.beforeEach(() => {
  test.skip(
    !existsSync(resolve(here, `../packages/web/public/static/cores/commando/${coreVersion}`)) ||
      !existsSync(resolve(here, "../roms/commando.zip")),
    "missing core/ROM for commando",
  );
});

interface Soldier {
  x: number;
  /** How far up the area. */
  up: number;
  /** His bullets are in the air. */
  shoots: boolean;
  grenades: number;
}

/** The soldier of player `slot` on the page that runs the game, or null outside of the turn. */
async function soldier(host: Page, slot: number): Promise<Soldier | null> {
  if (!(await touchState(host, "commando", slot)).drives) return null;
  return host.evaluate(() => {
    const core = (
      window as unknown as {
        __WMA_CORE__: { readMemory(c: string, s: string, a: number, n: number): Uint8Array };
      }
    ).__WMA_CORE__;
    const read = (addr: number, count: number): Uint8Array =>
      core.readMemory(":maincpu", "program", addr, count);
    const [x, , y] = read(0xe103, 3);
    // How far the area has scrolled.
    const [low, high] = read(0xeda2, 2);
    // His bullets, of 0x20 bytes each; the enemies' come after them.
    const bullets = read(0xe200, 0xc0).filter((byte, i) => i % 0x20 === 0 && byte !== 0);
    return {
      x: x!,
      up: y! + low! + high! * 256,
      shoots: bullets.length > 0,
      grenades: read(0xeda8, 1)[0]!,
    };
  });
}

const there = async (host: Page, slot: number): Promise<Soldier> => {
  const found = await soldier(host, slot);
  expect(found).not.toBeNull();
  return found!;
};

/** Coins and Start in the phone's Config menu, until its game runs. */
async function begin(phone: Page, coins = 1): Promise<void> {
  const hint = phone.locator(".touch-hint");
  await expect(hint).toBeVisible({ timeout: 120_000 });
  await expect(hint).toContainText("Drag and hold to run");
  await expect(hint).toContainText(`press Coin${coins > 1 ? " twice" : ""}`);
  await phone.getByRole("button", { name: "Config" }).tap();
  // There is nothing to slow down in this game.
  await expect(phone.getByLabel("Top speed of the ship")).toHaveCount(0);
  for (let i = 1; i <= coins; i += 1) {
    await phone.getByRole("button", { name: "Coin" }).tap();
    await expect(phone.getByText(`Credits: ${i}`)).toBeVisible();
  }
  await phone.getByRole("button", { name: "Start" }).tap();
  await phone.locator(".touch-game.playing").waitFor({ state: "attached", timeout: 90_000 });
}

/** Up, a slant and to the side on one finger, with a grenade from a second one. */
async function run(phone: Page, host: Page, slot: number): Promise<void> {
  const { send } = await touchGame(phone, "commando", host);
  // Any of this starts over when he is hit, or meets a rock, in the middle of it.
  await expect(async () => {
    // Online, the partner's turn comes first or after each lost life.
    await expect.poll(async () => (await soldier(host, slot)) !== null, { timeout: 60_000 }).toBe(true);
    const finger = { x: 200, y: 540 };
    const start = await there(host, slot);
    // Towards the middle, where there is room.
    const side = start.x > 112 ? -1 : 1;
    /** Which way he runs now. */
    const way = async (): Promise<number[]> => {
      const from = await there(host, slot);
      await phone.waitForTimeout(150);
      const at = await there(host, slot);
      return [Math.sign(at.x - from.x), Math.sign(at.up - from.up)];
    };
    /** The finger goes this way and stays; he turns and runs on by himself. */
    const hold = async (right: number, up: number): Promise<void> => {
      for (let i = 0; i < 4; i += 1) {
        finger.x += right * 14;
        finger.y -= up * 14;
        await send("touchMove", [[finger.x, finger.y]]);
        await phone.waitForTimeout(16);
      }
      await expect.poll(way, { timeout: 5000 }).toEqual([right, up]);
    };
    await send("touchStart", [[finger.x, finger.y]]);
    try {
      await hold(0, 1);
      await hold(side, 1);
      await hold(side, 0);
      // A second finger throws a grenade, and he runs on.
      const from = await there(host, slot);
      await send("touchStart", [[finger.x, finger.y], [60, 300]]);
      await expect
        .poll(async () => (await there(host, slot)).grenades, { timeout: 3000 })
        .toBe(from.grenades - 1);
      expect(await way()).toEqual([side, 0]);
      await send("touchMove", [[finger.x, finger.y]]);
      await hold(-side, 0);
    } finally {
      await send("touchEnd", []);
    }
    await expect.poll(way, { timeout: 5000 }).toEqual([0, 0]);
  }).toPass({ timeout: 240_000, intervals: [1000] });
}

/** How often his bullets were in the air, in 20 looks. */
async function shots(host: Page, slot: number): Promise<number> {
  let count = 0;
  for (let i = 0; i < 20; i += 1) {
    if ((await there(host, slot)).shoots) count += 1;
    await host.waitForTimeout(30);
  }
  return count;
}

test("commando: is played with fingers", async ({ browser }) => {
  test.setTimeout(480_000);
  const page = await (await englishContext(browser, PHONE)).newPage();
  await page.goto("/#/game/commando");
  await begin(page);
  await run(page, page, 0);
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/commando.png` });

  const { tap } = await touchGame(page, "commando");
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

  // Nobody drives any more, so the lives are soon lost.
  const game = page.locator(".touch-game");
  await expect(game).not.toHaveClass(/playing/, { timeout: 240_000 });
  await expect(page.locator(".touch-hint strong")).toHaveText("Continuing…");
  await expect(game).toHaveClass(/playing/, { timeout: 60_000 });
  await page.context().close();
});

for (const phoneSlot of [1, 0]) {
  test(`commando online: a phone is player ${phoneSlot + 1} against a computer`, async ({ browser }) => {
    test.setTimeout(480_000);
    const room = `commando-${phoneSlot}-${Date.now().toString(36)}`;
    const computer = await (await englishContext(browser, COMPUTER)).newPage();
    const phone = await (await englishContext(browser, PHONE)).newPage();
    const pages = phoneSlot === 0 ? [phone, computer] : [computer, phone];
    const hashes = [collectHashes(computer), collectHashes(phone)] as const;
    const desyncs = [desyncFrames(computer), desyncFrames(phone)] as const;
    for (const [i, page] of pages.entries()) {
      await page.goto(`/?token=${mintToken("dev", `commando-p${i + 1}`)}#/game/commando/room/${room}`);
      await expect(page.locator(".lobby-slot")).toHaveCount(i + 1, { timeout: 60_000 });
    }
    // The headless hit-test misses the lobby's buttons, as in netplay.e2e.ts.
    const press = (page: Page, selector: string): Promise<void> =>
      page.locator(selector).evaluate((el) => (el as HTMLElement).click());
    for (const page of pages) await press(page, ".ready-toggle");
    await expect(pages[0]!.locator(".start-game")).toBeEnabled({ timeout: 60_000 });
    await press(pages[0]!, ".start-game");

    /** The computer's soldier runs with the keys, when its turn comes. */
    const useKeys = (): Promise<void> =>
      expect(async () => {
        const slot = 1 - phoneSlot;
        await expect
          .poll(async () => (await soldier(computer, slot)) !== null, { timeout: 90_000 })
          .toBe(true);
        const from = await there(computer, slot);
        await computer.keyboard.press(from.x > 112 ? "ArrowLeft" : "ArrowRight", { delay: 500 });
        expect(Math.abs((await there(computer, slot)).x - from.x)).toBeGreaterThan(5);
      }).toPass({ timeout: 180_000, intervals: [500] });

    // Only player 2 can start a game for two, and player 1 has the first turn.
    if (phoneSlot === 1) {
      await begin(phone, 2);
      await useKeys();
      await run(phone, phone, 1);
    } else {
      await expect(phone.locator(".touch-hint")).toBeVisible({ timeout: 120_000 });
      await expect(async () => {
        const { credits } = await touchState(computer, "commando", 1);
        await computer.keyboard.press(credits < 2 ? "Digit5" : "Digit1", { delay: 200 });
        await expect(phone.locator(".touch-game.playing")).toBeAttached({ timeout: 1000 });
      }).toPass({ timeout: 90_000 });
      await run(phone, phone, 0);
      await useKeys();
    }
    if (process.env.SHOTS) await phone.screenshot({ path: `${process.env.SHOTS}/commando-online-${phoneSlot}.png` });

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
  test(`commando stream: a phone ${phoneSlot ? "joins" : "hosts"} a computer`, async ({ browser }) => {
    test.setTimeout(480_000);
    const room = `commando-${Date.now().toString(36)}`;
    const sides = phoneSlot ? [COMPUTER, PHONE] : [PHONE, COMPUTER];
    const pages: Page[] = [];
    for (const [i, side] of sides.entries()) {
      const page = await (await englishContext(browser, side)).newPage();
      pages.push(page);
      await page.goto(`/?token=${mintToken("dev", `commando-s${i + 1}`)}#/game/commando/room/${room}/stream`);
      if (i > 0) continue;
      await expect(page.locator(".viewer-status")).toContainText("hosting", { timeout: 120_000 });
      await expect
        .poll(() => touchState(page, "commando", 0).then(() => true, () => false), { timeout: 60_000 })
        .toBe(true);
    }
    const [host, guest] = pages as [Page, Page];
    await expect
      .poll(() => guest.evaluate(() => document.querySelector("video")?.videoWidth ?? 0), { timeout: 60_000 })
      .toBeGreaterThan(0);
    const phone = pages[phoneSlot]!;
    // Player 2 starts for both, and waits for the first turn of player 1.
    await begin(phone, phoneSlot + 1);
    await run(phone, host, phoneSlot);
    if (process.env.SHOTS) await phone.screenshot({ path: `${process.env.SHOTS}/commando-stream-${phoneSlot}.png` });
    for (const page of pages) await page.context().close();
  });
}
