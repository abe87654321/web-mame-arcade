import { expect, test, type Browser, type Page } from "@playwright/test";
import { mintToken } from "./support/token";

/**
 * Dropping out of an online match (T57): the real relay, real WebRTC and the
 * real app in two pages. Only the MAME core is replaced, by a counter whose
 * state depends on every input, so this spec needs no core build and no ROM:
 *
 *   pnpm --filter @wma/e2e test:drop-out
 */
const testApp = (mode: string): string => `
import { startApp } from "/src/app/app.ts";
const entry = {
  driver: "pattern", title: "Pattern", coreVersion: "a".repeat(64),
  mameCommit: "b".repeat(40), romHash: "c".repeat(64), supportsSave: true,
  netplayMode: "${mode}", maxPlayers: 2, romLicensed: true,
  coreBaseUrl: "/none", romZipUrl: "/none",
};
const game = { state: 1, next: 0, states: {}, raf: 0 };
const count = () => { game.raf += 1; requestAnimationFrame(count); };
count();
window.game = game;
await startApp({
  loadGames: async () => [entry],
  loadCore: async () => ({
    load: (bytes, frame) => {
      if (!bytes) return Promise.resolve();
      game.state = new Uint32Array(bytes.slice().buffer)[0];
      game.next = (frame + 1) >>> 0;
    },
    step: (frame, inputs) => {
      if (frame !== game.next) return;
      for (const mask of inputs) game.state = (Math.imul(game.state ^ mask, 16777619) + 1) >>> 0;
      game.next = frame + 1;
      game.states[frame] = game.state;
    },
    save: () => new Uint8Array(new Uint32Array([game.state]).buffer),
    hash: () => game.state,
    readScore: () => 0, reset: () => {}, destroy: () => {},
  }),
});
`;

interface Game {
  /** Animation frames the browser gave the page. */
  raf: number;
  next: number;
  states: Record<number, number>;
}
const game = (page: Page): Promise<Game> =>
  page.evaluate(() => (window as unknown as { game: Game }).game);

async function open(browser: Browser, name: string, room: string, mode: string) {
  // A window of its own: a tab behind another one gets almost no animation frames.
  const page = await (await browser.newContext()).newPage();
  page.on("pageerror", (error) => console.log(`[${name}] ${String(error)}`));
  await page.route("**/src/main.ts*", (route) =>
    route.fulfill({ contentType: "text/javascript", body: testApp(mode) }),
  );
  await page.goto(`/?token=${mintToken("dev", name)}#/game/pattern/room/${room}`);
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
