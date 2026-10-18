/**
 * T54 netplay performance probe. Runs a real two-tab match for the requested
 * drivers and reads the DEV-only `window.__WMA_PERF__` / `__WMA_METRICS__`
 * snapshots the app publishes. It asserts only self-consistency; the numbers
 * are the input to the T54 profiling report and the go/no-go memo.
 *
 * Run:
 *   WMA_E2E_DRIVERS=rygar,commando,raiden pnpm --filter @wma/e2e test:perf
 *   WMA_E2E_DRIVERS=rygar,commando,raiden WMA_PERF_OCCLUDE=1 pnpm --filter @wma/e2e test:perf
 *
 * `WMA_PERF_OCCLUDE=1` brings one page to the front and leaves the other in the
 * background. Chromium headless is only an approximation of OS-window
 * occlusion; the authoritative check is the manual two-window run documented
 * in docs/tasks/T54-netplay-performance-strategy.md.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, type Page } from "@playwright/test";
import { mintToken } from "./support/token";

const here = dirname(fileURLToPath(import.meta.url));
const SECRET = "dev";
const WARMUP_FRAMES = Number(process.env.WMA_PERF_WARMUP_FRAMES ?? 60);
const ACTIVE_SAMPLES = Number(process.env.WMA_PERF_ACTIVE_SAMPLES ?? 30);
const OCCLUDE = process.env.WMA_PERF_OCCLUDE === "1";
const DEFAULT_DRIVERS = ["rygar", "commando", "raiden"];

interface GameEntry {
  driver: string;
  coreVersion: string;
  netplayMode: string;
}
interface Fixture {
  players: Record<string, unknown>;
}
interface PerfSnapshot {
  samples: number;
  raf: { arrivals: number; fps: number; longestGapMs: number; gapsOver50: number };
  tick: { meanMs: number; p95Ms: number; maxMs: number };
  activeSamples: number;
  activeTick: { meanMs: number; p95Ms: number; maxMs: number };
  activeParts: Record<string, number>;
  activeOutsideCoreMs: number | null;
  activeOutsideCorePct: number | null;
  parts: Record<string, number>;
  residualMs: number | null;
  outsideCoreMs: number | null;
  outsideCorePct: number | null;
}
interface PeerMetrics {
  slot: number;
  lostAfterBoth: number;
  received: number;
  duplicates: number;
  p2pGaps: number;
  relayGaps: number;
}
interface MetricsSnapshot {
  frame: number;
  peers: PeerMetrics[];
}

const games = JSON.parse(
  readFileSync(resolve(here, "../packages/web/public/games.json"), "utf8"),
) as GameEntry[];

function list(value: string | undefined): string[] {
  return (value ?? "")
    .split(",")
    .map((driver) => driver.trim())
    .filter((driver) => driver.length > 0);
}

const DRIVERS = process.env.WMA_E2E_DRIVERS
  ? list(process.env.WMA_E2E_DRIVERS)
  : DEFAULT_DRIVERS;

async function readSnapshots(page: Page): Promise<{
  perf: PerfSnapshot;
  metrics: MetricsSnapshot | null;
  visibility: string;
}> {
  return page.evaluate(() => {
    const win = window as unknown as {
      __WMA_PERF__?: PerfSnapshot;
      __WMA_METRICS__?: MetricsSnapshot;
    };
    if (!win.__WMA_PERF__) throw new Error("no __WMA_PERF__ snapshot");
    return {
      perf: win.__WMA_PERF__,
      metrics: win.__WMA_METRICS__ ?? null,
      visibility: document.visibilityState,
    };
  });
}

for (const driver of DRIVERS) {
  const entry = games.find((game) => game.driver === driver);
  const coreDir = entry
    ? resolve(
        here,
        `../packages/web/public/static/cores/${driver}/${entry.coreVersion}`,
      )
    : "";
  const romZip = resolve(here, `../roms/${driver}.zip`);
  const fixturePath = resolve(here, `fixtures/inputs/${driver}.e2e.json`);

  test.describe(`netplay perf: ${driver}`, () => {
    test.skip(
      entry === undefined || !existsSync(coreDir) || !existsSync(romZip),
      `missing core/ROM for ${driver}; build with core/build-wasm.sh ${driver}`,
    );
    test.skip(
      !existsSync(fixturePath),
      `no ${driver} input fixture; add e2e/fixtures/inputs/${driver}.e2e.json`,
    );

    test(`measures a two-tab ${entry?.netplayMode ?? "lockstep"} match`, async ({
      browser,
    }) => {
      const fixture = JSON.parse(readFileSync(fixturePath, "utf8")) as Fixture;
      const room = `perf-${driver}-${Date.now().toString(36)}`;
      const context = await browser.newContext({ viewport: { width: 960, height: 720 } });

      const open = async (sub: string): Promise<Page> => {
        const page = await context.newPage();
        await page.addInitScript(
          ({ players, force }) => {
            const win = window as unknown as {
              __WMA_TEST_INPUT__?: unknown;
              __WMA_TEST_ROLLBACK__?: unknown;
            };
            win.__WMA_TEST_INPUT__ = { players };
            if (force) win.__WMA_TEST_ROLLBACK__ = true;
          },
          {
            players: fixture.players,
            force: entry?.netplayMode === "rollback",
          },
        );
        await page.goto(`/?token=${mintToken(SECRET, sub)}#/game/${driver}/room/${room}`);
        return page;
      };

      const p1 = await open("perf-p1");
      const p2 = await open("perf-p2");

      await expect(p1.locator(".lobby-slot")).toHaveCount(2, { timeout: 60_000 });
      await expect(p2.locator(".lobby-slot")).toHaveCount(2, { timeout: 60_000 });

      const press = (page: Page, selector: string): Promise<void> =>
        page.locator(selector).evaluate((el) => (el as HTMLElement).click());

      await press(p1, ".ready-toggle");
      await press(p2, ".ready-toggle");

      const startButtons = async (): Promise<number> =>
        (await p1.locator(".start-game").count()) +
        (await p2.locator(".start-game").count());
      await expect.poll(startButtons, { timeout: 20_000 }).toBe(1);
      const host = (await p1.locator(".start-game").count()) > 0 ? p1 : p2;
      await expect(host.locator(".start-game")).toBeEnabled();
      await press(host, ".start-game");

      // Keep the foreground page visible; the background one is the one we
      // want to observe when WMA_PERF_OCCLUDE is set.
      if (OCCLUDE) await host.bringToFront();

      // Let WASM/JIT settle, then clear the meter so the reported numbers are
      // steady-state rather than first-step compilation.
      const waitForFrame = (page: Page) =>
        page.waitForFunction(
          (min) =>
            ((window as unknown as { __WMA_METRICS__?: { frame: number } })
              .__WMA_METRICS__?.frame ?? 0) >= min,
          WARMUP_FRAMES,
          { timeout: 180_000 },
        );
      await Promise.all([waitForFrame(p1), waitForFrame(p2)]);
      await Promise.all([
        p1.evaluate(() =>
          (window as unknown as { __WMA_PERF_RESET__?: () => void }).__WMA_PERF_RESET__?.(),
        ),
        p2.evaluate(() =>
          (window as unknown as { __WMA_PERF_RESET__?: () => void }).__WMA_PERF_RESET__?.(),
        ),
      ]);

      const waitForActive = (page: Page) =>
        page.waitForFunction(
          (min) =>
            ((window as unknown as { __WMA_PERF__?: { activeSamples: number } })
              .__WMA_PERF__?.activeSamples ?? 0) >= min,
          ACTIVE_SAMPLES,
          { timeout: 180_000 },
        );
      await Promise.all([waitForActive(p1), waitForActive(p2)]);

      for (const [client, page] of [
        ["P1", p1],
        ["P2", p2],
      ] as const) {
        const { perf, metrics, visibility } = await readSnapshots(page);
        const peer = metrics?.peers[0];
        console.log(
          `NETPLAY-PERF ${JSON.stringify({
            driver,
            mode: entry?.netplayMode ?? "lockstep",
            client,
            visibility,
            occludedRun: OCCLUDE,
            samples: perf.samples,
            fps: Math.round(perf.raf.fps * 10) / 10,
            longestGapMs: Math.round(perf.raf.longestGapMs),
            gapsOver50: perf.raf.gapsOver50,
            activeSamples: perf.activeSamples,
            activeTickMs: Math.round(perf.activeTick.meanMs * 10) / 10,
            activeP95Ms: Math.round(perf.activeTick.p95Ms * 10) / 10,
            activeMaxMs: Math.round(perf.activeTick.maxMs * 10) / 10,
            activeStepMs: Math.round((perf.activeParts.step ?? 0) * 10) / 10,
            activeSaveMs: Math.round((perf.activeParts.save ?? 0) * 10) / 10,
            activeHashMs: Math.round((perf.activeParts.hash ?? 0) * 10) / 10,
            activeSendMs: Math.round((perf.activeParts.send ?? 0) * 10) / 10,
            activeOutsideCoreMs:
              Math.round((perf.activeOutsideCoreMs ?? 0) * 10) / 10,
            activeOutsideCorePct:
              Math.round((perf.activeOutsideCorePct ?? 0) * 10) / 10,
            tickMs: Math.round(perf.tick.meanMs * 10) / 10,
            stepMs: Math.round((perf.parts.step ?? 0) * 10) / 10,
            residualMs: Math.round((perf.residualMs ?? 0) * 10) / 10,
            frame: metrics?.frame ?? null,
            lostAfterBoth: peer?.lostAfterBoth ?? 0,
            received: peer?.received ?? 0,
            p2pGaps: peer?.p2pGaps ?? 0,
            relayGaps: peer?.relayGaps ?? 0,
            duplicates: peer?.duplicates ?? 0,
          })}`,
        );

        expect(perf.samples, `${client} has no tick samples`).toBeGreaterThan(0);
        expect(
          perf.activeSamples,
          `${client} has no active (stepping) ticks`,
        ).toBeGreaterThan(0);
        expect(perf.raf.fps, `${client} reports no rAF cadence`).toBeGreaterThan(0);
        expect(
          perf.activeTick.meanMs,
          `${client} active tick is negative`,
        ).toBeGreaterThanOrEqual(0);
        expect(
          perf.activeOutsideCoreMs ?? 0,
          `${client} outside-core time is negative`,
        ).toBeGreaterThanOrEqual(0);
        expect(
          perf.activeParts.step ?? 0,
          `${client} step time is missing`,
        ).toBeGreaterThan(0);
      }

      await context.close();
    });
  });
}
