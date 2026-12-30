import type { en } from "./en";

/**
 * The six switchable locales, in the order the home-page switcher shows them.
 * 中文 (zh) is first, by request. English is the base/fallback and is not a
 * switchable option (the code is already English).
 */
export const LOCALES = ["zh", "ja", "de", "fr", "es", "ar"] as const;
export type SwitchLocale = (typeof LOCALES)[number];

/** Each language's own name, for the switcher's buttons (shown in every locale). */
export const LOCALE_LABELS: Record<SwitchLocale, string> = {
  zh: "中文",
  ja: "日本語",
  de: "Deutsch",
  fr: "Français",
  es: "Español",
  ar: "العربية",
};
/** Every locale, including the English base. */
export type Locale = SwitchLocale | "en";

/** Interpolation values for `{name}` placeholders. */
export type TranslateVars = Record<string, string | number>;

/** The base (English) dictionary is the single source of the key set. */
export type LocaleKey = keyof typeof en;

/** Bound to one locale; a missing key or var falls back to English, then the key. */
export type Translate = (key: LocaleKey, vars?: TranslateVars) => string;

/** A full translation must contain every key, or it is a compile error. */
export type Dictionary = Record<LocaleKey, string>;

/**
 * Localized game name/genre per driver. Kept separate from `Dictionary` on
 * purpose: a missing entry (or a locale with none) just falls back to the
 * catalogue's English value, so there is no key parity to enforce here.
 */
export interface GameNames {
  [driver: string]: { title?: string; genre?: string };
}
