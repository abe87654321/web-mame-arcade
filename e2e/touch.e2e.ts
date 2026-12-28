/**
 * Raiden Touch on an emulated phone (T76), with the real core and ROM: a tap
 * starts a game, a tap and a drag move the ship to the right place on the
 * screen, a second finger drops one bomb without moving it, and so does the
 * bomb button.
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

/** Start a game with a tap and fly the ship to 95,195. */
async function play(page: Page) {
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

  await tap(200, 620);
  await page.locator(".touch-game.playing").waitFor({ state: "attached", timeout: 60_000 });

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

  return { send, tap, ship, px, close };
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

test("raidentouch: the bomb button drops one bomb", async ({ page }) => {
  const { tap, ship } = await play(page);
  const before = await ship();
  const button = (await page.locator(".touch-bomb").boundingBox())!;
  await tap(button.x + button.width / 2, button.y + button.height / 2);
  await page.waitForTimeout(300);
  expect(await ship()).toEqual({ ...before, bombs: before.bombs - 1 });
});
