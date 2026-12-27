import { defineConfig } from "@playwright/test";
import base from "./playwright.config";

/** Dropping out of a match (T57): needs no core or ROM. */
export default defineConfig({
  ...base,
  testMatch: "**/drop-out.e2e.ts",
  testIgnore: [],
  timeout: 60_000,
});
