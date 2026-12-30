import { englishContext } from "./support/locale";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { expect, test, type Browser, type Page } from "@playwright/test";
import { mintToken } from "./support/token";

/**
 * Dropping out of an online match (T57): the real relay, real WebRTC and the
 * real app in two pages. Only the MAME core is replaced, by a counter whose
 * state depends on every input, so this spec needs no core build and no ROM:
 *
 *   pnpm --filter @wma/e2e test:drop-out
 */
/** The stand-in's state as its boot leaves it, and how many bytes `save` returns. */
interface Boot {
  state: number;
  bytes: number;
  /** Fill the state with noise, so that packing cannot shrink it (T72). */
  noise?: boolean;
}
const testApp = (mode: string, boot: Boot): string => `
import { startApp } from "/src/app/app.ts";
const entry = {
  driver: "pattern", title: "Pattern", coreVersion: "a".repeat(64),
  mameCommit: "b".repeat(40), romHash: "c".repeat(64), supportsSave: true,
  netplayMode: "${mode}", maxPlayers: 2, screen: "vertical", romLicensed: true,
  coreBaseUrl: "/none", romZipUrl: "/none",
};
const game = { state: ${boot.state}, next: 0, states: {}, times: {}, raf: 0 };
const count = () => { game.raf += 1; requestAnimationFrame(count); };
count();
window.game = game;
await startApp({
  loadGames: async () => [entry],
  // Like a real core: the page can boot it once, a second one never starts.
  loadCore: async () => (window.booted ? new Promise(() => {}) : (window.booted = true, {
    load: (bytes, frame) => {
      if (!bytes) return Promise.resolve();
      game.state = new Uint32Array(bytes.slice(0, 4).buffer)[0];
      game.next = (frame + 1) >>> 0;
    },
    step: (frame, inputs) => {
      if (frame !== game.next) return;
      for (const mask of inputs) game.state = (Math.imul(game.state ^ mask, 16777619) + 1) >>> 0;
      game.next = frame + 1;
      game.states[frame] = game.state;
      game.times[frame] = performance.timeOrigin + performance.now();
    },
    save: () => {
      const bytes = new Uint8Array(${boot.bytes});
      for (let at = 0; ${boot.noise === true} && at < bytes.length; at += 65536) {
        crypto.getRandomValues(bytes.subarray(at, at + 65536));
      }
      bytes.set(new Uint8Array(new Uint32Array([game.state]).buffer));
      return bytes;
    },
    hash: () => game.state,
    readScore: () => 0, reset: () => {},
    // Like the real core: MAME binds JSMAME.exit too early, so calling it throws.
    destroy: () => { throw new TypeError("this.module.JSMAME.exit is not a function"); },
  })),
});
`;

interface Game {
  /** Animation frames the browser gave the page. */
  raf: number;
  next: number;
  states: Record<number, number>;
  /** When each frame ran, by the machine's clock. */
  times: Record<number, number>;
}
async function game(page: Page): Promise<Game> {
  for (;;) {
    // The page reloads before a second game: wait until the new one is up.
    const found = await page
      .evaluate(() => (window as unknown as { game?: Game }).game)
      .catch((error: unknown) => {
        if (!String(error).includes("Execution context was destroyed")) throw error;
      });
    if (found) return found;
    await page.waitForTimeout(50);
  }
}

async function open(
  browser: Browser,
  name: string,
  room: string,
  mode: string,
  boot: Boot = { state: 1, bytes: 4 },
) {
  // A window of its own: a tab behind another one gets almost no animation frames.
  const page = await (await englishContext(browser)).newPage();
  page.on("pageerror", (error) => console.log(`[${name}] ${String(error)}`));
  await page.route("**/src/main.ts*", (route) =>
    route.fulfill({ contentType: "text/javascript", body: testApp(mode, boot) }),
  );
  // Repeated runs may overlap, so each has rooms of its own.
  const id = `${room}-${test.info().repeatEachIndex}`;
  await page.goto(`/?token=${mintToken("dev", name)}#/game/pattern/room/${id}`);
  return page;
}

for (const mode of ["lockstep", "rollback"]) {
  for (const goes of ["bob", "alice"]) {
    for (const how of ["leaves", "closes the tab"]) {
      test(`${mode}: the other player plays on when ${goes} ${how}`, async ({ browser }) => {
        const room = `drop-${mode}-${goes}-${how.length}`;
        const alice = await open(browser, "alice", room, mode);
        await expect(alice.locator(".lobby-slot")).toHaveCount(1);
        const bob = await open(browser, "bob", room, mode);
        await bob.locator(".ready-toggle").click();
        await alice.locator(".start-game").click();
        await expect.poll(async () => (await game(bob)).next).toBeGreaterThan(120);
        // Both really play: hold a button on each side for a moment.
        for (const page of [alice, bob]) await page.keyboard.down("KeyZ");
        await alice.waitForTimeout(500);
        const [a, b] = [await game(alice), await game(bob)];
        for (let f = 0; f < Math.min(a.next, b.next) - 20; f++) {
          expect(b.states[f], `frame ${f}`).toBe(a.states[f]);
        }

        const [leaver, stayer] = goes === "bob" ? [bob, alice] : [alice, bob];
        if (how === "leaves") {
          await leaver.locator(".lobby-menu").click();
          await leaver.locator(".leave").click();
          await expect(leaver.locator(".lobby")).toHaveCount(0);
        } else {
          await leaver.close();
        }
        const before = await game(stayer);
        await stayer.waitForTimeout(4000);
        const after = await game(stayer);
        console.log(`${after.next - before.next} frames, ${after.raf - before.raf} rAF in 4 s`);
        expect(after.next - before.next).toBeGreaterThan(200);
        await expect(stayer.locator(".status:not(:empty)")).toHaveText("playing online");
        await expect(stayer.locator(".lobby-slot")).toHaveCount(1);

        // Coming back does not disturb the match that is still running.
        const again = await open(browser, goes, room, mode);
        await expect(again.locator(".lobby-status")).toHaveText("Match in progress");
        const later = (await game(stayer)).next;
        await stayer.waitForTimeout(1000);
        expect((await game(stayer)).next - later).toBeGreaterThan(50);
        if (process.env.SHOTS) {
          await again.screenshot({ path: `${process.env.SHOTS}/again.png` });
          await stayer.screenshot({ path: `${process.env.SHOTS}/stayer.png` });
        }
        for (const context of browser.contexts()) await context.close();
      });
    }
  }
}

async function startMatch(
  browser: Browser,
  room: string,
  mode = "rollback",
): Promise<[Page, Page]> {
  const alice = await open(browser, "alice", room, mode);
  await expect(alice.locator(".lobby-slot")).toHaveCount(1);
  const bob = await open(browser, "bob", room, mode);
  await bob.locator(".ready-toggle").click();
  await alice.locator(".start-game").click();
  await expect.poll(async () => (await game(bob)).next).toBeGreaterThan(120);
  return [alice, bob];
}

async function leave(page: Page): Promise<void> {
  await page.locator(".lobby-menu").click();
  await page.locator(".leave").click();
  await expect(page.locator(".game-lobby h1")).toHaveText("Pattern");
  await expect(page.locator(".lobby")).toHaveCount(0);
}

test("after leaving, Bob can watch Alice's game", async ({ browser }) => {
  const room = "drop-then-watch";
  const [alice, bob] = await startMatch(browser, room);
  await alice.keyboard.down("KeyZ");
  await leave(bob);
  // The browser's Back button, or the room link again.
  await bob.goBack();
  await expect(bob.locator(".lobby-status")).toHaveText("Match in progress");
  await bob.locator(".watch").click();
  await expect(bob.locator(".viewer-status")).toHaveClass(/playing/);
  await expect.poll(async () => Object.keys((await game(bob)).states).length).toBeGreaterThan(300);
  const [a, b] = [await game(alice), await game(bob)];
  for (const [frame, state] of Object.entries(b.states)) {
    if (Number(frame) < a.next - 20) expect(state, `frame ${frame}`).toBe(a.states[Number(frame)]);
  }
  if (process.env.SHOTS) await bob.screenshot({ path: `${process.env.SHOTS}/watch.png` });
  for (const context of browser.contexts()) await context.close();
});

for (const mode of ["lockstep", "rollback"]) {
  test(`${mode}: a watcher sees each frame soon after the players, one by one (T79)`, async ({
    browser,
  }) => {
    const [alice] = await startMatch(browser, `watch-delay-${mode}`, mode);
    const carol = await open(browser, "carol", `watch-delay-${mode}`, mode);
    await carol.locator(".watch").click();
    await expect(carol.locator(".viewer-status")).toHaveClass(/playing/);
    await carol.waitForTimeout(8000);
    const [a, c] = [await game(alice), await game(carol)];
    const frames = Object.keys(c.times).map(Number).slice(-240);
    const behind = frames.map((f) => c.times[f]! - a.times[f]!).sort((x, y) => x - y);
    const median = behind[120]!;
    // Two frames drawn at once: the viewer sees one of them, and then a gap.
    const pairs = (g: Game) => frames.filter((f) => g.times[f]! - g.times[f - 1]! < 4).length;
    console.log(
      `${mode}: watcher ${median.toFixed(0)} ms behind (p95 ${behind[228]!.toFixed(0)}), ` +
        `frames shown in pairs: watcher ${pairs(c)}, player ${pairs(a)} of 240`,
    );
    expect(median).toBeLessThan(80);
    expect(pairs(c)).toBeLessThan(24);
    for (const context of browser.contexts()) await context.close();
  });
}

test("Watch instead, straight from the panel of a running match", async ({ browser }) => {
  // The one who watches may be the host or the guest.
  for (const who of ["bob", "alice"]) {
    const [alice, bob] = await startMatch(browser, `panel-watch-${who}`);
    const [watcher, player] = who === "bob" ? [bob, alice] : [alice, bob];
    await watcher.locator(".lobby-menu").click();
    await watcher.locator(".watch").click();
    await expect(watcher.locator(".viewer-status")).toHaveClass(/playing/);
    const seen = async () => Object.keys((await game(watcher)).states).length;
    await expect.poll(seen).toBeGreaterThan(200);
    const [a, b] = [await game(player), await game(watcher)];
    for (const [frame, state] of Object.entries(b.states)) {
      if (Number(frame) < a.next - 20) expect(state, `frame ${frame}`).toBe(a.states[Number(frame)]);
    }
    await watcher.locator(".viewer .leave").click();
    await expect(watcher.locator(".game-lobby h1")).toHaveText("Pattern");
    for (const context of browser.contexts()) await context.close();
  }
});

for (const how of ["leave", "close their tabs", "leave together"]) {
  test(`the log has both players and both watchers when the players ${how} (T81)`, async ({
    browser,
  }) => {
    const room = `log-${how.length}-${Date.now().toString(36)}`;
    const [alice, bob] = await startMatch(browser, room, "lockstep");
    const watchers = [];
    for (const name of ["carol", "dave"]) {
      const page = await open(browser, name, room, "lockstep");
      await page.evaluate(() => (location.hash += "/watch"));
      await expect(page.locator(".viewer-status")).toHaveClass(/playing/);
      watchers.push(page);
    }
    await alice.waitForTimeout(3000);
    const played = (await game(bob)).next;
    if (how === "leave") {
      await leave(alice);
      await bob.waitForTimeout(1000);
      await leave(bob);
    } else if (how === "close their tabs") {
      await alice.close();
      await bob.waitForTimeout(1000);
      await bob.close();
    } else {
      await Promise.all([leave(alice), leave(bob)]);
    }

    const dir = `../packages/relay/data/input-logs/match/${room}-${test.info().repeatEachIndex}`;
    await expect.poll(() => (existsSync(dir) ? readdirSync(dir).length : 0)).toBe(1);
    const log = JSON.parse(
      gunzipSync(readFileSync(`${dir}/${readdirSync(dir)[0]}`)).toString("utf8"),
    );
    expect(log.start.players.map((p: { name: string }) => p.name)).toEqual(["alice", "bob"]);
    expect(log.end.frame).toBeGreaterThanOrEqual(played - 1);
    expect(log.diagnostics.viewers).toHaveLength(2);
    for (const viewer of log.diagnostics.viewers) expect(viewer.samples.length).toBeGreaterThan(0);
    for (const context of browser.contexts()) await context.close();
  });
}

test("a watcher whose connection drops comes back by itself (T82)", async ({ browser }) => {
  const room = "watcher-drops";
  const [alice] = await startMatch(browser, room, "lockstep");
  const carol = await open(browser, "carol", room, "lockstep");
  await carol.addInitScript(() => {
    const sockets: WebSocket[] = [];
    (window as unknown as { sockets: WebSocket[] }).sockets = sockets;
    window.WebSocket = class extends WebSocket {
      constructor(url: string | URL, protocols?: string | string[]) {
        super(url, protocols);
        if (String(url).endsWith("/ws")) sockets.push(this);
      }
    };
  });
  await carol.evaluate(() => (location.hash += "/watch"));
  await expect(carol.locator(".viewer-status")).toHaveClass(/playing/);
  await carol.evaluate(() =>
    (window as unknown as { sockets: WebSocket[] }).sockets.at(-1)!.close(),
  );
  await expect(carol.locator(".viewer-status")).toHaveClass(/disconnected/);
  await expect(carol.locator(".viewer-status")).toHaveClass(/playing/);
  await alice.waitForTimeout(1000);
  const [a, c] = [await game(alice), await game(carol)];
  expect(a.next - c.next).toBeLessThan(20);
  const shown = Object.keys(c.states).map(Number).filter((f) => f < a.next).slice(-30);
  for (const f of shown) expect(c.states[f], `frame ${f}`).toBe(a.states[f]);
  for (const context of browser.contexts()) await context.close();
});

test("after leaving, both can play again alone", async ({ browser }) => {
  const [alice, bob] = await startMatch(browser, "drop-then-alone");
  await leave(bob);
  await bob.getByRole("link", { name: "Play alone" }).click();
  // Alone, MAME runs by itself and nobody steps the stand-in; a core that never
  // starts leaves this at "loading".
  await expect(bob.locator(".status:not(:empty)")).toHaveText("running Pattern");

  await leave(alice);
  await alice.getByRole("button", { name: "Open a room" }).click();
  await alice.locator(".start-game").click();
  await expect.poll(async () => (await game(alice)).next).toBeGreaterThan(60);
  for (const context of browser.contexts()) await context.close();
});

test("Share video says when the relay has no video server", async ({ browser }) => {
  const [alice] = await startMatch(browser, "drop-share-video");
  await alice.locator(".lobby-menu").click();
  await alice.locator(".video-toggle").click();
  await expect(alice.locator(".lobby")).toContainText("needs a LiveKit server");
  await expect(alice.locator(".video-toggle")).toHaveCount(0);
  if (process.env.SHOTS) await alice.screenshot({ path: `${process.env.SHOTS}/share.png` });
  for (const context of browser.contexts()) await context.close();
});

test("the netplay panel and the scoreboard stay off the game picture", async ({ browser }) => {
  const [alice] = await startMatch(browser, "panel-place");
  await alice.evaluate(() => document.exitFullscreen().catch(() => {}));
  // [width, height, the panels have room beside a vertical / a horizontal game]
  for (const [width, height, vertical, horizontal] of [
    [360, 640, false, true],
    [420, 900, true, true],
    [600, 700, false, false],
    [800, 450, true, false],
    [1024, 768, true, false],
    [1280, 720, true, true],
    [1920, 1080, true, true],
    [2560, 1440, true, true],
    [2560, 1080, true, true],
  ] as const) {
    await alice.setViewportSize({ width, height });
    for (const [screen, shown] of [
      ["vertical", vertical],
      ["horizontal", horizontal],
    ] as const) {
      const result = await alice.evaluate((name) => {
        for (const host of Array.from(document.querySelectorAll(".beside-picture"))) {
          host.classList.remove("vertical", "horizontal");
          host.classList.add(name);
        }
        const ratio = name === "vertical" ? 3 / 4 : 4 / 3;
        const w = Math.min(innerWidth, innerHeight * ratio);
        const h = w / ratio;
        const picture = new DOMRect((innerWidth - w) / 2, (innerHeight - h) / 2, w, h);
        const box = (query: string) => document.querySelector(query)!.getBoundingClientRect();
        const apart = (p: DOMRect, o: DOMRect) =>
          p.right <= o.left || p.left >= o.right || p.bottom <= o.top || p.top >= o.bottom;
        const panels = [".netplay-overlay", ".scoreboard"];
        return panels.map((panel) => {
          const el = document.querySelector(panel)!;
          const p = box(panel);
          const others = [...panels, ".lobby-menu", ".controls-toggle"].filter((o) => o !== panel);
          const obstacles = [picture, ...others.map(box).filter((o) => o.width > 0)];
          return {
            shown: p.width > 0,
            free: p.width === 0 || obstacles.every((o) => apart(p, o)),
            inside: p.left >= 0 && p.top >= 0 && p.right <= innerWidth && p.bottom <= innerHeight,
            clipped: el.scrollWidth > el.clientWidth || el.scrollHeight > el.clientHeight,
          };
        });
      }, screen);
      const fine = { shown, free: true, inside: true, clipped: false };
      expect(result, `${width}x${height} ${screen}`).toEqual([fine, fine]);
      if (process.env.SHOTS) {
        await alice.screenshot({ path: `${process.env.SHOTS}/${screen}-${width}x${height}.png` });
      }
    }
  }
  for (const context of browser.contexts()) await context.close();
});

test("F11 enters and leaves full screen every time", async ({ browser }) => {
  const [alice] = await startMatch(browser, "full-screen");
  const full = () => alice.evaluate(() => document.fullscreenElement?.tagName ?? null);
  const leaveFullScreen = () => alice.evaluate(() => document.exitFullscreen());
  // The click on "Start game" was the first one after the game had booted.
  await expect.poll(full).toBe("HTML");
  await leaveFullScreen(); // what the browser does on Escape
  await expect.poll(full).toBeNull();
  await alice.keyboard.press("KeyZ");
  await alice.waitForTimeout(300);
  expect(await full()).toBeNull();
  for (let i = 0; i < 3; i++) {
    await alice.keyboard.press("F11");
    await expect.poll(full).toBe("HTML");
    await expect(alice.locator(".lobby-menu")).toBeVisible();
    if (i === 1) await leaveFullScreen();
    else await alice.keyboard.press("F11");
    await expect.poll(full).toBeNull();
  }
  for (const context of browser.contexts()) await context.close();
});

// The save-state sizes of the two biggest games (core/spike/README.md, T28).
for (const [driver, bytes] of [
  ["tankfrce", 14_514_719],
  ["twinbee", 18_917_002],
] as const) {
  test(`both play the same game with a state as big as ${driver}'s (T71)`, async ({ browser }) => {
    const room = `big-state-${driver}`;
    const alice = await open(browser, "alice", room, "lockstep", { state: 1, bytes });
    await expect(alice.locator(".lobby-slot")).toHaveCount(1);
    // Two real cores do not boot to the same bytes either (T53).
    const bob = await open(browser, "bob", room, "lockstep", { state: 2, bytes });
    const events: string[] = [];
    for (const page of [alice, bob]) {
      page.on("console", (message) => {
        const event = /\[netplay\] (\S+)/.exec(message.text())?.[1];
        if (event) events.push(event);
      });
    }
    await bob.locator(".ready-toggle").click();
    await alice.locator(".start-game").click();
    // The guest gives up waiting for the boot state after 10 s.
    await expect
      .poll(async () => (await game(bob)).next, { timeout: 30_000 })
      .toBeGreaterThan(240);
    const [a, b] = [await game(alice), await game(bob)];
    for (let f = 0; f < Math.min(a.next, b.next) - 20; f++) {
      expect(b.states[f], `frame ${f} (${events.join(", ")})`).toBe(a.states[f]);
    }
    expect(events).toContain("boot-snapshot-applied");
    expect(events).not.toContain("desync");
    for (const page of [alice, bob]) await expect(page.locator(".sync-lost")).toHaveCount(0);
    for (const context of browser.contexts()) await context.close();
  });
}

test("both are told when the relay refuses the state (T71)", async ({ browser }) => {
  test.setTimeout(120_000); // the guest first waits 10 s for a start state
  const bytes = 33 * 1024 * 1024; // over the relay's default limit
  const alice = await open(browser, "alice", "refused-state", "lockstep", {
    state: 1,
    bytes,
    noise: true,
  });
  await expect(alice.locator(".lobby-slot")).toHaveCount(1);
  const bob = await open(browser, "bob", "refused-state", "lockstep", {
    state: 2,
    bytes,
    noise: true,
  });
  const reasons: string[] = [];
  alice.on("console", (message) => {
    if (message.text().includes("resync-error")) reasons.push(message.text());
  });
  await bob.locator(".ready-toggle").click();
  await alice.locator(".start-game").click();
  for (const page of [alice, bob]) {
    await expect(page.locator(".lobby-menu")).toHaveText("Out of sync", { timeout: 40_000 });
  }
  expect(reasons[0]).toContain("snapshot upload failed: 413");
  if (process.env.SHOTS) {
    await bob.locator(".lobby-menu").click();
    await bob.screenshot({ path: `${process.env.SHOTS}/out-of-sync.png` });
  }
  for (const context of browser.contexts()) await context.close();
});
