/**
 * Stream play with a phone (T83), with the real cores and ROMs of the games with
 * touch controls. The game runs on one page only: once on a computer that a phone
 * joins, once on a phone that a computer joins, once with phones on both sides.
 *
 * Needs the built cores and the ROMs (both gitignored); a game without them is
 * skipped, as in CI. Run: pnpm --filter @wma/e2e test:e2e touch-stream.e2e.ts
 * Tank Force, Commando, Rygar and Guerrilla War have a stick, and their own tests in
 * touch-tank.e2e.ts, touch-commando.e2e.ts, touch-rygar.e2e.ts and touch-gwar.e2e.ts.
 */
import { englishContext } from "./support/locale";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, type Page } from "@playwright/test";
import { mintToken } from "./support/token";
import { touchGame, touchState } from "./support/touch";

const here = dirname(fileURLToPath(import.meta.url));
const games = JSON.parse(
  readFileSync(resolve(here, "../packages/web/public/games.json"), "utf8"),
) as { driver: string; coreVersion: string; controls?: string }[];
/** Where to fly and how far to drag from there. In the games marked `turns`, only one plays. */
const PLANS: Record<string, { at: [number, number]; by: [number, number]; turns?: true; pair?: true }> = {
  raiden: { at: [75, 195], by: [25, -15] },
  raiden2: { at: [70, 230], by: [30, 25] },
  twincobr: { at: [80, 220], by: [30, 25] },
  // Player 2 can only start a game for two.
  jackal: { at: [60, 150], by: [40, 20], pair: true },
  geminij: { at: [70, 190], by: [40, 20] },
  tigerh: { at: [90, 200], by: [30, -20], turns: true },
  gridlee: { at: [90, 170], by: [50, 20], turns: true },
  twinbee: { at: [80, 200], by: [40, 25], pair: true },
};
const PHONE = { viewport: { width: 390, height: 664 }, hasTouch: true, isMobile: true };
const COMPUTER = { viewport: { width: 700, height: 600 } };

const near = (value: number, wanted: number): void =>
  expect(Math.abs(value - wanted)).toBeLessThanOrEqual(4);

/** Coin and Start in the phone's Config menu; true once that game runs. */
async function begin(phone: Page, coins: number): Promise<void> {
  await expect(phone.locator(".touch-hint")).toBeVisible({ timeout: 120_000 });
  await phone.getByRole("button", { name: "Config" }).tap();
  await expect(phone.getByLabel("Enemy speed")).toHaveCount(0);
  for (let i = 0; i < coins; i += 1) await phone.getByRole("button", { name: "Coin" }).tap();
  await expect(phone.getByText(`Credits: ${coins}`)).toBeVisible();
  await phone.getByRole("button", { name: "Start" }).tap();
  await phone.locator(".touch-game.playing").waitFor({ state: "attached", timeout: 90_000 });
}

/** The phone in `slot` taps, drags and rests; the game runs on `host`. */
async function fly(phone: Page, host: Page, driver: string, slot: number): Promise<void> {
  const plan = PLANS[driver]!;
  const { send, flyTo, px } = await touchGame(phone, driver, host);
  const ship = async () => {
    const { ship } = await touchState(host, driver, slot);
    expect(ship).not.toBeNull();
    return ship!;
  };
  await expect(async () => {
    await flyTo(plan.at, slot);
    await phone.waitForTimeout(1800);
    const at = await ship();
    near(at.x, plan.at[0]);
    near(at.y, plan.at[1]);
  }).toPass({ timeout: 120_000, intervals: [50] });

  // Any of this starts over when an enemy hits the ship in the middle of it.
  const [dx, dy] = px(...plan.by);
  await expect(async () => {
    const from = await ship();
    await send("touchStart", [[100, 600]]);
    try {
      await phone.waitForTimeout(80);
      await send("touchMove", [[100 + dx, 600 + dy]]);
      await phone.waitForTimeout(1500);
      const at = await ship();
      near(at.x, from.x + plan.by[0]);
      near(at.y, from.y + plan.by[1]);
      // It rests under the finger, and a second one does not move it.
      await send("touchStart", [[100 + dx, 600 + dy], [300, 400]]);
      await phone.waitForTimeout(400);
      const still = await ship();
      near(still.x, at.x);
      near(still.y, at.y);
    } finally {
      await send("touchEnd", []);
    }
  }).toPass({ timeout: 90_000, intervals: [2000] });
}

for (const { driver, coreVersion } of games.filter((game) => PLANS[game.driver]))
for (const [name, sides] of [
  ["a phone joins a computer", [COMPUTER, PHONE]],
  ["a computer joins a phone", [PHONE, COMPUTER]],
  ["a phone joins a phone", [PHONE, PHONE]],
] as const) {
  // One game is enough for what the others cannot differ in.
  if (sides[0] === PHONE && sides[1] === PHONE && driver !== "raiden") continue;
  test(`${driver} stream: ${name}`, async ({ browser }) => {
    test.setTimeout(420_000);
    test.skip(
      !existsSync(resolve(here, `../packages/web/public/static/cores/${driver}/${coreVersion}`)) ||
        !existsSync(resolve(here, `../roms/${driver}.zip`)),
      `missing core/ROM for ${driver}`,
    );
    const room = `touch-${Date.now().toString(36)}`;
    const contexts = [await englishContext(browser, sides[0]), await englishContext(browser, sides[1])];
    const [host, guest] = [await contexts[0]!.newPage(), await contexts[1]!.newPage()];
    for (const [i, page] of [host, guest].entries()) {
      page.on("pageerror", (error) => console.log(`[${i ? "guest" : "host"}] ${String(error)}`));
      await page.goto(`/?token=${mintToken("dev", `stream-p${i + 1}`)}#/game/${driver}/room/${room}/stream`);
      if (page === host) {
        await expect(page.locator(".viewer-status")).toContainText("hosting", { timeout: 120_000 });
        await expect
          .poll(() => touchState(host, driver, 0).then(() => true, () => false), { timeout: 60_000 })
          .toBe(true);
      }
    }
    await expect
      .poll(() => guest.evaluate(() => document.querySelector("video")?.videoWidth ?? 0), { timeout: 60_000 })
      .toBeGreaterThan(0);

    const turns = PLANS[driver]!.turns === true;
    if (sides[1] === PHONE) {
      // Where player 2's Start is for a game of two, its phone pays for both.
      await begin(guest, turns || PLANS[driver]!.pair ? 2 : 1);
      if (process.env.SHOTS) await guest.screenshot({ path: `${process.env.SHOTS}/${driver}-guest.png` });
      // It is the phone's turn only after player 1's, whom nobody flies.
      if (turns) {
        await expect
          .poll(() => touchState(host, driver, 1).then(({ ship }) => ship !== null), { timeout: 240_000 })
          .toBe(true);
      }
      await fly(guest, host, driver, 1);
      if (driver === "raiden") {
        // The same over the other kind of picture, chosen in the Config menu.
        await guest.getByRole("button", { name: "Config" }).tap();
        await guest.locator(".picture").tap();
        await guest.getByRole("button", { name: "Close" }).tap();
        await expect(guest.locator("canvas.stream-picture")).toBeVisible();
        await fly(guest, host, driver, 1);
      }
      // The host still plays, and leaving does not hold its game up.
    } else {
      await expect(guest.locator(".touch-game")).toHaveCount(0);
    }
    if (sides[0] === PHONE && sides[1] !== PHONE) {
      await begin(host, 1);
      if (process.env.SHOTS) await host.screenshot({ path: `${process.env.SHOTS}/${driver}-host.png` });
      await fly(host, host, driver, 0);
    }
    if (sides[0] === PHONE && sides[1] === PHONE) {
      const { state } = await touchGame(host, driver);
      if (!(await state(0)).playing) await begin(host, 1);
      await fly(host, host, driver, 0);
    }
    for (const context of contexts) await context.close();
  });
}

test("raiden2 stream: a phone stops copying its picture when the computer leaves (T91)", async ({ browser }) => {
  test.setTimeout(180_000);
  const { coreVersion } = games.find((game) => game.driver === "raiden2")!;
  test.skip(
    !existsSync(resolve(here, `../packages/web/public/static/cores/raiden2/${coreVersion}`)) ||
      !existsSync(resolve(here, "../roms/raiden2.zip")),
    "missing core/ROM for raiden2",
  );
  const room = `leave-${Date.now().toString(36)}`;
  const phone = await englishContext(browser, { ...PHONE, deviceScaleFactor: 3 });
  await phone.addInitScript(() => {
    const page = window as unknown as { tracks: MediaStreamTrack[] };
    page.tracks = [];
    const capture = HTMLCanvasElement.prototype.captureStream;
    HTMLCanvasElement.prototype.captureStream = function (...args) {
      const stream = capture.apply(this, args);
      page.tracks.push(...stream.getVideoTracks());
      return stream;
    };
  });
  const host = await phone.newPage();
  const tracks = () =>
    host.evaluate(() =>
      (window as unknown as { tracks: MediaStreamTrack[] }).tracks.map((track) => track.readyState),
    );
  const link = (player: number): string =>
    `/?token=${mintToken("dev", `leave-p${player}`)}#/game/raiden2/room/${room}/stream`;
  await host.goto(link(1));
  await expect(host.locator(".touch-hint")).toBeVisible({ timeout: 120_000 });
  // The canvas is no larger than the video needs, however sharp the phone's screen is.
  await expect
    .poll(() => host.locator("#canvas").evaluate((el) => (el as HTMLCanvasElement).width))
    .toBeLessThanOrEqual(480);
  for (const states of [["ended"], ["ended", "ended"]]) {
    const computer = await englishContext(browser, COMPUTER);
    const guest = await computer.newPage();
    await guest.goto(link(2));
    await expect
      .poll(() => guest.evaluate(() => document.querySelector("video")?.videoWidth ?? 0), { timeout: 60_000 })
      .toBeGreaterThan(0);
    expect((await tracks()).at(-1)).toBe("live");
    await computer.close();
    await expect.poll(tracks, { timeout: 30_000 }).toEqual(states);
  }
  await phone.close();
});
