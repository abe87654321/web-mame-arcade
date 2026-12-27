import { defineConfig } from "@playwright/test";
import base from "./playwright.config";

/**
 * The lobby page (T59) with the real API and relay: needs a PostgreSQL database
 * in WMA_PG_URL (an empty one is fine), but no core or ROM.
 */
export default defineConfig({
  ...base,
  testMatch: "**/lobby.e2e.ts",
  testIgnore: [],
  timeout: 60_000,
  webServer: [
    ...(Array.isArray(base.webServer) ? base.webServer : []),
    {
      command:
        "pnpm --filter @wma/api migrate && pnpm --filter @wma/api seed && WMA_RELAY_SECRET=dev pnpm --filter @wma/api start",
      cwd: "..",
      url: "http://localhost:8080/healthz",
      reuseExistingServer: false,
      timeout: 60_000,
    },
  ],
});
