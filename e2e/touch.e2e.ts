/**
 * Raiden Touch on an emulated phone (T76), with the real core and ROM: Coin and
 * Start in the Config menu start a game and a tap does not, a tap and a drag move
 * the ship to the right place on the screen, a second finger drops one bomb
 * without moving it, the game speed can be changed, and a lost game continues.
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
const version = games.find((game) => game.driver === "raidentouch")!.coreVersion;

interface PlayWindow {
  __WMA_CORE__: {
    readMemory(cpu: string, space: string, addr: number, len: number): Uint8Array;
  };
}

test.use({ viewport: { width: 390, height: 664 }, hasTouch: true, isMobile: true });

test.beforeEach(() => {
  test.skip(
    !existsSync(resolve(here, `../packages/web/public/static/cores/raiden/${version}`)) ||
      !existsSync(resolve(here, "../roms/raiden.zip")),
    "missing core/ROM for raiden",
  );
});

/** Start a game from the Config menu. */
async function start(page: Page) {
  await page.goto("/#/game/raidentouch");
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

test("raidentouch: a phone player starts, moves and bombs with fingers", async ({ page }) => {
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

test("raidentouch: the game speed can be halved", async ({ page }) => {
  await start(page);
  /** Frames run in three seconds of play. */
  const frames = () =>
    page.evaluate(async () => {
      const core = (window as unknown as { __WMA_CORE__: { step(...args: unknown[]): void } })
        .__WMA_CORE__;
      const step = core.step;
      let count = 0;
      core.step = function (...args) {
        count += 1;
        step.apply(this, args);
      };
      await new Promise((done) => setTimeout(done, 3000));
      core.step = step;
      return count;
    });
  const full = await frames();
  await page.getByRole("button", { name: "Config" }).tap();
  expect(await frames()).toBe(0);
  await page.getByLabel("Game speed").fill("50");
  await page.getByRole("button", { name: "Close" }).tap();
  const half = await frames();
  // A busy computer may miss some of the 180 frames, but not of the 90.
  expect(full).toBeGreaterThan(140);
  expect(half).toBeGreaterThan(83);
  expect(half).toBeLessThan(97);
});

test("raidentouch: a lost game continues by itself", async ({ page }) => {
  await start(page);
  const game = page.locator(".touch-game");
  // Nobody steers, so all the ships are soon lost.
  await expect(game).not.toHaveClass(/playing/, { timeout: 90_000 });
  await expect(page.locator(".touch-hint strong")).toHaveText("Continuing…");
  await expect(game).toHaveClass(/playing/, { timeout: 30_000 });
});
