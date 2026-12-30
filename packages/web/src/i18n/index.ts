import { en } from "./en";
import {
  LOCALE_LABELS,
  LOCALES,
  SWITCH_LOCALES,
  type Dictionary,
  type GameNames,
  type Locale,
  type LocaleKey,
} from "./types";
import { zh as zhDict, zhGames } from "./zh";
import { ja as jaDict, jaGames } from "./ja";
import { de as deDict, deGames } from "./de";
import { fr as frDict, frGames } from "./fr";
import { es as esDict, esGames } from "./es";
import { ar as arDict, arGames } from "./ar";

const DICTS: Record<Locale, Dictionary> = {
  en,
  zh: zhDict,
  ja: jaDict,
  de: deDict,
  fr: frDict,
  es: esDict,
  ar: arDict,
};
const GAMES: Record<Locale, GameNames> = {
  en: {},
  zh: zhGames,
  ja: jaGames,
  de: deGames,
  fr: frGames,
  es: esGames,
  ar: arGames,
};

/** Replace each `{name}` with `vars[name]`; a missing var becomes an empty string. */
export function interpolate(template: string, vars?: Record<string, string | number>): string {
  return template.replace(/\{(\w+)\}/g, (_, name: string) => {
    const value = vars?.[name];
    return value === undefined ? "" : String(value);
  });
}

/**
 * A translator bound to `locale`. A key missing from the locale falls back to
 * English; a key missing from both returns the key itself.
 */
export function translate(locale: Locale) {
  const dict = DICTS[locale];
  return (key: LocaleKey, vars?: Record<string, string | number>): string => {
    const template = dict[key] ?? en[key] ?? key;
    return interpolate(template, vars);
  };
}

/** Only Arabic is right-to-left. */
export function isRtl(locale: Locale): boolean {
  return locale === "ar";
}

/** The Intl locale a locale formats dates and numbers in. */
export function intlLocale(locale: Locale): string {
  switch (locale) {
    case "zh":
      return "zh-CN";
    case "ja":
      return "ja-JP";
    case "de":
      return "de-DE";
    case "fr":
      return "fr-FR";
    case "es":
      return "es-ES";
    case "ar":
      return "ar-EG";
    default:
      return "en-GB";
  }
}

/** Localized title of a game, falling back to the catalogue's English value. */
export function gameName(driver: string, locale: Locale, fallback: string): string {
  return GAMES[locale][driver]?.title ?? fallback;
}

/** Localized genre of a game, falling back to the catalogue's English value. */
export function gameGenre(driver: string, locale: Locale, fallback: string): string {
  return GAMES[locale][driver]?.genre ?? fallback;
}

/**
 * Set `<html lang=.. dir=rtl|ltr>`. Real DOM only (the browser path); tests do
 * not call this. The game canvas is pinned LTR by the views, so the picture is
 * never mirrored by the document direction.
 */
export function applyLocaleToDoc(doc: Document, locale: Locale): void {
  doc.documentElement.lang = locale;
  doc.documentElement.dir = isRtl(locale) ? "rtl" : "ltr";
}

export { LOCALE_LABELS, LOCALES, SWITCH_LOCALES };
export type {
  Dictionary,
  GameNames,
  Locale,
  LocaleKey,
  SwitchLocale,
  Translate,
  TranslateVars,
} from "./types";
