/**
 * Rygar with fingers (T87) on an emulated phone, with the real core and ROM: alone, in
 * an online match with a computer, and in stream play. The finger is a stick with eight
 * directions, a second one jumps, and online the two players take turns.
 *
 * Needs the built core and the ROM (both gitignored); skipped without them, as in
 * CI. Run: pnpm --filter @wma/e2e test:e2e touch-rygar.e2e.ts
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
).find((game) => game.driver === "rygar")!;

const PHONE = { viewport: { width: 390, height: 664 }, hasTouch: true, isMobile: true };
const COMPUTER = { viewport: { width: 700, height: 600 } };

test.beforeEach(() => {
  test.skip(
    !existsSync(resolve(here, `../packages/web/public/static/cores/rygar/${coreVersion}`)) ||
      !existsSync(resolve(here, "../roms/rygar.zip")),
    "missing core/ROM for rygar",
  );
});

interface Warrior {
  /** How far he is into the round. */
  x: number;
  /** From the top of the picture; less while he jumps. */
  y: number;
  jumps: boolean;
  attacks: boolean;
}

/** The warrior of player `slot` on the page that runs the game, or null outside of the turn. */
async function warrior(host: Page, slot: number): Promise<Warrior | null> {
  if (!(await touchState(host, "rygar", slot)).drives) return null;
  return host.evaluate((player) => {
    const core = (
      window as unknown as {
        __WMA_CORE__: { readMemory(c: string, s: string, a: number, n: number): Uint8Array };
      }
    ).__WMA_CORE__;
    const read = (addr: number, count: number): Uint8Array =>
      core.readMemory(":maincpu", "program", addr, count);
    const body = read(player === 0 ? 0xc0ce : 0xc1be, 9);
    // How far the round has scrolled.
    const [low, high] = read(0xc048, 2);
    return {
      x: body[8]! + low! + high! * 256,
      y: body[7]!,
      jumps: (body[1]! & 1) !== 0,
      attacks: (body[1]! & 2) !== 0,
    };
  }, slot);
}

const there = async (host: Page, slot: number): Promise<Warrior> => {
  const found = await warrior(host, slot);
  expect(found).not.toBeNull();
  return found!;
};

/** Coins and Start in the phone's Config menu, until its game runs. */
async function begin(phone: Page, coins = 1): Promise<void> {
  const hint = phone.locator(".touch-hint");
  await expect(hint).toBeVisible({ timeout: 120_000 });
  await expect(hint).toContainText("Drag and hold to run");
  await expect(hint).toContainText("second finger to jump");
  await expect(hint).toContainText(`press Coin${coins > 1 ? " twice" : ""}`);
  await phone.getByRole("button", { name: "Config" }).tap();
  for (let i = 1; i <= coins; i += 1) {
    await phone.getByRole("button", { name: "Coin" }).tap();
    await expect(phone.getByText(`Credits: ${i}`)).toBeVisible({ timeout: 60_000 });
  }
  await phone.getByRole("button", { name: "Start" }).tap();
  await phone.locator(".touch-game.playing").waitFor({ state: "attached", timeout: 90_000 });
}

/** Runs to both sides on one finger, and jumps with a second one on the way. */
async function run(phone: Page, host: Page, slot: number): Promise<void> {
  const { send } = await touchGame(phone, "rygar", host);
  // Any of this starts over when he is hit in the middle of it.
  await expect(async () => {
    // Online, the partner's turn comes first or after each lost life.
    await expect.poll(async () => (await warrior(host, slot)) !== null, { timeout: 60_000 }).toBe(true);
    const finger = { x: 200, y: 540 };
    /** The finger goes to this side and stays; he turns and runs on by himself. */
    const hold = async (side: number): Promise<void> => {
      for (let i = 0; i < 4; i += 1) {
        finger.x += side * 14;
        await send("touchMove", [[finger.x, finger.y]]);
        await phone.waitForTimeout(16);
      }
      const from = await there(host, slot);
      await expect
        .poll(async () => ((await there(host, slot)).x - from.x) * side, { timeout: 5000 })
        .toBeGreaterThan(12);
    };
    await send("touchStart", [[finger.x, finger.y]]);
    try {
      await hold(1);
      // A second finger jumps, and he goes on to the right in the air.
      const from = await there(host, slot);
      await send("touchStart", [[finger.x, finger.y], [60, 300]]);
      await expect.poll(async () => (await there(host, slot)).jumps, { timeout: 2000 }).toBe(true);
      await send("touchMove", [[finger.x, finger.y]]);
      await expect
        .poll(
          async () => {
            const at = await there(host, slot);
            return at.jumps && at.y < from.y - 20 && at.x > from.x + 10;
          },
          { timeout: 2000, intervals: [30] },
        )
        .toBe(true);
      await expect.poll(async () => (await there(host, slot)).jumps, { timeout: 3000 }).toBe(false);
      await hold(-1);
    } finally {
      await send("touchEnd", []);
    }
    const stopped = await there(host, slot);
    await phone.waitForTimeout(300);
    expect(Math.abs((await there(host, slot)).x - stopped.x)).toBeLessThan(6);
  }).toPass({ timeout: 240_000, intervals: [1000] });
}

/** How often he was seen attacking, in 20 looks. */
async function attacks(host: Page, slot: number): Promise<number> {
  let count = 0;
  for (let i = 0; i < 20; i += 1) {
    if ((await there(host, slot)).attacks) count += 1;
    await host.waitForTimeout(30);
  }
  return count;
}

test("rygar: is played with fingers", async ({ browser }) => {
  test.setTimeout(480_000);
  const page = await (await englishContext(browser, PHONE)).newPage();
  await page.goto("/#/game/rygar");
  await begin(page);
  await run(page, page, 0);
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/rygar.png` });

  const { tap } = await touchGame(page, "rygar");
  const doubleTap = async (): Promise<void> => {
    await tap(195, 610);
    await page.waitForTimeout(100);
    await tap(195, 610);
  };
  const label = page.locator(".touch-fire");
  await expect(label).toHaveText("Auto attack on");
  await expect(async () => expect(await attacks(page, 0)).toBeGreaterThan(0)).toPass({ timeout: 60_000 });
  await doubleTap();
  await expect(label).toHaveText("Auto attack off");
  await page.waitForTimeout(500);
  await expect(async () => expect(await attacks(page, 0)).toBe(0)).toPass({ timeout: 60_000 });
  // A single tap attacks once.
  await expect(async () => {
    await page.waitForTimeout(400);
    await tap(195, 610);
    await expect
      .poll(async () => (await there(page, 0)).attacks, { timeout: 500, intervals: [20] })
      .toBe(true);
    await page.waitForTimeout(400);
    expect(await attacks(page, 0)).toBe(0);
  }).toPass({ timeout: 60_000 });
  await expect(label).toHaveText("Auto attack off");
  await doubleTap();
  await expect(label).toHaveText("Auto attack on");

  // Nobody plays any more, so the lives are soon lost, and the game goes on where it was.
  const game = page.locator(".touch-game");
  await expect(game).not.toHaveClass(/playing/, { timeout: 240_000 });
  expect(await page.evaluate(() => {
    const core = (window as unknown as {
      __WMA_CORE__: { readMemory(c: string, s: string, a: number, n: number): Uint8Array };
    }).__WMA_CORE__;
    return String.fromCharCode(...core.readMemory(":maincpu", "program", 0xd14c, 8));
  })).toBe("CONTINUE");
  await expect(page.locator(".touch-hint strong")).toHaveText("Continuing…");
  // Sooner than the countdown and a new game would take.
  await expect(game).toHaveClass(/playing/, { timeout: 10_000 });
  await page.context().close();
});

for (const phoneSlot of [1, 0]) {
  test(`rygar online: a phone is player ${phoneSlot + 1} against a computer`, async ({ browser }) => {
    test.setTimeout(480_000);
    const room = `rygar-${phoneSlot}-${Date.now().toString(36)}`;
    const computer = await (await englishContext(browser, COMPUTER)).newPage();
    const phone = await (await englishContext(browser, PHONE)).newPage();
    const pages = phoneSlot === 0 ? [phone, computer] : [computer, phone];
    const hashes = [collectHashes(computer), collectHashes(phone)] as const;
    const desyncs = [desyncFrames(computer), desyncFrames(phone)] as const;
    for (const [i, page] of pages.entries()) {
      await page.goto(`/?token=${mintToken("dev", `rygar-p${i + 1}`)}#/game/rygar/room/${room}`);
      await expect(page.locator(".lobby-slot")).toHaveCount(i + 1, { timeout: 60_000 });
    }
    // The headless hit-test misses the lobby's buttons, as in netplay.e2e.ts.
    const press = (page: Page, selector: string): Promise<void> =>
      page.locator(selector).evaluate((el) => (el as HTMLElement).click());
    for (const page of pages) await press(page, ".ready-toggle");
    await expect(pages[0]!.locator(".start-game")).toBeEnabled({ timeout: 60_000 });
    await press(pages[0]!, ".start-game");

    /** The computer's warrior runs with the keys, when its turn comes. */
    const useKeys = (): Promise<void> =>
      expect(async () => {
        const slot = 1 - phoneSlot;
        await expect
          .poll(async () => (await warrior(computer, slot)) !== null, { timeout: 90_000 })
          .toBe(true);
        const from = await there(computer, slot);
        await computer.keyboard.press("ArrowRight", { delay: 400 });
        expect((await there(computer, slot)).x - from.x).toBeGreaterThan(5);
      }).toPass({ timeout: 180_000, intervals: [500] });

    // Only player 2 can start a game for two, and player 1 has the first turn.
    if (phoneSlot === 1) {
      await begin(phone, 2);
      await useKeys();
      await run(phone, phone, 1);
    } else {
      await expect(phone.locator(".touch-hint")).toBeVisible({ timeout: 120_000 });
      await expect(async () => {
        const { credits } = await touchState(computer, "rygar", 1);
        await computer.keyboard.press(credits < 2 ? "Digit5" : "Digit1", { delay: 200 });
        await expect(phone.locator(".touch-game.playing")).toBeAttached({ timeout: 1000 });
      }).toPass({ timeout: 90_000 });
      await run(phone, phone, 0);
      await useKeys();
    }
    if (process.env.SHOTS) await phone.screenshot({ path: `${process.env.SHOTS}/rygar-online-${phoneSlot}.png` });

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
  test(`rygar stream: a phone ${phoneSlot ? "joins" : "hosts"} a computer`, async ({ browser }) => {
    test.setTimeout(480_000);
    const room = `rygar-${Date.now().toString(36)}`;
    const sides = phoneSlot ? [COMPUTER, PHONE] : [PHONE, COMPUTER];
    const pages: Page[] = [];
    for (const [i, side] of sides.entries()) {
      const page = await (await englishContext(browser, side)).newPage();
      pages.push(page);
      await page.goto(`/?token=${mintToken("dev", `rygar-s${i + 1}`)}#/game/rygar/room/${room}/stream`);
      if (i > 0) continue;
      await expect(page.locator(".viewer-status")).toContainText("hosting", { timeout: 120_000 });
      await expect
        .poll(() => touchState(page, "rygar", 0).then(() => true, () => false), { timeout: 60_000 })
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
    if (process.env.SHOTS) await phone.screenshot({ path: `${process.env.SHOTS}/rygar-stream-${phoneSlot}.png` });
    for (const page of pages) await page.context().close();
  });
}
