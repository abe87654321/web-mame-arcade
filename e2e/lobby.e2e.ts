import { englishContext } from "./support/locale";
import { expect, test, type Browser, type Page } from "@playwright/test";

/**
 * The lobby page (T59): two people sign in, find each other's room without
 * typing an address, play, watch and see their scores. Real API, database,
 * relay and WebRTC; only the MAME core is a stand-in:
 *
 *   WMA_PG_URL=postgres://... pnpm --filter @wma/e2e test:lobby
 */
const TEST_APP = `
import { startApp } from "/src/app/app.ts";
await startApp({
  loadCore: async (entry) => (window.booted ? new Promise(() => {}) : (window.booted = true, {
    load: () => Promise.resolve(),
    step: (frame) => { window.frame = frame; },
    save: () => new Uint8Array(4),
    hash: () => 1,
    readScore: (slot) => {
      if (entry.driver === "raiden") throw new Error("no scoremap");
      return window.score ?? 0;
    },
    reset: () => {},
    // Like the real core: MAME binds JSMAME.exit too early, so calling it throws.
    destroy: () => { throw new TypeError("this.module.JSMAME.exit is not a function"); },
  })),
});
`;
const run = Date.now().toString(36);

async function visit(browser: Browser): Promise<Page> {
  const page = await (await englishContext(browser, { deviceScaleFactor: process.env.SHOTS ? 2 : 1 })).newPage();
  page.on("pageerror", (error) => console.log(String(error)));
  await page.route("**/src/main.ts*", (route) =>
    route.fulfill({ contentType: "text/javascript", body: TEST_APP }),
  );
  await page.goto("/");
  return page;
}

async function register(page: Page, name: string): Promise<void> {
  await page.getByRole("button", { name: "Create an account" }).click();
  await page.getByLabel("Player name").fill(name);
  await page.getByLabel("Password, at least 8 characters").fill("password123");
  await page.getByRole("button", { name: "Create account" }).click();
  await expect(page.locator(".account-name")).toHaveText(name);
}

const shot = async (page: Page, name: string): Promise<void> => {
  if (!process.env.SHOTS) return;
  await page.screenshot({ path: `${process.env.SHOTS}/${name}.png` });
};
const setScore = (page: Page, score: number) =>
  page.evaluate((value) => {
    (window as unknown as { score: number }).score = value;
  }, score);

test("two players and a watcher meet through the lobby alone", async ({ browser }) => {
  const [alice, bob, carol] = [
    await visit(browser),
    await visit(browser),
    await visit(browser),
  ];
  await expect(alice.locator(".game-card")).toHaveCount(12);
  await shot(alice, "signed-out");
  await register(alice, `alice-${run}`);
  await register(bob, `bob-${run}`);
  await register(carol, `carol-${run}`);

  await alice.locator(".game-card", { hasText: "TwinBee" }).click();
  await alice.getByRole("button", { name: "Open a room" }).click();
  await expect(alice.locator(".lobby-slot")).toHaveCount(1);

  // Bob sees the room appear on the home page and joins it from there.
  await expect(bob.locator(".room")).toContainText(`TwinBee: alice-${run}`);
  await bob.getByRole("link", { name: "Join" }).click();
  await bob.locator(".ready-toggle").click();
  await alice.locator(".start-game").click();
  await expect(alice.locator(".status:not(:empty)")).toHaveText("playing online");

  // Carol chooses to watch it on the game's page.
  await carol.locator(".game-card", { hasText: "TwinBee" }).click();
  // As a player she cannot join a running match, only watch it (T61).
  await expect(carol.locator(".room")).toHaveCount(1);
  await expect(carol.getByRole("link", { name: "Join" })).toHaveCount(0);
  await carol.getByRole("button", { name: "Watcher" }).click();
  await expect(carol.locator(".room")).toContainText("Playing now");
  await shot(carol, "watcher");
  await carol.getByRole("link", { name: "Watch" }).click();
  await expect(carol.locator(".viewer-status")).toHaveClass(/playing/);
  await expect(carol.locator(".viewer-slots")).toContainText(`bob-${run}`);

  for (const [page, score] of [
    [alice, 20_000],
    [bob, 34_500],
  ] as const) {
    await setScore(page, score);
    await page.keyboard.press("Digit1", { delay: 100 });
  }
  await alice.waitForTimeout(1500);
  for (const page of [bob, alice]) {
    await page.locator(".lobby-menu").click();
    await page.locator(".leave").click();
  }
  // Leaving goes back to the game's page, with both scores on its board.
  await expect(alice.locator(".board-list li", { hasText: `bob-${run}` })).toContainText("34,500");
  await expect(alice.locator(".board-list .me")).toContainText("20,000");
  await shot(alice, "game-page");

  // This stand-in cannot read a score in Raiden: the play counts, the score says why not.
  await alice.goto("/#/lobby/raiden");
  await alice.getByRole("link", { name: "Play alone" }).click();
  await expect(alice.locator(".status:not(:empty)")).toHaveText("running Raiden");
  await alice.keyboard.press("Digit1", { delay: 100 });
  await alice.getByRole("button", { name: "Leave game" }).click();
  await alice.getByRole("link", { name: "Web MAME Arcade" }).click();
  await expect(alice.locator(".score-list li")).toHaveCount(2);
  await expect(alice.locator(".score-list")).toContainText("20,000");
  await expect(alice.locator(".score-list")).toContainText("Score not readable yet");

  // The home page names who is best in each game (T90), also for someone not signed in.
  const guest = await visit(browser);
  for (const page of [alice, guest]) {
    await expect(page.locator(".best-list li")).toHaveCount(12);
    const twinbee = page.locator(".best-list li", { hasText: "TwinBee" });
    await expect(twinbee).toContainText(`bob-${run}`);
    await expect(twinbee).toContainText("34,500");
    await expect(page.locator(".best-list li", { hasText: "Rygar" })).toContainText("No score yet");
  }

  // The name stays known after a restart of the page, and rooms show up live.
  await bob.reload();
  await expect(bob.locator(".account-name")).toHaveText(`bob-${run}`);
  await bob.getByRole("button", { name: "Open a stream" }).click();
  await expect(alice.locator(".room")).toContainText("Stream play");
  await shot(alice, "home");
  await alice.setViewportSize({ width: 390, height: 844 });
  await shot(alice, "phone");
  const wide = await alice.evaluate(() => {
    const page = document.querySelector(".arcade")!;
    return page.scrollWidth > page.clientWidth;
  });
  expect(wide).toBe(false);
  for (const context of browser.contexts()) await context.close();
});

test("a room link asks to sign in first, then opens the room", async ({ browser }) => {
  const page = await visit(browser);
  await register(page, `dora-${run}`);
  await page.getByRole("button", { name: "Sign out" }).click();
  await page.goto("/#/game/twinbee/room/twinbee-link");
  await expect(page.locator(".notice")).toContainText("Sign in to enter this room");
  await page.getByLabel("Player name").fill(`dora-${run}`);
  await page.getByLabel("Password").fill("wrong-password");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.locator(".error")).toContainText("do not match");
  await expect(page.getByLabel("Player name")).toHaveValue(`dora-${run}`);
  await page.getByLabel("Password").fill("password123");
  await page.getByLabel("Password").press("Enter");
  await expect(page.locator(".lobby-slot")).toHaveCount(1);
  await page.context().close();
});
