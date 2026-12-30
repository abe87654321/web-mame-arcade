/**
 * Guerrilla War with fingers (T88) on an emulated phone, with the real core and ROM: alone,
 * in an online match with a computer, and in stream play. The first finger runs and aims, a
 * second one that slides aims elsewhere, and one that taps throws a grenade.
 *
 * Needs the built core and the ROM (both gitignored); skipped without them, as in
 * CI. Run: pnpm --filter @wma/e2e test:e2e touch-gwar.e2e.ts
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
).find((game) => game.driver === "gwar")!;

const PHONE = { viewport: { width: 390, height: 664 }, hasTouch: true, isMobile: true };
const COMPUTER = { viewport: { width: 700, height: 600 } };

test.beforeEach(() => {
  test.skip(
    !existsSync(resolve(here, `../packages/web/public/static/cores/gwar/${coreVersion}`)) ||
      !existsSync(resolve(here, "../roms/gwar.zip")),
    "missing core/ROM for gwar",
  );
});

interface Soldier {
  /** The place in the area, more to the right and more up. */
  x: number;
  up: number;
  /** Eighths of a turn clockwise from up. */
  aim: number;
  grenades: number;
  /** Counts down between two shots, and is 0 when he does not fire. */
  shot: number;
}

/** The soldier of player `slot` on the page that runs the game, or null while out of the game. */
async function soldier(host: Page, slot: number): Promise<Soldier | null> {
  if (!(await touchState(host, "gwar", slot)).drives) return null;
  return host.evaluate((player) => {
    const core = (
      window as unknown as {
        __WMA_CORE__: { readMemory(c: string, s: string, a: number, n: number): Uint8Array };
      }
    ).__WMA_CORE__;
    const record = core.readMemory(":maincpu", "program", 0xe3bc + player * 0x64, 0x64);
    const word = (at: number): number => record[at]! | (record[at + 1]! << 8);
    // Two decimal digits.
    const grenades = record[0x4f]!;
    return {
      x: word(4),
      up: word(6),
      aim: record[0x17]! / 2,
      grenades: (grenades >> 4) * 10 + (grenades & 0xf),
      shot: record[0x46]!,
    };
  }, slot);
}

const there = async (host: Page, slot: number): Promise<Soldier> => {
  const found = await soldier(host, slot);
  expect(found).not.toBeNull();
  return found!;
};

/** One coin and Start in the phone's Config menu, until its game runs. */
async function begin(phone: Page, credits = 1): Promise<void> {
  const hint = phone.locator(".touch-hint");
  await expect(hint).toBeVisible({ timeout: 120_000 });
  await expect(hint).toContainText("Drag and hold to run and aim");
  await expect(hint).toContainText("Slide it to aim another way");
  await expect(hint).toContainText(/press Coin$|press CoinDrag/);
  await phone.getByRole("button", { name: "Config" }).tap();
  await phone.getByRole("button", { name: "Coin" }).tap();
  await expect(phone.getByText(`Credits: ${credits}`)).toBeVisible();
  await expect(phone.getByRole("button", { name: "Start" })).toBeEnabled({ timeout: 60_000 });
  await phone.getByRole("button", { name: "Start" }).tap();
  await phone.locator(".touch-game.playing").waitFor({ state: "attached", timeout: 90_000 });
}

const WAYS = { up: [0, -1, 0], right: [1, 0, 2], down: [0, 1, 4], left: [-1, 0, 6] } as const;

/** Runs, aims elsewhere on the way, and throws a grenade. */
async function run(phone: Page, host: Page, slot: number): Promise<void> {
  const { send, lift } = await touchGame(phone, "gwar", host);
  // Any of this starts over when he is hit in the middle of it.
  await expect(async () => {
    await expect.poll(async () => (await soldier(host, slot)) !== null, { timeout: 30_000 }).toBe(true);
    const first = { x: 100, y: 540 };
    const second = { x: 300, y: 540 };
    const aims = (aim: number): Promise<void> =>
      expect.poll(async () => (await there(host, slot)).aim, { timeout: 3000 }).toBe(aim);
    const slide = async (finger: typeof first, way: keyof typeof WAYS, both: boolean): Promise<void> => {
      for (let i = 0; i < 4; i += 1) {
        finger.x += WAYS[way][0] * 14;
        finger.y += WAYS[way][1] * 14;
        await send("touchMove", both ? [[first.x, first.y], [second.x, second.y]] : [[first.x, first.y]]);
        await phone.waitForTimeout(16);
      }
    };
    await send("touchStart", [[first.x, first.y]]);
    try {
      // The gun follows him while nobody aims elsewhere.
      await slide(first, "left", false);
      await aims(6);
      // To the left side of the clearing, for a long run to the right.
      await expect.poll(async () => (await there(host, slot)).x, { timeout: 5000 }).toBeLessThan(310);
      await slide(first, "right", false);
      await slide(first, "right", false);
      await aims(2);
      const from = await there(host, slot);
      await send("touchStart", [[first.x, first.y], [second.x, second.y]]);
      await slide(second, "up", true);
      await aims(0);
      await slide(second, "left", true);
      await slide(second, "left", true);
      await aims(6);
      if (process.env.SHOTS) await phone.screenshot({ path: `${process.env.SHOTS}/gwar-aim-${slot}.png` });
      // He has run to the right all the time.
      expect((await there(host, slot)).x - from.x).toBeGreaterThan(15);
      expect((await there(host, slot)).grenades).toBe(from.grenades);
      await lift(1, second.x, second.y);
      await aims(2);
      // A second finger that does not slide throws a grenade.
      await slide(first, "left", false);
      await slide(first, "left", false);
      const before = await there(host, slot);
      await send("touchStart", [[first.x, first.y], [300, 400]]);
      await phone.waitForTimeout(100);
      await lift(1, 300, 400);
      await expect
        .poll(async () => (await there(host, slot)).grenades, { timeout: 3000 })
        .toBe(before.grenades - 1);
      expect(before.x - (await there(host, slot)).x).toBeGreaterThan(5);
    } finally {
      await send("touchEnd", []);
    }
    await phone.waitForTimeout(400);
    const stopped = await there(host, slot);
    await phone.waitForTimeout(400);
    // He stands and aims where he last did.
    expect(await there(host, slot)).toMatchObject({ x: stopped.x, up: stopped.up, aim: 6 });
  }).toPass({ timeout: 240_000, intervals: [1000] });
}

/** How often he was seen firing, in 20 looks. */
async function shots(host: Page, slot: number): Promise<number> {
  let count = 0;
  for (let i = 0; i < 20; i += 1) {
    if ((await there(host, slot)).shot > 0) count += 1;
    await host.waitForTimeout(30);
  }
  return count;
}

test("gwar: is played with fingers", async ({ browser }) => {
  test.setTimeout(480_000);
  const page = await (await englishContext(browser, PHONE)).newPage();
  await page.goto("/#/game/gwar");
  await begin(page);
  await run(page, page, 0);

  const { tap, send } = await touchGame(page, "gwar");
  const doubleTap = async (): Promise<void> => {
    await tap(195, 610);
    await page.waitForTimeout(100);
    await tap(195, 610);
  };
  const label = page.locator(".touch-fire");
  await expect(label).toHaveText("Auto fire on");
  expect(await shots(page, 0)).toBeGreaterThan(0);
  await doubleTap();
  await expect(label).toHaveText("Auto fire off");
  await page.waitForTimeout(500);
  expect(await shots(page, 0)).toBe(0);
  await doubleTap();
  await expect(label).toHaveText("Auto fire on");
  await doubleTap();

  // He runs into the enemies and does not fire, so the lives are soon lost.
  const game = page.locator(".touch-game");
  await send("touchStart", [[195, 600]]);
  // To the middle, where the way up is free.
  await send("touchMove", [[235, 600]]);
  await expect.poll(async () => (await there(page, 0)).x, { timeout: 5000, intervals: [50] }).toBeGreaterThan(335);
  let steps = 0;
  await expect(async () => {
    // Up, and then to and fro, or he is safe behind the sandbags of the first trench.
    const at = steps < 12 ? [235, 500] : [235 + (steps % 4 < 2 ? 60 : -60), 560];
    steps += 1;
    await send("touchMove", [at]);
    await expect(game).not.toHaveClass(/playing/, { timeout: 1500 });
  }).toPass({ timeout: 240_000, intervals: [0] });
  await send("touchEnd", []);
  await expect(page.locator(".touch-hint strong")).toHaveText("Continuing…");
  await expect(game).toHaveClass(/playing/, { timeout: 30_000 });
  await page.context().close();
});

for (const phoneSlot of [1, 0]) {
  test(`gwar online: a phone is player ${phoneSlot + 1} against a computer`, async ({ browser }) => {
    test.setTimeout(480_000);
    const room = `gwar-${phoneSlot}-${Date.now().toString(36)}`;
    const computer = await (await englishContext(browser, COMPUTER)).newPage();
    const phone = await (await englishContext(browser, PHONE)).newPage();
    const pages = phoneSlot === 0 ? [phone, computer] : [computer, phone];
    const hashes = [collectHashes(computer), collectHashes(phone)] as const;
    const desyncs = [desyncFrames(computer), desyncFrames(phone)] as const;
    for (const [i, page] of pages.entries()) {
      await page.goto(`/?token=${mintToken("dev", `gwar-p${i + 1}`)}#/game/gwar/room/${room}`);
      await expect(page.locator(".lobby-slot")).toHaveCount(i + 1, { timeout: 60_000 });
    }
    // The headless hit-test misses the lobby's buttons, as in netplay.e2e.ts.
    const press = (page: Page, selector: string): Promise<void> =>
      page.locator(selector).evaluate((el) => (el as HTMLElement).click());
    for (const page of pages) await press(page, ".ready-toggle");
    await expect(pages[0]!.locator(".start-game")).toBeEnabled({ timeout: 60_000 });
    await press(pages[0]!, ".start-game");

    /** The computer's soldier runs with the keys. */
    const useKeys = (): Promise<void> =>
      expect(async () => {
        const slot = 1 - phoneSlot;
        const from = await there(computer, slot);
        await computer.keyboard.press("ArrowRight", { delay: 400 });
        await computer.keyboard.press("ArrowUp", { delay: 200 });
        const at = await there(computer, slot);
        expect(Math.abs(at.x - from.x) + Math.abs(at.up - from.up)).toBeGreaterThan(5);
      }).toPass({ timeout: 60_000, intervals: [500] });

    // Player 2's Start is for both, and one coin of player 2 pays for that.
    if (phoneSlot === 1) {
      await begin(phone, 2);
    } else {
      await begin(phone);
      await expect(async () => {
        const { credits } = await touchState(computer, "gwar", 1);
        await computer.keyboard.press(credits < 1 ? "Digit5" : "Digit1", { delay: 200 });
        expect(await soldier(computer, 1)).not.toBeNull();
      }).toPass({ timeout: 90_000 });
    }
    await useKeys();
    await run(phone, phone, phoneSlot);
    await useKeys();
    if (process.env.SHOTS) await phone.screenshot({ path: `${process.env.SHOTS}/gwar-online-${phoneSlot}.png` });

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
  test(`gwar stream: a phone ${phoneSlot ? "joins" : "hosts"} a computer`, async ({ browser }) => {
    test.setTimeout(480_000);
    const room = `gwar-${Date.now().toString(36)}`;
    const sides = phoneSlot ? [COMPUTER, PHONE] : [PHONE, COMPUTER];
    const pages: Page[] = [];
    for (const [i, side] of sides.entries()) {
      const page = await (await englishContext(browser, side)).newPage();
      pages.push(page);
      await page.goto(`/?token=${mintToken("dev", `gwar-s${i + 1}`)}#/game/gwar/room/${room}/stream`);
      if (i > 0) continue;
      await expect(page.locator(".viewer-status")).toContainText("hosting", { timeout: 120_000 });
      await expect
        .poll(() => touchState(page, "gwar", 0).then(() => true, () => false), { timeout: 60_000 })
        .toBe(true);
    }
    const [host, guest] = pages as [Page, Page];
    await expect
      .poll(() => guest.evaluate(() => document.querySelector("video")?.videoWidth ?? 0), { timeout: 60_000 })
      .toBeGreaterThan(0);
    const phone = pages[phoneSlot]!;
    await begin(phone, phoneSlot + 1);
    await run(phone, host, phoneSlot);
    if (process.env.SHOTS) await phone.screenshot({ path: `${process.env.SHOTS}/gwar-stream-${phoneSlot}.png` });
    for (const page of pages) await page.context().close();
  });
}
