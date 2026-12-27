import { defineConfig } from "@playwright/test";
import base from "./playwright.config";

/** Stream play (T56): needs no core or ROM; sound must start without a click. */
export default defineConfig({
  ...base,
  testMatch: "**/stream.e2e.ts",
  testIgnore: [],
  timeout: 180_000,
  use: {
    ...base.use,
    launchOptions: {
      args: [
        ...(base.use?.launchOptions?.args ?? []),
        "--autoplay-policy=no-user-gesture-required",
      ],
    },
  },
});
