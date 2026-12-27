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
window.coreLoads = 0;
await startApp({
  loadGames: async () => [entry],
  loadCore: async (_entry, { canvas }) => {
    window.coreLoads += 1;
    canvas.width = 640; canvas.height = 480;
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
      },
    };
  },
});
`;

async function open(context: BrowserContext, name: string): Promise<Page> {
  const page = await context.newPage();
  page.on("pageerror", (error) => console.log(`[${name}] ${String(error)}`));
  page.on("console", (message) => {
    if (message.text().includes("[stream]")) console.log(`[${name}] ${message.text()}`);
  });
  await page.route("**/src/main.ts*", (route) =>
    route.fulfill({ contentType: "text/javascript", body: TEST_APP }),
  );
  await page.goto(
    `/?token=${mintToken("dev", name)}#/game/pattern/room/stream-e2e/stream`,
  );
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
  const context = await browser.newContext();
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
