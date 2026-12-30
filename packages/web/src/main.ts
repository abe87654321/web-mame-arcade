import { startApp } from "./app/app";
import { installCheatSearch } from "./cheatsearch";
import { installScoreWatch } from "./scorewatch";
import { translate } from "./i18n";

/** Root UI entry (T13). The page's title comes from the dictionary; `startApp`
 *  re-paints it in the chosen language once the locale is known. */
export function appTitle(): string {
  return translate("en")("app.title");
}

/** Browser bootstrap. Guarded so importing this module in tests does not start. */
export function boot(): void {
  // Dev-only scoremap discovery hooks; inert without their query param.
  if (import.meta.env.DEV && typeof window !== "undefined") {
    installScoreWatch(window);
    installCheatSearch(window);
  }
  void startApp().catch((error: unknown) => {
    console.error("failed to start app", error);
  });
}

if (typeof document !== "undefined") {
  boot();
}
