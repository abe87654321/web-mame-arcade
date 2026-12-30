import { englishContext } from "./support/locale";
import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import { mintToken } from "./support/token";

/**
 * Stream play end to end (T56): a real relay, real WebRTC video between two
 * pages, and the real app. Only the MAME core is replaced, by a WebGL test
 * pattern whose corner lights up while player 2 holds button 1, so this spec
 * needs no core build and no ROM:
 *
 *   pnpm --filter @wma/e2e test:stream
 *
 * It also reports the guest's button-to-picture delay on this machine. Both
 * pages share one CPU and software rendering, and loopback has no network
 * delay: a real guest adds its ping.
 */
const TEST_APP = `
import { startApp } from "/src/app/app.ts";
const entry = {
  driver: "pattern", title: "Pattern", coreVersion: "a".repeat(64),
  mameCommit: "b".repeat(40), romHash: "c".repeat(64), supportsSave: false,
  netplayMode: "none", maxPlayers: 2, romLicensed: true,
  coreBaseUrl: "/none", romZipUrl: "/none",
};
const tall = { ...entry, driver: "tall", title: "Tall", screen: "vertical" };
window.coreLoads = 0;
await startApp({
  loadGames: async () => [entry, tall],
  loadCore: async (game, { canvas }) => {
    window.coreLoads += 1;
    canvas.width = 640; canvas.height = 480;
    // SDL gives the canvas as many pixels as the page shows it with.
    if (game.screen) { canvas.width = canvas.clientWidth; canvas.height = canvas.clientHeight; }
    const gl = canvas.getContext("webgl");
    const audio = new AudioContext();
    const tone = audio.createOscillator();
    const gain = audio.createGain();
    gain.gain.value = 0.05;
    tone.connect(gain); gain.connect(audio.destination); tone.start();
    gl.enable(gl.SCISSOR_TEST);
    const box = (x, y, w, h, r, g, b) => {
      gl.scissor(x, y, w, h); gl.clearColor(r, g, b, 1); gl.clear(gl.COLOR_BUFFER_BIT);
    };
    window.frames = 0;
    window.drawnAt = [];
    return {
      load: async () => {}, destroy: () => { throw new TypeError("this.module.JSMAME.exit is not a function"); },
      step: (frame, inputs) => {
        window.frames += 1;
        window.lastInputs = inputs;
        box(0, 0, 640, 480, 0, 0, 0.3);
        for (let i = 0; i < 40; i++) {
          box((i * 53 + frame * 3) % 640, (i * 37 + frame * 2) % 380, 24, 24, i / 40, 0.6, 0.2);
        }
        const lit = (inputs[1] & 16) !== 0 ? 1 : 0;
        box(0, 400, 200, 80, lit, lit, lit);
        // The frame number, one bit per box, so a watcher can tell which frame it sees.
        for (let bit = 0; bit < 8; bit++) {
          const on = (frame >> bit) & 1;
          box(240 + bit * 50, 400, 50, 80, on, on, on);
        }
        window.drawnAt[frame % 256] = performance.timeOrigin + performance.now();
      },
    };
  },
});
`;

async function open(
  context: BrowserContext,
  name: string,
  path = "/game/pattern/room/stream-e2e/stream",
): Promise<Page> {
  const page = await context.newPage();
  page.on("pageerror", (error) => console.log(`[${name}] ${String(error)}`));
  page.on("console", (message) => {
    if (message.text().includes("[stream]")) console.log(`[${name}] ${message.text()}`);
  });
  await page.route("**/src/main.ts*", (route) =>
    route.fulfill({ contentType: "text/javascript", body: TEST_APP }),
  );
  await page.goto(`/?token=${mintToken("dev", name)}#${path}`);
  return page;
}

async function expectVideo(page: Page): Promise<void> {
  await expect
    .poll(() => page.evaluate(() => document.querySelector("video")?.videoWidth ?? 0))
    .toBeGreaterThan(0);
}

/** Press and release player 2's button and time each change in the picture. */
function measureDelay(page: Page, presses: number): Promise<number[]> {
  return page.evaluate(async (count) => {
    const video = document.querySelector("video")!;
    // With PyroWave the picture is a canvas painted over the video.
    const canvas = document.querySelector<HTMLCanvasElement>(".stream-picture");
    const nextFrame = (check: () => void): void => {
      if (canvas) requestAnimationFrame(check);
      else video.requestVideoFrameCallback(check);
    };
    const probe = document.createElement("canvas");
    probe.width = probe.height = 1;
    const context = probe.getContext("2d", { willReadFrequently: true })!;
    const lit = (): boolean => {
      const w = canvas?.width ?? video.videoWidth;
      const h = canvas?.height ?? video.videoHeight;
      // The pattern's lamp: the top-left corner of the picture.
      context.drawImage(canvas ?? video, w * 0.1, h * 0.05, w * 0.1, h * 0.05, 0, 0, 1, 1);
      return context.getImageData(0, 0, 1, 1).data[0]! > 128;
    };
    const waitFor = (want: boolean): Promise<number> =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("no reaction in 5 s")), 5000);
        const check = (): void => {
          if (lit() === want) {
            clearTimeout(timer);
            resolve(performance.now());
          } else nextFrame(check);
        };
        nextFrame(check);
      });
    const delays: number[] = [];
    for (let i = 0; i < count; i++) {
      for (const down of [true, false]) {
        const start = performance.now();
        window.dispatchEvent(
          new KeyboardEvent(down ? "keydown" : "keyup", { code: "KeyZ" }),
        );
        delays.push((await waitFor(down)) - start);
        await new Promise((resolve) => setTimeout(resolve, 100 + Math.random() * 50));
      }
    }
    return delays;
  }, presses);
}

async function report(page: Page, mode: string): Promise<void> {
  await measureDelay(page, 5); // let the bitrate and buffers settle
  const delays = (await measureDelay(page, 30)).sort((a, b) => a - b);
  const at = (q: number): number => Math.round(delays[Math.floor(q * (delays.length - 1))]!);
  const overlay = await page.locator(".stream-delay").textContent();
  console.log(`${mode}, button to picture: median ${at(0.5)} ms, p95 ${at(0.95)} ms (${overlay})`);
  expect(at(0.5)).toBeLessThan(250);
}

test("a guest plays the host's only copy of the game over video", async ({ browser }) => {
  const context = await englishContext(browser);
  const host = await open(context, "alice");
  await expect(host.locator(".viewer-status")).toContainText("hosting");
  await expect
    .poll(() => host.evaluate(() => (window as unknown as { frames?: number }).frames ?? 0))
    .toBeGreaterThan(30);

  let guest = await open(context, "bob");
  await expectVideo(guest);
  await expect(guest.locator(".viewer-status")).toHaveText("streaming");
  // The guest runs no game at all.
  expect(
    await guest.evaluate(() => (window as unknown as { coreLoads: number }).coreLoads),
  ).toBe(0);
  // Sound arrives too, on its own track.
  await expect
    .poll(() =>
      guest.evaluate(
        () =>
          (document.querySelector("video")!.srcObject as MediaStream).getAudioTracks()
            .length,
      ),
    )
    .toBe(1);
  // Heard at once, without a click or key first (T69).
  expect(await guest.evaluate(() => document.querySelector("video")!.muted)).toBe(false);

  await report(guest, "video");

  // The same buttons with every frame sent whole by PyroWave, sound unchanged.
  await guest.locator(".picture").click();
  await expect(guest.locator("canvas.stream-picture")).toBeVisible();
  await report(guest, "PyroWave");

  // The choice survives a new host game, and switching back restores video.
  await host.reload();
  await expect
    .poll(() => measureDelay(guest, 1).then(() => true, () => false), { timeout: 60_000 })
    .toBe(true);
  await expect(guest.locator("canvas.stream-picture")).toBeVisible();
  await guest.locator(".picture").click();
  await expect(guest.locator("canvas.stream-picture")).toHaveCount(0);
  await measureDelay(guest, 2);

  // A guest that reloads gets the picture and its buttons back.
  await guest.reload();
  await expectVideo(guest);
  await measureDelay(guest, 2);

  // So does one that leaves and comes back.
  await guest.close();
  await expect(host.locator(".viewer-status")).toContainText("share this page");
  guest = await open(context, "bob");
  await expectVideo(guest);
  await measureDelay(guest, 2);

  // When the host reloads, the guest reconnects to the new game by itself.
  await host.reload();
  await expect
    .poll(() => measureDelay(guest, 1).then(() => true, () => false), { timeout: 60_000 })
    .toBe(true);
  await context.close();
});

/** New frames keep arriving, not just a first or frozen picture. */
async function expectMoving(page: Page): Promise<void> {
  await expectVideo(page);
  const frames = () =>
    page.evaluate(
      () => document.querySelector("video")?.getVideoPlaybackQuality().totalVideoFrames ?? 0,
    );
  const before = await frames();
  await expect.poll(frames).toBeGreaterThan(before + 20);
}

/** The panel is drawn again with every delay reading, so do not wait for it to rest. */
const leave = (page: Page): Promise<void> => page.locator(".leave").dispatchEvent("click");

test("others watch a full stream, and a player who left comes back (T61)", async ({ browser }) => {
  const context = await englishContext(browser);
  const stream = "/game/pattern/room/pattern-full/stream";
  const lobby = "/lobby/pattern";
  const host = await open(context, "alice", stream);
  await expect(host.locator(".viewer-status")).toContainText("hosting");

  const bob = await open(context, "bob", lobby);
  await bob.getByRole("link", { name: "Join" }).click();
  await expectMoving(bob);

  // Both seats are taken: the lobby offers to watch instead of an empty list.
  const carol = await open(context, "carol", lobby);
  await expect(carol.locator(".room")).toContainText("No free seat");
  await carol.getByRole("link", { name: "Watch" }).click();
  await expectMoving(carol);
  await expect(carol.locator(".viewer-status")).toHaveText("watching");

  // So does the host's own link.
  const dave = await open(context, "dave", stream);
  await expectMoving(dave);
  await expect(dave.locator(".stream-hint")).toContainText("Every seat is taken");
  await expect(host.locator(".viewer-slot")).toHaveCount(2);

  // Bob leaves while others watch, then comes back to his seat, twice.
  for (let i = 0; i < 2; i++) {
    await leave(bob);
    await expect(host.locator(".viewer-slot")).toHaveCount(1);
    await bob.getByRole("link", { name: "Join" }).click();
    // Chromium repaints a background tab about once a second, too rarely to time.
    await bob.bringToFront();
    await expectMoving(bob);
    await measureDelay(bob, 1);
  }

  // A watcher can leave and come back too.
  await leave(carol);
  await carol.getByRole("button", { name: "Watcher" }).click();
  await carol.getByRole("link", { name: "Watch" }).click();
  await expectMoving(carol);
  await carol.locator(".picture").dispatchEvent("click");
  await expect(carol.locator("canvas.stream-picture")).toBeVisible();

  // Everyone finds the picture again after the host reloads.
  await host.reload();
  for (const page of [bob, dave]) await expectMoving(page);
  await context.close();
});

test("a watcher's screen is filled by the game, not by the host's window (T64)", async ({
  browser,
}) => {
  const path = "/game/tall/room/tall-shape/stream";
  const wide = await englishContext(browser, { viewport: { width: 1280, height: 720 } });
  const host = await open(wide, "alice", path);
  await expect(host.locator(".viewer-status")).toContainText("hosting");

  for (const [name, viewport, fill] of [
    ["phone", { width: 390, height: 844 }, "width"],
    ["phone-on-its-side", { width: 844, height: 390 }, "height"],
    ["desktop", { width: 1280, height: 720 }, "height"],
  ] as const) {
    const context = await englishContext(browser, { viewport });
    const page = await open(context, name, `${path}/watch`);
    await expectVideo(page);
    // The ping and video times stay in the panel, however small its strip is (T67).
    await expect(page.locator(".stream-delay")).toBeVisible();
    const { picture, panel } = await page.evaluate(() => {
      const video = document.querySelector("video")!;
      const box = video.getBoundingClientRect();
      const scale = Math.min(box.width / video.videoWidth, box.height / video.videoHeight);
      const width = video.videoWidth * scale;
      const height = video.videoHeight * scale;
      const { right, bottom } = document.querySelector(".viewer")!.getBoundingClientRect();
      return {
        picture: { width, height, left: (box.width - width) / 2, top: (box.height - height) / 2 },
        panel: { right, bottom },
      };
    });
    expect(Math.abs(picture.width / picture.height - 3 / 4)).toBeLessThan(0.02);
    expect(picture[fill]).toBeGreaterThan(viewport[fill] - 4);
    // The host's canvas is 540x720; only about twice the game's size is sent (T66).
    await expect
      .poll(() => page.evaluate(() => document.querySelector("video")!.videoWidth))
      .toBeLessThanOrEqual(480);
    expect(panel.right <= picture.left || panel.bottom <= picture.top).toBe(true);
    await expect(page.locator(".leave")).toBeInViewport();
    await context.close();
  }
  await wide.close();
});

/** How long after the host drew each frame a watcher's picture showed it, ms. */
async function measureLag(host: Page, watcher: Page, count: number): Promise<number[]> {
  const seen = await watcher.evaluate(async (frames) => {
    const video = document.querySelector("video")!;
    const canvas = document.querySelector<HTMLCanvasElement>(".stream-picture");
    const probe = document.createElement("canvas");
    probe.width = 8;
    probe.height = 1;
    const context = probe.getContext("2d", { willReadFrequently: true })!;
    const shown: { frame: number; at: number }[] = [];
    for (let i = 0; i < frames; i++) {
      await new Promise<unknown>((resolve) =>
        canvas ? requestAnimationFrame(resolve) : video.requestVideoFrameCallback(resolve),
      );
      const at = performance.timeOrigin + performance.now();
      const source = canvas ?? video;
      const w = canvas?.width ?? video.videoWidth;
      const h = canvas?.height ?? video.videoHeight;
      let frame = 0;
      for (let bit = 0; bit < 8; bit++) {
        const x = (240 + bit * 50 + 20) / 640;
        context.drawImage(source, w * x, h * 0.08, w * 0.015, h * 0.02, bit, 0, 1, 1);
      }
      const pixels = context.getImageData(0, 0, 8, 1).data;
      for (let bit = 0; bit < 8; bit++) if (pixels[bit * 4]! > 128) frame |= 1 << bit;
      if (shown.at(-1)?.frame !== frame) shown.push({ frame, at });
    }
    return shown;
  }, count);
  // Frame numbers repeat after 256 frames, so read the host's times right away.
  const drawn = await host.evaluate(() => (window as unknown as { drawnAt: number[] }).drawnAt);
  return seen
    .slice(-150)
    .map(({ frame, at }) => at - drawn[frame]!)
    .filter((lag) => lag > 0 && lag < 2000)
    .sort((a, b) => a - b);
}

test("a watcher sees the host's picture soon after it is drawn (T65)", async ({ browser }) => {
  const context = await englishContext(browser);
  const path = "/game/pattern/room/lag/stream";
  const host = await open(context, "alice", path);
  await expect(host.locator(".viewer-status")).toContainText("hosting");
  const watcher = await open(context, "carol", `${path}/watch`);
  await expectMoving(watcher);
  for (const mode of ["video", "PyroWave"]) {
    if (mode === "PyroWave") {
      await watcher.locator(".picture").dispatchEvent("click");
      await expect(watcher.locator("canvas.stream-picture")).toBeVisible();
    }
    await measureLag(host, watcher, 300); // let the bitrate and buffers settle
    const lags = await measureLag(host, watcher, 150);
    const at = (q: number): number => Math.round(lags[Math.floor(q * (lags.length - 1))]!);
    console.log(
      `${mode}, host to watcher: median ${at(0.5)} ms, p95 ${at(0.95)} ms, ${lags.length} frames ` +
        `(${await watcher.locator(".stream-delay").textContent()})`,
    );
    expect(lags.length).toBeGreaterThan(50);
    expect(at(0.5)).toBeLessThan(150);
  }
  await context.close();
});
