import type { StorageLike } from "../input/remap";
import { LOCALES, type Locale } from "./types";

/** The localStorage key for the chosen locale. */
export const LOCALE_KEY = "wma.locale";

const KNOWN: readonly string[] = [...LOCALES, "en"];
const isLocale = (value: unknown): value is Locale =>
  typeof value === "string" && KNOWN.includes(value);

/**
 * Map a BCP-47 language tag (e.g. "zh-CN", "es-MX") to one of the six locales,
 * or the default (中文) when the tag matches none.
 */
export function detectLocale(language: string): Locale {
  const base = (language.split("-")[0] ?? "").toLowerCase();
  for (const locale of LOCALES) if (base === locale) return locale;
  return "zh";
}

export interface LocaleManager {
  /** The active locale (the persisted choice, or detected at creation). */
  get(): Locale;
  /** Persist the choice and notify subscribers. A no-op when already active. */
  set(locale: Locale): void;
  /** Subscribe to changes; returns an unsubscribe. */
  onChange(cb: () => void): () => void;
}

/**
 * The locale for one page. `storage` is injected so tests use a fake; `language`
 * returns the browser's preferred language (e.g. `navigator.language`).
 */
export function createLocaleManager(
  storage: StorageLike | undefined,
  language: () => string,
): LocaleManager {
  const stored = storage?.getItem(LOCALE_KEY) ?? null;
  let current: Locale = stored !== null && isLocale(stored) ? stored : detectLocale(language());
  const listeners = new Set<() => void>();
  return {
    get: () => current,
    set: (locale) => {
      if (locale === current) return;
      current = locale;
      storage?.setItem(LOCALE_KEY, locale);
      for (const cb of listeners) cb();
    },
    onChange: (cb) => {
      listeners.add(cb);
      return () => {
        listeners.delete(cb);
      };
    },
  };
}
