# T51 · Onboard a newly-added game

A runbook to follow from top to bottom, once per game. It assumes no memory of earlier work. Every step
says what must be true before the next one. Checked against `main` at `62bf7b6` (2026-12-30).

## Goal
A new `roms/<driver>.zip` becomes a game of the lobby that two people can play online, with scores, and
without breaking the games that are already there.

## Read first
- `AGENTS.md` (golden rules), `docs/02-emulation-core.md` (build, ROM sets, netplay patch)
- `core/scoremap/README.md` (step 6), `docs/contracts/input-packet.md` (button bits)

## Rules
- Never commit ROMs, `.wasm` files or pictures of commercial games. They stay in gitignored folders.
- Do not edit files in `mame/`. A core change is a patch in `core/patches/netplay/`, listed in
  `core/patches/apply.sh`; a person reviews the C++. The build scripts apply and remove the patches themselves.
- Adding a game does not change the cores of the other games. Do not rebuild or republish them, and do not
  change their `coreVersion`.
- Never make a check pass by weakening it, by guessing a score address, or by marking a game as proven when the
  test was skipped. The e2e tests **skip** when the core or the ROM is missing; a skip is not a pass.
- One game per branch and pull request. Finish one before starting the next.

## What you need
A coding agent with a shell on the computer that holds `roms/`, the emsdk and the MAME build packages of docs/02,
Node 24, pnpm and a Chromium for Playwright. A person has to help with step 6 (reading scores off the screen) and
to play the game at the end. Builds are slow: ask the person to run one that takes over 10 minutes.

## Steps

### 1. Identify the ROM set
`pnpm onboard --list` shows every zip without a catalogue entry, with its full sha256. The zip must have the name
of the MAME driver, and the set must be the one MAME **0.289** (`core/versions.json`) expects.

### 2. Build natively and check the set
1. Add the driver to `core/drivers.sh`. For the games below, copy `SOURCES` from the table. For another game, find
   its file in `mame/src/mame/mame.lst` (the `@source:` line above the driver name); that file, plus a
   `<name>_v.cpp` or `<name>_m.cpp` beside it if there is one, is enough.
2. `core/build-native.sh <driver>`
3. `pnpm onboard --check <driver>` must say `rom check: OK` and `netplay: lockstep`.

If the check is BAD, stop and ask for a matching set. The game would only show a black screen. If the missing file
belongs to a parent set or a device, it goes in `extraRomZips` (see `geminij` and `tigerh` in `games.json`).
If it says "solo only", MAME does not promise complete save states: see "When online play fails".

### 3. Add the game to the lobby
1. Append an entry to `packages/web/public/games.json`; copy `commando` and change it. Leave `controls` out: it
   turns on finger controls, which do not exist yet for a new game.

   | Field | Value |
   | --- | --- |
   | `driver`, `title`, `genre` | the title and genre are shown in the lobby; `genre` is required by a test |
   | `art` | a picture name in `packages/web/src/app/pixel-art.ts`: reuse one or draw a new one; required by a test |
   | `romHash` | the full 64 characters from `pnpm onboard --check` |
   | `coreVersion` | 64 zeros for now; step 4 fills it in |
   | `mameCommit` | as in the other entries |
   | `supportsSave`, `netplayMode` | `true` and `"lockstep"`; never start with `"rollback"` |
   | `maxPlayers` | how many seats the lobby offers; every seat needs a score in step 6 |
   | `screen` | `horizontal` for ROT0/ROT180 in the driver's `GAME()` line, `vertical` for ROT90/ROT270 |
   | `romLicensed` | `false` for a commercial game |
   | `coreBaseUrl`, `romZipUrl` | `/static/cores/<driver>`, `/roms/<driver>.zip` |

2. In `packages/web/src/catalogue/catalogue.test.ts`, add the driver to the expected list, in the same order as
   `games.json`, and to the list of commercial ROMs.
3. Optional: the Japanese and Chinese names in `packages/web/src/i18n/ja.ts` and `zh.ts`. Without them the lobby
   shows the English title.

### 4. Build and publish the core
`core/build-wasm.sh <driver> && core/publish-web.sh <driver>`, with the emsdk sourced. The second command copies the
core into the web app and writes `coreVersion`. It needs the entry of step 3. Then check that the game starts:

```sh
pnpm --filter @wma/e2e test:e2e boot -g "<driver>:"
pnpm --filter @wma/e2e test:e2e play-alone -g "<driver>:"
```

### 5. Prove online play
1. Write `e2e/fixtures/inputs/<driver>.e2e.json`: both players insert a coin, start and really play. Start from
   the fixture of a similar game. Look at the picture to learn when the game takes coins and when play begins.
2. Save states must continue exactly, from three places. Each run must report `verdict=PASS`:

   ```sh
   # the snapshot every match starts from, taken before the first frame
   WMA_SI_BOOT=0 pnpm --filter @wma/e2e test:e2e save-integrity -g "<driver>:"
   # shortly after the start
   pnpm --filter @wma/e2e test:e2e save-integrity -g "<driver>:"
   # in the middle of real play: set BOOT to a frame where both players are playing
   WMA_SI_FIXTURE=1 WMA_SI_BOOT=2400 WMA_SI_SPAN=600 pnpm --filter @wma/e2e test:e2e save-integrity -g "<driver>:"
   ```

   The last one matters most. Jackal and Gridlee only drifted after a load during play (T73).
3. Two tabs must agree on every hash. One hash is 60 frames, so 40 of them reach frame 2400; take more if play
   begins later:

   ```sh
   WMA_E2E_HASHES=40 WMA_E2E_DRIVERS=<driver> pnpm --filter @wma/e2e test:e2e -g "netplay lockstep"
   ```
4. Each player's own controls must work:
   - **Players take turns:** an upright cabinet may read player 1's controls for both. Add the driver to
     `PLAYER_TWO_TURN` in `e2e/own-controls.e2e.ts` and run it. If player 2 cannot move, the board needs another
     DIP setting: `select_own_controls()` in `core/patches/netplay/netplay.cpp` (T75).
   - **A rotary joystick** (`IPT_POSITIONAL`): B5 and B6 turn it (T63). Add the driver to `DIAL_DRIVERS` in
     `e2e/dial.e2e.ts` and run it.
   - **A trackball** is rolled by the direction bits (T75). Other analog controls (`IPT_DIAL`, `IPT_PADDLE`,
     `IPT_PEDAL`, light guns) are not sent online, so such a game cannot be played online yet.

After a core change, rebuild, publish and repeat steps 4 and 5.

### 6. Find the scores (required)
Write `core/scoremap/<driver>.json` with one entry for every seat of `maxPlayers`; two tests in `pnpm test` fail
without it. Follow `core/scoremap/README.md`: search in the browser with `?cheatsearch=1`, with a person who plays
and reads the score off the screen. Check a high score and the other players too.
`mame/plugins/hiscore/hiscore.dat` lists the *high score table*, not the live score. It only hints at the RAM area.

Then add the driver to `PLANS` in `e2e/scores.e2e.ts`, with the scores read off the picture, and run it:

```sh
SHOTS=/tmp/shots pnpm --filter @wma/e2e test:e2e scores -g "<driver>:"
```

No rebuild is needed for a score map.

### 7. Check everything and commit
```sh
pnpm lint && pnpm typecheck && pnpm test
```
Update the number of games in `README.md` and in `core/scoremap/README.md`. Add a line for the game to
"Progress" below with the core hash and what was run and not run. Commit no file from `roms/`, `core/out/` or
`packages/web/public/static/`.

### 8. Later, as separate tasks
- **Finger controls:** a `TouchGameMap` in `packages/web/src/app/touch-maps.ts`, tests, and `controls: "phone"`. It
  needs memory addresses for the player, the credits and "a game is running". See docs/02, "Touch controls".
  Without it the game is played with a keyboard or gamepad. The auto-fire toggle reads the same map, so it knows
  nothing about the game's state until then.
- **Rollback:** only after the budget and network tests of T40.
- **A real picture in the lobby:** docs/07, "Lobby faces"; never committed.

## When online play fails
Do not publish the game as `lockstep`. Something is missing from its save state. T62 (Twin Cobra), T63 (Guerrilla
War) and T73 (sound chips) in `README.md` show how the missing state was found and patched. That is C++ work for a
strong model and a human review. Until it is solved, set `supportsSave: false` and `netplayMode: "none"`, and write
down the failing frame. The game can then be played alone and streamed.

## The nine games waiting (2026-12-30)

abe's list, from `pnpm onboard --list`. The hash is only the start of the sha256: take the full `romHash` from
`pnpm onboard --check`.

| Driver | Title | sha256 starts | Zip | `screen` | Players |
| --- | --- | --- | --- | --- | --- |
| `bloodbro` | Blood Bros. | `38195d5a8304` | 1.10 MiB | horizontal | 2 together |
| `cabal` | Cabal | `6d0864596580` | 517 KiB | horizontal | 2 together |
| `ddragon` | Double Dragon | `cfe47982747d` | 522 KiB | horizontal | 2 together |
| `ffight` | Final Fight | `01748feeb8fe` | 1.36 MiB | horizontal | 2 together |
| `gberet` | Green Beret | `7899b9ad2ecb` | 64 KiB | horizontal | 2 in turns |
| `ghouls` | Ghouls 'n Ghosts | `1c0f00d3aefb` | 1.55 MiB | horizontal | 2 in turns |
| `gondo` | Gondomania | `d67d995992e5` | 403 KiB | vertical | 2 together |
| `lgtnfght` | Lightning Fighters | `0e90013b1451` | 1.38 MiB | vertical | 2 together |
| `mercs` | Mercs | `ea8aba825424` | 1.68 MiB | vertical | 3 together |

Read from the MAME source at the pinned commit: all nine are marked `MACHINE_SUPPORTS_SAVE`, none is a clone, and
none uses a separate device ROM, so `extraRomZips` should not be needed. **Nothing has been built or run yet**, so
the order below is an estimate, and steps 2 and 5 decide.

Lines for `core/drivers.sh`:

```sh
  [bloodbro]="src/mame/seibu/bloodbro.cpp"
  [cabal]="src/mame/seibu/cabal.cpp"
  [ddragon]="src/mame/technos/ddragon.cpp,src/mame/technos/ddragon_v.cpp"
  [ffight]="src/mame/capcom/cps1.cpp,src/mame/capcom/cps1_v.cpp"
  [gberet]="src/mame/konami/gberet.cpp"
  [ghouls]="src/mame/capcom/cps1.cpp,src/mame/capcom/cps1_v.cpp"
  [gondo]="src/mame/dataeast/ghostb.cpp"
  [lgtnfght]="src/mame/konami/tmnt2.cpp"
  [mercs]="src/mame/capcom/cps1.cpp,src/mame/capcom/cps1_v.cpp"
```

Suggested order, easiest first:

1. **`bloodbro`**: joystick and buttons, nothing special seen. A good first game to learn the steps with.
2. **`ffight`**: joystick and buttons. The first game on Capcom's CPS1 board, which `ghouls` and `mercs` share, so
   what is learned here helps with both.
3. **`lgtnfght`**: joystick and buttons, on a Konami board the arcade does not have yet.
4. **`cabal`**: the set `cabal` is the joystick version, so there is no trackball. The stick moves the player and the
   sight together.
5. **`ddragon`**: joystick and three buttons, but two processors share memory, so test save states during play well.
6. **`mercs`**: like `ffight`, with a third player. Three seats need three scores, and `e2e/scores.e2e.ts` and the
   fixtures only play two. Start with `maxPlayers: 2` and add the third seat as its own task.
7. **`gberet`**: players take turns (step 5.4), so expect a C++ change. Besides Cabinet it has a DIP switch
   "Upright Controls" with the value "Dual". Try that before the cocktail setting, because it should not turn the
   picture round.
8. **`ghouls`**: players take turns too. Its Cabinet switch has the value "Upright 2 Players"; try that first.
   `select_own_controls()` only knows "Cocktail" today.
9. **`gondo`**: the hardest. It aims with a 12-way rotary joystick like Guerrilla War, and a protection chip runs in
   exact step with the main processor, which may be slow in a browser. MAME marks that chip's ROM as a bad dump, so
   `-verifyroms` prints `NEEDS REDUMP` and "best available". That is expected and counts as OK.

## Progress
None of the nine is done yet.

Done before: `commando`, `jackal`, `rygar`, `tankfrce`, `geminij` (a clone; `extraRomZips` mounts its parent
`gemini.zip`), `tigerh` (`extraRomZips` mounts the device ROM `m68705p5.zip`) and `gwar`. `twincobr` and `gwar`
started as solo games and are playable online since T62 and T63.
