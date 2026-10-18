import { defineConfig } from "@playwright/test";

/**
 * T54 perf-only Playwright config. Unlike the main netplay config it does NOT
 * pass the background-throttling disable flags: the point is to observe what
 * Chromium does to a page that is not in front, and record it next to a
 * foreground run.
 *
 * Run: WMA_E2E_DRIVERS=rygar,commando,raiden pnpm --filter @wma/e2e test:perf
 */
export default defineConfig({
  testDir: ".",
  testMatch: ["**/netplay-perf.e2e.ts"],
  timeout: 600_000,
  expect: { timeout: 20_000 },
  fullyParallel: false,
  workers: 1,
  reporter: [["list"]],
  use: {
    baseURL: "http://localhost:5173",
    channel: "chromium",
    trace: "retain-on-failure",
  },
  webServer: [
    {
      command: "WMA_RELAY_SECRET=dev pnpm --filter @wma/relay start",
      cwd: "..",
      port: 8787,
      // Reuse a local dev relay/vite pair; both must use the "dev" secret the
      // harness mints tokens for (the default local setup does).
      reuseExistingServer: true,
      timeout: 60_000,
    },
    {
      command: "pnpm --filter @wma/web dev",
      cwd: "..",
      url: "http://localhost:5173",
      reuseExistingServer: true,
      timeout: 60_000,
    },
  ],
});
