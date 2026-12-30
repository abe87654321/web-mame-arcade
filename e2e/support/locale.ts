import type { Browser, BrowserContext, BrowserContextOptions } from "@playwright/test";

/**
 * The arcade's home language is 中文: a page with no stored choice renders in
 * Chinese. The e2e specs assert the English wording, so their contexts pin the
 * persisted locale ("wma.locale", see packages/web/src/i18n/store.ts) to "en"
 * before the page's own scripts run.
 */
export function englishContext(
  browser: Browser,
  options: BrowserContextOptions = {},
): Promise<BrowserContext> {
  return browser.newContext(options).then((context) =>
    context
      .addInitScript(() => {
        localStorage.setItem("wma.locale", "en");
      })
      .then(() => context),
  );
}
