/**
 * Watching a real game (T74): two players and one watcher who joins in the middle.
 * The host must upload no state before somebody watches and exactly one after,
 * and the watcher must see the same game as the players. Prints the sizes.
 *
 * Needs the built core and the ROM, like `netplay.e2e.ts`; a game without them is
 * skipped. Pick games with `WMA_E2E_DRIVERS`, and the frame at which the watcher
 * joins with `WMA_E2E_WATCH_AT`, to get past a slow boot and into real play.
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
const DRIVERS = (process.env.WMA_E2E_DRIVERS ?? "tankfrce,twinbee").split(",");
const WATCH_AT = Number(process.env.WMA_E2E_WATCH_AT ?? 300);

/** Sizes of the states this page uploads, in the order they were sent. */
function collectUploads(page: Page): number[] {
  const sizes: number[] = [];
  page.on("requestfinished", (request) => {
    if (request.method() !== "POST" || !request.url().endsWith("/snapshot")) return;
    void request.sizes().then((size) => sizes.push(size.requestBodySize));
  });
  return sizes;
}

for (const driver of DRIVERS) {
  test(`a watcher joins ${driver} and costs the host one upload`, async ({ browser }) => {
    const version = games.find((game) => game.driver === driver)?.coreVersion;
    const files = [
      `../packages/web/public/static/cores/${driver}/${version}`,
      `../roms/${driver}.zip`,
      `fixtures/inputs/${driver}.e2e.json`,
    ].map((path) => resolve(here, path));
    test.skip(!files.every((path) => existsSync(path)), `missing core, ROM or inputs for ${driver}`);
    test.setTimeout(600_000);
    const { players } = JSON.parse(readFileSync(files[2]!, "utf8")) as { players: unknown };
    const room = `watch-${driver}-${Date.now().toString(36)}`;
    const context = await browser.newContext();

    const alice = await context.newPage();
    const bob = await context.newPage();
    const uploads = collectUploads(alice);
    const hashes = collectHashes(alice);
    const desyncs = desyncFrames(alice);
    for (const page of [alice, bob]) {
      await page.addInitScript((script) => {
        (window as unknown as { __WMA_TEST_INPUT__: unknown }).__WMA_TEST_INPUT__ = script;
      }, { players });
      const name = page === alice ? "alice" : "bob";
      await page.goto(`/?token=${mintToken("dev", name)}#/game/${driver}/room/${room}`);
      await expect(page.locator(".lobby-slot")).toHaveCount(page === alice ? 1 : 2, {
        timeout: 60_000,
      });
    }
    const press = (page: Page, selector: string): Promise<void> =>
      page.locator(selector).evaluate((el) => (el as HTMLElement).click());
    await press(bob, ".ready-toggle");
    await expect(alice.locator(".start-game")).toBeEnabled({ timeout: 60_000 });
    await press(alice, ".start-game");
    const started = Date.now();
    const last = (): number => Math.max(0, ...hashes.keys());
    await expect.poll(last, { timeout: 300_000 }).toBeGreaterThanOrEqual(WATCH_AT);
    const alone = (Date.now() - started) / 1000;
    const before = uploads.splice(0);
    console.log(`${driver}: ${alone.toFixed(0)} s without a watcher, uploads:`, before);

    const carol = await context.newPage();
    // The watcher sends no hashes, so take them from its core as it steps.
    await carol.addInitScript(() => {
      interface Core {
        step(frame: number, inputs: unknown): void;
        hash(): number;
      }
      const seen: Record<number, number> = {};
      let core: Core;
      Object.assign(window, { seen });
      Object.defineProperty(window, "__WMA_CORE__", {
        get: () => core,
        set: (next: Core) => {
          core = next;
          const step = next.step.bind(next);
          next.step = (frame, inputs) => {
            step(frame, inputs);
            if (frame % 60 === 0) seen[frame] = next.hash();
          };
        },
      });
    });
    const opened = Date.now();
    await carol.goto(`/?token=${mintToken("dev", "carol")}#/game/${driver}/room/${room}/watch`);
    await expect(carol.locator(".viewer-status")).toHaveClass(/playing/, { timeout: 120_000 });
    console.log(`${driver}: watching ${((Date.now() - opened) / 1000).toFixed(1)} s after opening`);
    const seen = (): Promise<Record<number, number>> =>
      carol.evaluate(() => (window as unknown as { seen: Record<number, number> }).seen);
    const common = async (): Promise<number[]> =>
      Object.keys(await seen()).map(Number).filter((frame) => hashes.has(frame));
    await expect.poll(async () => (await common()).length, { timeout: 300_000 }).toBeGreaterThanOrEqual(3);
    const watched = await seen();
    for (const frame of await common()) {
      expect(watched[frame], `the watcher's game at frame ${frame}`).toBe(hashes.get(frame));
    }
    const seconds = ((Date.now() - opened) / 1000).toFixed(0);
    console.log(`${driver}: ${seconds} s with a watcher, uploads:`, uploads);

    // Only the state both players start from.
    expect(before).toHaveLength(1);
    expect(uploads).toHaveLength(1);
    expect(desyncs).toEqual([]);
    await context.close();
  });
}
