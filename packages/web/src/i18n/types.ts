import type { en } from "./en";

/**
 * The six non-English locales, in a stable order. 中文 (zh) is first, by
 * request. English is the base/fallback dictionary and is not *detected* from
 * the browser (English browsers fall back to the 中文 default), so it stays out
 * of `LOCALES` and `detectLocale`.
 */
export const LOCALES = ["zh", "ja", "de", "fr", "es", "ar"] as const;
export type SwitchLocale = (typeof LOCALES)[number];

/** Every locale, including the English base. */
export type Locale = SwitchLocale | "en";

/**
 * Every language the home-page switcher offers, in dropdown order: 中文 first
 * (by request), English last.
 */
export const SWITCH_LOCALES: readonly Locale[] = [...LOCALES, "en"];

/** Each language's own name, for the switcher (shown in every locale). */
export const LOCALE_LABELS: Record<Locale, string> = {
  zh: "中文",
  ja: "日本語",
  de: "Deutsch",
  fr: "Français",
  es: "Español",
  ar: "العربية",
  en: "English",
};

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
