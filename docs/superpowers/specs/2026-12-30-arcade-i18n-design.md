# Arcade i18n — design

Localize the web arcade's UI into six languages, with a language switcher on the
home page (中文 listed first), and translate the games by the names Chinese players
actually used in the arcade-hall era.

Status: **approved** 2026-12-30. Deps: none (web-only). Branch: `feat/i18n`.

## Goal
A player on the home page can pick 中文 / 日本語 / Deutsch / Français / Español /
العربية, and the whole app (home page, in-game overlays, finger-control menus, and
status/error text) shows in that language. Game names use the era-appropriate
Chinese names. Arabic is a full right-to-left layout; the game canvas stays
left-to-right.

## Decisions (agreed)
- **Languages, in switcher order:** 中文 (zh), 日本語 (ja), Deutsch (de), Français (fr),
  Español (es), العربية (ar). English stays the base/fallback (the code is already English).
- **Scope: whole app.** Every user-facing string is localized, not just the home page:
  home/game list, per-game lobby page, in-game netplay lobby, live scoreboard, viewer/
  stream/replay overlays, finger-control (Config) menus, status line, and error text.
- **Arabic: full RTL.** `dir="rtl"` on the document when `ar` is active; the MAME canvas
  and any `dir="ltr"`-pinned area stay left-to-right.
- **Default + persistence:** default = browser language if it matches one of the six,
  else 中文; the choice is stored in `localStorage` and restored on every page load, so it
  applies site-wide (the switcher lives on the pre-game pages, but the choice is global).
- **Game names:** localized data lives in the dictionaries, **not** in `games.json`.
  `games.json` is unchanged — it remains the source of truth for *which* games exist and
  their English name/genre; a missing translation falls back to English. This means no
  catalogue schema or `catalogue.test.ts` changes.

## Game names (canonical data)

Chinese (era arcade-hall names). The three the user fixed are marked ✅.

| driver | EN | 中文 | note |
|---|---|---|---|
| twinbee | TwinBee | 兵蜂 | ✅ user-fixed (= JP 兵蜂) |
| commando | Commando | 战场之狼 | ✅ user-fixed (= 戦場の狼) |
| jackal | Jackal | 赤色要塞 | ✅ user-fixed |
| raiden | Raiden | 雷电 | Seibu 1990 |
| raiden2 | Raiden II | 雷电 2 | |
| geminij | Gemini Wing | 昆虫世界 | |
| tankfrce | Tank Force | 坦克大战 2 | Namco 1991; a.k.a. 坦克力量 |
| tigerh | Tiger-Heli | 老虎直升机 | Toaplan 1985; a.k.a. 虎式直升机 |
| gwar | Guerrilla War | 古巴战士 | SNK 1987 = ゲバラ; a.k.a. 古巴英雄 |
| rygar | Rygar | 阿尔戈斯战士 | confirmed (JP アルゴスの戦士) |
| twincobr | Twin Cobra | 究极虎 | confirmed (JP 究極タイガー; a.k.a. 双眼镜蛇) |
| gridlee | Gridlee | 格利雷 | user change (2026-12-30): zh 格利雷 · ja グリッドリー · ar غريدلي; de/fr/es keep EN |

Other languages (rule + the specific Japanese originals; de/fr/es/ar keep the English
title, which is standard for arcade games in those locales):
- **ja (Japanese original titles):** twinbee 兵蜂, commando 戦場の狼, rygar アルゴスの戦士,
  tankfrce タンクフォース, geminij ジェミニウィング, tigerh タイガーヘリ, raiden 雷電,
  raiden2 雷電 II, twincobr 究極タイガー, gwar ゲバラ, gridlee グリッドリー. Keep English: jackal.
- **de / fr / es:** English title (no translation). **ar:** English title, except gridlee (غريدلي).

The user can correct any of the three ⚠️ rows (and any other) at approval; the values are
plain strings in one file, so edits are trivial.

## Architecture

New module `packages/web/src/i18n/`, self-contained, no third-party dependency:

```
i18n/
  types.ts     Locale = "en"|"zh"|"ja"|"de"|"fr"|"es"|"ar"; LocaleKey (from en keys);
               Dictionary = Record<LocaleKey, string>; LOCALES ordered [zh,ja,de,fr,es,ar]
  en.ts        base dictionary (the key set). English strings extracted from the app.
  zh.ts ja.ts de.ts fr.ts es.ts ar.ts   each `satisfies Dictionary` (missing key = type error)
  index.ts     runtime:
               - translate(locale): (key, vars?) => string  (closes over the locale dict;
                 missing key or var -> English fallback; {name} interpolation)
               - getLocale/setLocale: current locale + onLocaleChange subscribers
               - detectLocale(): navigator.language -> one of the six, else "zh"
               - loadLocale/saveLocale: localStorage "wma.locale" (validated, else detect)
               - isRtl(locale): true only for "ar"
               - applyLocaleToDoc(doc): doc.documentElement.lang = locale, .dir = rtl/ltr
               - gameName(entry, locale) / gameGenre(entry, locale): dictionary lookup
                 `game.<driver>.title` / `game.<driver>.genre`, fallback to entry.title/genre
  i18n.test.ts
```

Why a `translate(locale)` closure (not a global `t`): the app is built to inject everything
and be tested without a browser (`AppEnv`, fake `doc`, fakes in tests). View builders are
pure `ViewNode` functions, so each one takes the strings it needs. Threading a bound `t`
into the builders keeps them pure and testable, matching the existing style.

**String flow**
- `AppEnv` gains `locale: { get(): Locale; set(l: Locale): void; onChange(cb): () => void }`.
  `startApp` initializes it from `loadLocale()`, calls `applyLocaleToDoc`, and `main.ts`'s
  `appTitle()` returns `translate(locale)("appTitle")`.
- Each view builder that shows UI text (`arcade-view`, `lobby-view`, `scoreboard-view`,
  `viewer-view`, `stream-view`, `replay-view`, `netplay-overlay`, `touch-view`) takes a
  `t: Translate` in its options and calls `t(...)` instead of hardcoding English.
- Game name/genre: controllers compute `gameName(entry, locale)` / `gameGenre(entry, locale)`
  and pass the resulting string to the builder (the builder still receives a plain `title`).
- `app.ts` status strings become `t("status.loading", { title: gameName(entry, locale) })`
  etc.; `matchStatusText` and `notFound` take the locale (or a bound `t`).

**Locale change behavior (kept safe)**
- The switcher is rendered on the **pre-game lobby views only** (home game-list and the
  per-game lobby page) — these have no running core, so a locale change simply re-renders
  the current lobby view (rebuild the `ArcadePage` with the fresh `t` + re-run
  `applyLocaleToDoc`). No mid-game live switching (out of scope; the switcher is home-only
  by the request, and re-running a play route would destroy the booted core).
- The choice persists, so the next route (including a game) starts already in that language.

**Switcher UI** — a compact `<select>` (options in their own script, 中文 first) placed in
the header of the home/lobby views. Selecting a value calls `locale.set(value)` → persist +
re-render + `applyLocaleToDoc`. Styled to fit the retro theme; RTL-safe.

## Files to change
- Add: `packages/web/src/i18n/{types,en,zh,ja,de,fr,es,ar,index}.ts`, `i18n.test.ts`.
- `main.ts`: localize `appTitle()`.
- `app.ts`: `AppEnv.locale`, thread `t` into `render`/`showLobby`/status strings,
  `matchStatusText`, `notFound`, the "Controls" / "Leave game" / "Sign in to enter this
  room." strings, and `applyLocaleToDoc` on set.
- `arcade-page.ts` + `arcade-view.ts`: home/lobby views take `t` + the switcher; game
  list/rooms/scoreboard/sign-in labels localized.
- `lobby-view.ts`, `scoreboard-view.ts`, `viewer-view.ts`, `stream-view.ts`,
  `replay-view.ts`, `netplay-overlay.ts`, `touch-view.ts` (+ `touch-game.ts` Config labels):
  take `t`, localize their strings.
- `arcade.css`: RTL adjustments (logical properties where a physical `left`/`right` or
  `margin-right` is load-bearing; the layout is flex/grid so this is small), switcher style.
- Update the affected view unit tests to pass a bound `t` (bind to `en` by default; a few
  assertions in `zh`/`ar`).

## Tests
- `i18n.test.ts`:
  - `translate` per locale; `{var}` interpolation; missing key/var → English fallback.
  - **key parity:** every locale dict has exactly the `en` keys (runtime guard; the type
    already enforces it, but the `game.*` keys are generated so this is the real check).
  - `gameName`/`gameGenre`: returns the CN era name for a known driver, falls back to
    English for an unknown driver; ja uses the JP original.
  - `detectLocale` (faked `navigator`), `loadLocale`/`saveLocale` (faked storage, bad value
    → detect), `isRtl` (true only for ar).
- View tests: pass a bound `t`; add assertions that a couple of labels render in `zh`/`ar`.

## Phases (one branch, focused commit series)
1. **i18n core** — `types`/`en` (extract current strings), `translate`/store/persist/
   detect/RTL, `gameName`/`gameGenre`, `i18n.test.ts`. No UI behavior change (en is base).
2. **Thread English through the app** — `AppEnv.locale`, `t` into every builder + `app.ts`
   status strings; update view tests. Proves the plumbing with zero visible change.
3. **中文 first** — `zh.ts` (incl. the 12 era names + genres), home/lobby switcher UI,
   `applyLocaleToDoc`. The headline: home page fully switchable to Chinese.
4. **ja/de/fr/es/ar** — the five remaining dictionaries (+ja originals), RTL CSS + `dir`
   wiring for ar.
5. **Polish** — `lang`/`dir` correctness, switcher styling, README note.

## Open items
- ~~Confirm the three ⚠️ Chinese names~~ — **confirmed** (rygar 阿尔戈斯战士, twincobr 究极虎,
  gridlee 格利雷); trivial to edit in `zh.ts` later if needed.
- de/fr/es keep English titles by default; ar too, except gridlee (غريدلي). Say the word if any
  game should get a translated title there.
