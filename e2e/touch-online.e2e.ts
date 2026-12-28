/**
 * An online Raiden match between a computer and a phone (T76), with the real core
 * and ROM: the phone player flies their own ship with fingers and drops bombs, the
 * computer player keeps the keyboard, and both games stay the same.
 *
 * Needs the built `raiden` core and its ROM (both gitignored), so it is skipped
 * in CI. Run: pnpm --filter @wma/e2e test:e2e touch-online.e2e.ts
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, type Page } from "@playwright/test";
import { collectHashes, desyncFrames } from "./support/hashes";
import { mintToken } from "./support/token";

const here = dirname(fileURLToPath(import.meta.url));
const games = JSON.parse(
  readFileSync(resolve(here, "../packages/web/public/games.json"), "utf8"),
) as { driver: string; coreVersion: string }[];
const version = games.find((game) => game.driver === "raiden")!.coreVersion;

/** Where Raiden counts the bombs of player 1 and 2. */
const BOMBS = [0xb93, 0xbb9];

interface PlayWindow {
  __WMA_CORE__: {
    readMemory(cpu: string, space: string, addr: number, len: number): Uint8Array;
  };
}

test.beforeEach(() => {
  test.skip(
    !existsSync(resolve(here, `../packages/web/public/static/cores/raiden/${version}`)) ||
      !existsSync(resolve(here, "../roms/raiden.zip")),
    "missing core/ROM for raiden",
  );
});

/** A player's ship on the picture, in game pixels. */
const ship = (page: Page, slot: number) =>
  page.evaluate((slot) => {
    const read = (addr: number): number => {
      const bytes = (window as unknown as PlayWindow).__WMA_CORE__.readMemory(
        ":maincpu", "program", addr, 2,
      );
      return ((bytes[0]! | (bytes[1]! << 8)) << 16) >> 16;
    };
    const record = 0x11ba + slot * 0x70;
    return {
      alive: (read(record) & 1) === 1 && (read(record + 0xa) & 0xff) !== 0,
      x: read(record + 2) - read(0xd4c) - 16,
      y: 256 - (read(record + 4) - read(0xd4e)),
    };
  }, slot);

for (const phoneSlot of [1, 0]) {
  test(`raiden online: a phone is player ${phoneSlot + 1} against a computer`, async ({ browser }) => {
    const room = `touch-${phoneSlot}-${Date.now().toString(36)}`;
    const desktop = await browser.newContext({ viewport: { width: 700, height: 600 } });
    const mobile = await browser.newContext({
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
      await page.goto(`/?token=${mintToken("dev", `touch-p${i + 1}`)}#/game/raiden/room/${room}`);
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
    await phone.getByRole("button", { name: "Coin" }).tap();
    await expect(async () => {
      await computer.keyboard.press("Digit5", { delay: 200 });
      await expect(phone.getByText(/Credits: [2-9]/)).toBeVisible({ timeout: 2000 });
    }).toPass({ timeout: 60_000 });
    await phone.getByRole("button", { name: "Start" }).tap();
    await phone.locator(".touch-game.playing").waitFor({ state: "attached", timeout: 60_000 });

    // Player 2's Start starts a game for both; after player 1's, the other joins.
    await expect(async () => {
      if (!(await ship(computer, 1 - phoneSlot)).alive) {
        await computer.keyboard.press("Digit1", { delay: 200 });
      }
      expect((await ship(computer, 1 - phoneSlot)).alive).toBe(true);
    }).toPass({ timeout: 60_000, intervals: [500] });

    const cdp = await mobile.newCDPSession(phone);
    const send = (type: "touchStart" | "touchMove" | "touchEnd", points: number[][]) =>
      cdp.send("Input.dispatchTouchEvent", {
        type,
        touchPoints: points.map(([x, y], id) => ({ x: x!, y: y!, id })),
      });
    const picture = (await phone.locator("#canvas").boundingBox())!;
    const px = (x: number, y: number): [number, number] => [
      (x * picture.width) / 224,
      (y * picture.height) / 256,
    ];
    const near = (value: number, wanted: number): void =>
      expect(Math.abs(value - wanted)).toBeLessThanOrEqual(3);

    // A tap flies this player's own ship there.
    await expect(async () => {
      const [x, y] = px(75, 195);
      await send("touchStart", [[picture.x + x, picture.y + y]]);
      await phone.waitForTimeout(70);
      await send("touchEnd", []);
      await phone.waitForTimeout(700);
      const at = await ship(phone, phoneSlot);
      near(at.x, 75);
      near(at.y, 195);
    }).toPass({ timeout: 90_000, intervals: [50] });

    // A drag moves it by the same distance.
    const from = await ship(phone, phoneSlot);
    const [dx, dy] = px(25, -15);
    await send("touchStart", [[100, 620]]);
    await phone.waitForTimeout(80);
    await send("touchMove", [[100 + dx, 620 + dy]]);
    await expect(async () => {
      const at = await ship(phone, phoneSlot);
      near(at.x, from.x + 25);
      near(at.y, from.y - 15);
    }).toPass({ timeout: 10_000, intervals: [100] });
    await send("touchEnd", []);

    // Two fingers drop a bomb, and the ship stays.
    const bombs = () =>
      phone.evaluate(
        (addr) =>
          (window as unknown as PlayWindow).__WMA_CORE__.readMemory(":maincpu", "program", addr, 1)[0]!,
        BOMBS[phoneSlot]!,
      );
    const had = await bombs();
    const still = await ship(phone, phoneSlot);
    await send("touchStart", [[100, 620], [300, 400]]);
    await expect.poll(bombs, { timeout: 5000 }).toBe(had - 1);
    const after = await ship(phone, phoneSlot);
    near(after.x, still.x);
    near(after.y, still.y);
    await send("touchEnd", []);

    // The computer's keys still fly the other ship.
    const other = await ship(computer, 1 - phoneSlot);
    await computer.keyboard.press("ArrowRight", { delay: 500 });
    expect((await ship(computer, 1 - phoneSlot)).x).toBeGreaterThan(other.x + 5);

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
