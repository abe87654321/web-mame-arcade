import { describe, expect, it } from "vitest";
import type { StorageLike } from "../input/remap";
import {
  gameGenre,
  gameName,
  interpolate,
  isRtl,
  LOCALES,
  SWITCH_LOCALES,
  translate,
} from "./index";
import { en } from "./en";
import type { LocaleKey } from "./types";
import { createLocaleManager, detectLocale, LOCALE_KEY } from "./store";
import { zh } from "./zh";
import { ja } from "./ja";
import { de } from "./de";
import { fr } from "./fr";
import { es } from "./es";
import { ar } from "./ar";

/** A minimal in-memory StorageLike. */
function memStorage(initial: Record<string, string> = {}): {
  storage: StorageLike;
  map: Map<string, string>;
} {
  const map = new Map<string, string>(Object.entries(initial));
  const storage: StorageLike = {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => void map.set(key, value),
  };
  return { storage, map };
}

describe("i18n core (T1)", () => {
  it("interpolates {vars} and leaves a missing var as an empty string", () => {
    expect(interpolate("loading {title}...", { title: "Raiden" })).toBe("loading Raiden...");
    expect(interpolate("a {x} b {y}", { x: "1" })).toBe("a 1 b ");
    expect(interpolate("no vars")).toBe("no vars");
    expect(interpolate("{n} / {m}", { n: 3, m: 9 })).toBe("3 / 9");
  });

  it("translates the bound locale", () => {
    expect(translate("en")("status.loadingGame", { title: "Raiden" })).toBe("loading Raiden...");
    expect(translate("zh")("status.loadingGame", { title: "Raiden" })).toBe("正在加载 Raiden...");
  });

  it("returns the key itself when neither the locale nor English has it", () => {
    expect(translate("zh")("no.such.key" as LocaleKey)).toBe("no.such.key");
  });

  it("has key parity: every locale dict has exactly en's keys", () => {
    const enKeys = Object.keys(en).sort();
    for (const dict of [zh, ja, de, fr, es, ar]) {
      expect(Object.keys(dict).sort()).toEqual(enKeys);
    }
  });

  it("reports only Arabic as right-to-left", () => {
    expect(isRtl("ar")).toBe(true);
    for (const locale of ["en", "zh", "ja", "de", "fr", "es"] as const) {
      expect(isRtl(locale)).toBe(false);
    }
  });

  it("resolves a localized game name and falls back to English", () => {
    expect(gameName("twinbee", "zh", "TwinBee")).toBe("兵蜂");
    expect(gameName("twinbee", "ja", "TwinBee")).toBe("兵蜂");
    expect(gameName("gridlee", "zh", "Gridlee")).toBe("格利雷");
    expect(gameName("gridlee", "ja", "Gridlee")).toBe("グリッドリー");
    expect(gameName("gridlee", "ar", "Gridlee")).toBe("غريدلي");
    // Gridlee has no German name: it stays the English title there.
    expect(gameName("gridlee", "de", "Gridlee")).toBe("Gridlee");
    expect(gameName("unknown", "zh", "Mystery")).toBe("Mystery");
  });

  it("resolves a localized genre and falls back to English", () => {
    expect(gameGenre("twinbee", "zh", "Shooter")).toBe("纵版射击");
    expect(gameGenre("gridlee", "zh", "Arcade")).toBe("竞技场射击");
    expect(gameGenre("gridlee", "de", "Arena shooter")).toBe("Arena shooter");
  });

  it("detects a locale from a BCP-47 language tag, defaulting to zh", () => {
    expect(detectLocale("zh-CN")).toBe("zh");
    expect(detectLocale("ja")).toBe("ja");
    expect(detectLocale("de-DE")).toBe("de");
    expect(detectLocale("fr")).toBe("fr");
    expect(detectLocale("es-MX")).toBe("es");
    expect(detectLocale("ar-SA")).toBe("ar");
    expect(detectLocale("ko")).toBe("zh");
    expect(detectLocale("")).toBe("zh");
  });

  it("detects the locale on load, persists on set, and notifies on change", () => {
    const { storage } = memStorage();
    let calls = 0;
    const manager = createLocaleManager(storage, () => "de-DE");
    expect(manager.get()).toBe("de");
    const off = manager.onChange(() => (calls += 1));
    manager.set("fr");
    expect(manager.get()).toBe("fr");
    expect(calls).toBe(1);
    expect(storage.getItem(LOCALE_KEY)).toBe("fr");
    off();
    manager.set("es");
    expect(calls).toBe(1);
  });

  it("loads a persisted locale when it is a known locale", () => {
    const { storage } = memStorage({ [LOCALE_KEY]: "ja" });
    const manager = createLocaleManager(storage, () => "de-DE");
    expect(manager.get()).toBe("ja");
  });

  it("falls back to detection when the stored value is not a known locale", () => {
    const { storage } = memStorage({ [LOCALE_KEY]: "xx" });
    const manager = createLocaleManager(storage, () => "ar-SA");
    expect(manager.get()).toBe("ar");
  });

  it("lists the six switchable locales with Chinese first", () => {
    expect(LOCALES).toEqual(["zh", "ja", "de", "fr", "es", "ar"]);
  });

  it("offers every language in the switcher, with English last", () => {
    expect(SWITCH_LOCALES).toEqual(["zh", "ja", "de", "fr", "es", "ar", "en"]);
  });
});
