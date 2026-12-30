/**
 * Raiden on an emulated phone (T76), with the real core and ROM: Coin and
 * Start in the Config menu start a game and a tap does not, a tap and a drag move
 * the ship to the right place on the screen, a second finger drops one bomb
 * without moving it, the enemies can be slowed without the player, and a lost game continues.
 *
 * Needs the built `raiden` core and its ROM (both gitignored), so it is skipped
 * in CI. Run: pnpm --filter @wma/e2e test:e2e touch.e2e.ts
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, type Page } from "@playwright/test";

const here = dirname(fileURLToPath(import.meta.url));
const games = JSON.parse(
  readFileSync(resolve(here, "../packages/web/public/games.json"), "utf8"),
) as { driver: string; coreVersion: string }[];
const version = games.find((game) => game.driver === "raiden")!.coreVersion;

interface PlayWindow {
  __WMA_CORE__: {
    readMemory(cpu: string, space: string, addr: number, len: number): Uint8Array;
  };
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

test.beforeEach(() => {
  test.skip(
    !existsSync(resolve(here, `../packages/web/public/static/cores/raiden/${version}`)) ||
      !existsSync(resolve(here, "../roms/raiden.zip")),
    "missing core/ROM for raiden",
  );
});

/** Start a game from the Config menu. */
async function start(page: Page) {
  await page.goto("/#/game/raiden");
  await page.locator(".touch-layer").waitFor({ state: "attached", timeout: 120_000 });

  const cdp = await page.context().newCDPSession(page);
  const send = (type: "touchStart" | "touchMove" | "touchEnd", points: number[][]) =>
    cdp.send("Input.dispatchTouchEvent", {
      type,
      touchPoints: points.map(([x, y], id) => ({ x: x!, y: y!, id })),
    });
  const tap = async (x: number, y: number): Promise<void> => {
    await send("touchStart", [[x, y]]);
    await page.waitForTimeout(70);
    await send("touchEnd", []);
  };
  /** The ship on the picture, in game pixels, and the bombs left. */
  const ship = () =>
    page.evaluate(() => {
      const read = (addr: number): number => {
        const [low, high] = (window as unknown as PlayWindow).__WMA_CORE__.readMemory(
          ":maincpu",
          "program",
          addr,
          2,
        );
        return ((low! | (high! << 8)) << 16) >> 16;
      };
      return {
        x: read(0x11bc) - read(0xd4c) - 16,
        y: 256 - (read(0x11be) - read(0xd4e)),
        bombs: read(0xb93) & 0xff,
      };
    });
  const picture = (await page.locator("#canvas").boundingBox())!;
  // The game's 224x256 pixels are not square on a 3:4 picture.
  const px = (x: number, y: number): [number, number] => [
    (x * picture.width) / 224,
    (y * picture.height) / 256,
  ];
  const close = (value: number, wanted: number): void =>
    expect(Math.abs(value - wanted)).toBeLessThanOrEqual(2);

  // Neither starts a game by itself: no credit goes in without the Coin button.
  await tap(200, 300);
  await tap(200, 620);
  await page.waitForTimeout(1500);
  await expect(page.locator(".touch-hint strong")).toHaveText("Open Config and press Coin");
  await page.getByRole("button", { name: "Config" }).tap();
  await expect(page.getByRole("button", { name: "Start" })).toBeDisabled();
  await page.getByRole("button", { name: "Coin" }).tap();
  await expect(page.getByText("Credits: 1")).toBeVisible();
  await page.getByRole("button", { name: "Start" }).tap();
  await page.locator(".touch-game.playing").waitFor({ state: "attached", timeout: 60_000 });
  return { send, tap, ship, picture, px, close };
}

/** Start a game and fly the ship to 95,195. */
async function play(page: Page) {
  const { send, tap, ship, picture, px, close } = await start(page);

  // The ship cannot be steered until it has taken off, so tap until it obeys.
  // Everything after that is quick and near the bottom of the picture: the first
  // enemies shoot the ship down a few seconds later.
  await expect(async () => {
    const [x, y] = px(95, 195);
    await tap(picture.x + x, picture.y + y);
    await page.waitForTimeout(400);
    const at = await ship();
    close(at.x, 95);
    close(at.y, 195);
  }).toPass({ timeout: 60_000, intervals: [50] });

  return { send, ship, px, close };
}

test("raiden: a phone player starts, moves and bombs with fingers", async ({ page }) => {
  const { send, ship, px, close } = await play(page);

  // The finger is below the picture; only the distance it moves counts.
  const before = await ship();
  const [dx, dy] = px(20, -15);
  const finger = [100 + dx, 620 + dy];
  await send("touchStart", [[100, 620]]);
  await page.waitForTimeout(80);
  await send("touchMove", [finger]);
  await expect(async () => {
    const at = await ship();
    close(at.x, before.x + 20);
    close(at.y, before.y - 15);
  }).toPass({ timeout: 10_000, intervals: [100] });
  await page.waitForTimeout(100);
  const dragged = await ship();

  await send("touchStart", [finger, [300, 400]]);
  await page.waitForTimeout(100);
  await send("touchMove", [[60, 560], [340, 300]]);
  await page.waitForTimeout(300);
  expect(await ship()).toEqual({ ...dragged, bombs: dragged.bombs - 1 });
  await send("touchEnd", []);
});

test("raiden: slow enemies do not slow the player", async ({ page }) => {
  const { send, px } = await play(page);
  /** Drag up for two thirds of a second: how far the ship and the ground move. */
  const drag = async (): Promise<{ ship: number; ground: number }> => {
    const read = () =>
      page.evaluate(() => {
        const word = (addr: number): number => {
          const bytes = (window as unknown as PlayWindow).__WMA_CORE__.readMemory(
            ":maincpu", "program", addr, 2,
          );
          return bytes[0]! | (bytes[1]! << 8);
        };
        return { ground: word(0xd4e), ship: word(0x11be) - word(0xd4e), at: performance.now() };
      });
    const [, dy] = px(0, -150);
    await send("touchStart", [[100, 620]]);
    await page.waitForTimeout(80);
    await send("touchMove", [[100, 620 + dy]]);
    await page.waitForTimeout(100);
    const from = await read();
    await page.waitForTimeout(660);
    const to = await read();
    await send("touchEnd", []);
    const seconds = (to.at - from.at) / 1000;
    return { ship: (to.ship - from.ship) / seconds, ground: (to.ground - from.ground) / seconds };
  };
  await page.getByRole("button", { name: "Config" }).tap();
  await page.getByLabel("Enemy speed").fill("50");
  await page.getByRole("button", { name: "Close" }).tap();
  const slow = await drag();
  // The arcade machine's speeds are about 90 and 22 game pixels a second.
  expect(slow.ship).toBeGreaterThan(75);
  expect(slow.ground).toBeGreaterThan(8);
  expect(slow.ground).toBeLessThan(14);
});

test("raiden: a lost game continues by itself", async ({ page }) => {
  await start(page);
  const game = page.locator(".touch-game");
  // Nobody steers, so all the ships are soon lost.
  await expect(game).not.toHaveClass(/playing/, { timeout: 90_000 });
  await expect(page.locator(".touch-hint strong")).toHaveText("Continuing…");
  await expect(game).toHaveClass(/playing/, { timeout: 30_000 });
});

test.describe("on a computer", () => {
  test.use({ viewport: { width: 1280, height: 800 }, hasTouch: false, isMobile: false });

  test("raiden: keeps its usual controls", async ({ page }) => {
    await page.goto("/#/game/raiden");
    await page.locator("#canvas.screen").waitFor({ state: "attached", timeout: 60_000 });
    await expect(page.getByRole("button", { name: "Controls" })).toBeVisible();
    await expect(page.locator(".touch-layer")).toHaveCount(0);
  });
});
