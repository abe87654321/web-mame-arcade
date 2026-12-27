import { defineConfig } from "@playwright/test";

/**
 * Netplay e2e harness config (T26). Two web servers come up with the suite: the
 * relay (started with the dev secret the harness mints tokens for) and the Vite
 * dev server. `cwd: ".."` runs the filtered pnpm commands from the repo root.
 *
 * These specs are NOT part of `pnpm test`/CI: they need the built WASM core and
 * the ROM, both gitignored. Run locally with `pnpm --filter @wma/e2e test:e2e`.
 */
export default defineConfig({
  testDir: ".",
  testMatch: "**/*.e2e.ts",
  // These need no core and have their own scripts: `test:stream` (T56) and
  // `test:drop-out` (T57), `test:lobby` (T59).
  testIgnore: ["**/stream.e2e.ts", "**/drop-out.e2e.ts", "**/lobby.e2e.ts"],
  timeout: 600_000,
  expect: { timeout: 20_000 },
  fullyParallel: false,
  workers: 1,
  reporter: [["list"], ["html", { open: "never" }]],
  // `channel: "chromium"` runs the full bundled Chromium (new headless) rather
  // than the separate `chromium-headless-shell` download.
  //
  // The netplay peer is a background tab, so disable background/renderer
  // throttling: otherwise its requestAnimationFrame loop (which drives the
  // lockstep) drops to ~1 fps and the match crawls, especially under netem.
  use: {
    baseURL: "http://localhost:5173",
    channel: "chromium",
    trace: "retain-on-failure",
    launchOptions: {
      args: [
        "--disable-background-timer-throttling",
        "--disable-backgrounding-occluded-windows",
        "--disable-renderer-backgrounding",
      ],
    },
  },
  webServer: [
    {
      // Never reuse a running relay: the harness mints tokens for the "dev"
      // secret, and a stale relay on 8787 would silently reject them.
      command: "WMA_RELAY_SECRET=dev pnpm --filter @wma/relay start",
      cwd: "..",
      port: 8787,
      reuseExistingServer: false,
      timeout: 60_000,
    },
    {
      // Also strict: reusing a dying/foreign dev server (e.g. just after a prior
      // run) makes the page fail to boot and surfaces as a confusing timeout.
      command: "pnpm --filter @wma/web dev",
      cwd: "..",
      url: "http://localhost:5173",
      reuseExistingServer: false,
      timeout: 60_000,
    },
  ],
});
