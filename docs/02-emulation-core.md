# 02 · Emulation core: MAME → WebAssembly + netplay patch

## Build (Ubuntu 24.04)
```bash
sudo apt install build-essential git python3 \
  libsdl2-dev libsdl2-ttf-dev libfontconfig-dev libpulse-dev \
  qt6-base-dev qt6-base-dev-tools qmake6
git clone https://github.com/emscripten-core/emsdk && cd emsdk
./emsdk install 6.0.2 && ./emsdk activate 6.0.2 && source ./emsdk_env.sh
# from the repo root, with emsdk sourced and mame/ initialised:
core/build-wasm.sh gridlee
# writes core/out/gridlee/<core_hash>/{gridlee.html,gridlee.js,gridlee.wasm,manifest.json}
```

`core/build-wasm.sh <driver>` verifies the pinned emsdk (6.0.2) and MAME commit, runs
`embuilder build sdl3 sdl3_ttf`, then `emmake make SUBTARGET=<driver> SOURCES=... IGNORE_GIT=1
NEW_GIT_VERSION=<commit>`. The em++ link emits `gridlee.{html,js,wasm}` directly (the asmjs
target extension is set in `scripts/src/main.lua:86`); the script publishes them under
`core/out/<driver>/<core_hash>/`, where `<core_hash>` is the sha256 of the `.wasm` — the
byte-identical cross-peer key (`contracts/core-version.md`) — and writes a `manifest.json`
recording the driver, `core_hash`, `mame_commit`, `emsdk` and a sha256 per artifact (so the
`.js` loader/glue is covered too, not just the `.wasm`). The script refuses to build if `mame/`
is at a different commit or has uncommitted changes to tracked files, and it exports the exact
emsdk it verified plus `EMCC_CFLAGS=-Wno-mismatched-tags` (emsdk 6.0.2 ships Clang 23, which
promotes the bundled `3rdparty/residfp` serialization-tag mismatch to an error under MAME's
`-Werror`). Do **not** pass `STRIP_SYMBOLS=1`: `scripts/toolchain.lua:617` then adds an obsolete
"asmjs finalize" `emcc` pass that feeds the already-linked `gridlee.html` back into `wasm-ld`
and fails. `core/out/` is gitignored; publish it to `/static/cores/<driver>/<core_hash>/` at
deploy time.
Host deps above cover the emscripten build and the native build (MAME needs Qt6's `qmake6`/`moc`
to generate the single-driver Makefile even for the default SDL build).
Build the native verifier binary from the **same commit** (`make SUBTARGET=... -j$(nproc)`).
`core/build-native.sh <driver>` wraps this for one free driver and prints the binary sha256; it was
first validated with `gridlee` at pinned commit `b67e5bc`.

Known drivers live in `core/drivers.sh` (shared by both build scripts; list them with
`core/build-wasm.sh --list-drivers`): `gridlee` (free) plus the commercial `twinbee`,
`raiden`, `raiden2` and `twincobr`, whose ROMs stay in the gitignored `roms/` for local
dev only (docs/07). After a build, `core/publish-web.sh <driver>` copies the core into
`packages/web/public/static/cores/<driver>/<core_hash>/` and points that `<driver>`'s
`games.json` entry (which must already exist) at the new `coreVersion`.

### ROM sets are pinned to the MAME commit (T49)
A ROM zip is only valid for the MAME version it was dumped for; MAME renames, re-splits
and adds dumps over time, so a set that runs on one release can be rejected by the pinned
one. When the set does not match, MAME refuses to start and blocks on the "ROMs are
incorrect / Press any key" modal: the browser canvas stays **black**, the address spaces
are never populated (`netplay_read_bytes` returns `-1`), and `play-controller` still shows
`running <title>` because it prints the status before the machine is up. Always check a
local set against the pin before building:

```bash
./mame/<driver> <driver> -rompath roms -verifyroms   # expect: 1 romsets found, 1 were OK
```

`core/test/rom-audit.test.mjs` (part of `pnpm test`) runs this for every catalogue driver
whose native build and `roms/<driver>.zip` are present, and also asserts `games.json`'s
`romHash` equals the zip's sha256 (a swapped set must update the catalogue). CI has neither
binaries nor ROMs, so those cases skip there. `e2e/boot.e2e.ts` checks the symptom in the
browser instead: it requires the emulated clock from `Core.debugInfo()` to advance.

First hit by `raiden`/`raiden2`, which shipped MAME 0.225-era zips: `raiden.zip` was the
`raidenj` set (missing the parent's `4.u023`), and `raiden2.zip` lacked the two PALs
(`jj4b01`/`jj4b02`) that 0.289 now requires. Both were replaced with 0.289 split sets.

## Pinned versions (never use "latest")
The machine-readable source of truth is `core/versions.json`; this table mirrors it and a test
(`core/test/version-pins.test.mjs`) keeps the two equal.

| Tool | Pinned value | Where |
| --- | --- | --- |
| emsdk / Emscripten | `6.0.2` | `core/versions.json`, build scripts, CI |
| Node.js | `24` | `core/versions.json`, `.nvmrc`, `engines` |
| MAME commit | `b67e5bc` (short) | `core/versions.json` (full 40-hex), `mame/` submodule (upstream `mamedev/mame`; the project fork starts at T20) |

Every WASM build is identified by its output sha256 — `core_hash`, the byte-identical cross-peer key — and the
MAME commit it was built from. `core_version` stores the WASM hash and `mame_commit` the commit
(`contracts/core-version.md`, `contracts/db-schema.sql`); peers and viewers must agree on `core_hash`, and the
native verifier must be built from the same `mame_commit` (its own binary hash need not match). A different
`core_hash` between peers is a desync; a different `mame_commit` invalidates the replay. The native build is made reproducible for a
fixed commit+toolchain by stripping debug info (it embeds the absolute build path) and the link-time
build-id (hashed over that path), and by pinning the embedded version to the commit (`NEW_GIT_VERSION`).
`core/build-native.sh` prints the arch and gcc version next to the hash, so a hash is only meaningful for
its recorded `(commit, toolchain, arch)` triple. Byte-identical native binaries across architectures require
the pinned build container in T42; the cross-peer key is the WASM core hash (T10/T11).

## Netplay patch (`core/patches/`, keep it small and in its own files)
The submodule stays **pristine**: the patch is a git-format series applied to the working tree by
`core/patches/apply.sh {apply|revert|status|hash}`. `core/build-wasm.sh` and `core/build-native.sh`
run `apply` after the clean-tree guard and `revert` from an `EXIT` trap, so `mame/` is always clean
between builds. `apply.sh hash` is the sha256 of the series (patches + our sources) and is recorded
as `netplay_patch` in `manifest.json`, tying a `core_hash` back to the exact source
(`contracts/core-version.md`). Files: `core/patches/netplay/netplay.{h,cpp}`, `netplay_post.js` (the
`Module.netplay` glue), and `0001-machine` / `0002-ioport` / `0003-save` / `0004-build` patches.
1. **Frame gate** – in `running_machine::emscripten_main_loop()`, once netplay is active, step one game
   frame via `netplay_try_run_frame(frame)`; if that frame's inputs are missing, pump video and return
   without stepping. A netplay core is **armed at load** (`netplay_enable()` from the JS glue during
   runtime init, before `main()` starts the loop); `netplay_input_active()` activates lazily on the first
   tick, so the machine is frozen at frame 0 and cannot free-run ahead of the lockstep (T24, docs/03).
   Playing alone arms it too (T78, `solo-game.ts`): the stock loop would read MAME's own default keys and no
   gamepad, not the page's controls. MAME's own keys (Tab menu, P for pause) do nothing in an armed core.
2. **Input injection** – `netplay_set_inputs(frame, p1, p2, p3, p4)`; masks are written into the bound
   `ioport_field`s (bits 0-3 joystick, 4-9 B1-B6, 10 start, 11 coin, by `field.player()`), and while
   netplay is active `ioport_field::frame_update()` ignores the local OSD sequence so only injected
   inputs count. Mapping to MAME ioport fields is generic in C++ (`core/inputmap/<driver>.json` is a
   later, per-driver refinement). Rotary joysticks (`IPT_POSITIONAL`) are stepped by B5/B6 (T63,
   `0013-netplay-dial.patch`), and their position travels in the netplay snapshot because it lives in
   `analog_field`, outside MAME's save buffer. Trackballs (Gridlee) are rolled by the direction bits in the same way
   (T75). Other analog types still read the local OSD. In games where players take turns (`gridlee`,
   `commando`, `rygar`) an upright board reads only player one's controls, so an armed core selects the
   board's cocktail setting, where each player uses their own. The driver then skips
   turning the picture round for player two
   (`TURN_TAKING_DRIVERS` in `netplay.cpp`, `0020-own-controls.patch`).
3. **State buffers** – `netplay_state_size()` + `netplay_save_state(ptr)` / `netplay_load_state(ptr)` on
   `save_manager::write_buffer/read_buffer` (a new `save_manager::buffer_size()` sizes the buffer).
   Save, load and hash first run any timer that is already due (T62): device resets leave temporary
   timers pending at time 0, and a load discards those, so a peer that started from the host's boot
   snapshot lost them. A device's `device_post_load` must not schedule work either, or the reloaded
   machine diverges (`0016-toaplan-dsp-postload.patch`, `0017-mc6845-postload.patch`).
   Anything a device leaves out of its save data has the same effect after a load: the YM2151's noise vibrato
   table (`0018-ym2151-lfo-save.patch`, the same fix as upstream ymfm) and Gridlee's tone generator
   (`0019-gridlee-sound-save.patch`). `supportsSave` does not catch these; only a load during play does.
4. **State hash** – `netplay_hash()` = CRC32 of the full registered machine state (the
   `save_manager` buffer), a fully-initialised superset of main RAM. Hashing raw memory regions was
   rejected: they are ROM regions that can hold uninitialised bytes (determinism-auditor, T20).
5. **Frame clock** – one emulated video frame (the first screen's real `frame_period()`, e.g. 60.6 Hz),
   not a fixed 1/60 s.
6. **Frame-clock resync** – `netplay_set_frame(frame)` (T25) after `netplay_load_state`: sets the-step
   clock to `frame + 1` and clears the buffered-input map. Without it a peer that loads a snapshot
   behind its own clock keeps `s_next_frame` ahead, and `netplay_set_inputs` silently drops every later
   frame (it refuses `frame < s_next_frame`) — a hard stall. The primitive is also what T40 rollback
   needs to reload a past frame and re-simulate.

`0004-build.patch` also widens the Emscripten `EXPORTED_FUNCTIONS` with `_free` and
`EXPORTED_RUNTIME_METHODS` with `FS` and `HEAPU8`, so the wrapper can mount the ROM and do state
save/load; `netplay_post.js` attaches the stock `JSMAME` object to `Module` (upstream defines it but
never exposes it). It also sets `-s GROWABLE_ARRAYBUFFERS=0`: with `ALLOW_MEMORY_GROWTH=1`, emsdk 6
otherwise makes `HEAPU8` a view over a *resizable* ArrayBuffer, which the embedded-file loader's
`TextDecoder.decode` rejects in current browsers. Newer T11 fields (`Module.FS`, `Module.JSMAME`)
were assumed but only wired into the build here — the T11 tests use fakes, so a real browser boot is
the check.

## Touch controls (T76)
A game with `controls: "phone"` in the catalogue (Raiden, Raiden II, Twin Cobra, Jackal, Gemini
Wing, Tiger-Heli, Gridlee, TwinBee, Tank Force, Commando, Rygar, Guerrilla War) opens the touch page when the device's main pointer is a
finger, alone and in an online match. A computer keeps the usual controls, so the two can play together. The core and
ROM are the same.
- `input/touch.ts` turns fingers into directions and bombs: drag moves the ship by the distance the finger moves, a
  tap sends it to that point, a second finger drops one bomb and holds the ship still. It has no DOM and no clock.
- `app/touch-game.ts` arms the core like a match and steps it itself. Before every frame it reads the ship's place
  from work RAM (`readMemory`) and holds the stick towards the target, so the ship cannot fly faster than the game
  allows: about 60 pixels a second sideways, on a picture 224 wide. It also fires.
- The Config menu (`app/touch-view.ts`) holds Coin, Start and the settings, and holds a running game still while it is
  open. Start is pressed until the game runs. Auto continue inserts a coin if there is no credit and presses Start
  when a game is lost.
- Online, the match steps the core and asks `createTouchMatchPlayer` for the buttons of each frame it sends. Those count a
  few frames later, so the ship is steered from where the buttons already sent will take it. Memory is only read, so
  the peers stay the same. Enemy speed is not offered there, and the menu does not hold the game still.
- Enemy speed (50-100%, alone only, `app/enemy-hold.ts`) slows everything but the player. The core still runs 60 frames a second.
  In the frames that the enemies miss, the machine is saved, runs one silent frame, and is put back from the saved
  state, into which the ship, its shots, the camera and the sprite list are copied first. A shot that hits something
  in such a frame is left alone, so it hits in the next full one. Bombs go at the enemies' pace. The sound comes from
  the full frames only; it is stretched and keeps its pitch (`audio/sound-buffer.ts`).
- What differs between the games is in `app/touch-maps.ts`, one `TouchGameMap` each: the picture, where the ship can go,
  and how to read the ship, the credits and "a paid game is running" from RAM. With `player`, the RAM that is the
  player's, the menu also has Enemy speed: Raiden, Raiden II, Twin Cobra and Gemini Wing (whose tail guns stay at the
  enemies' pace). Jackal scrolls with the jeep and Gridlee's trackball is in the machine's state, so neither can be put
  back for the enemies alone. Tiger-Heli's saved state of 4.5 MB takes about four times as long to save and load.
- Tiger-Heli moves only from the second frame of a direction on, and shows it a frame later. The steering counts the
  steps that do not show yet, or the ship would tremble under a resting finger.
- Jackal scrolls when the jeep drives, so a tapped place moves with the ground and lifting the finger stops the jeep.
- In Tiger-Heli and Gridlee two players take turns. Player 1's Start is for one player and player 2's for both, so
  online player 2 pays two coins, and only player 2's Auto continue works.
- In Jackal player 2's Start begins a game for both, so it needs two credits unless player 1 is already playing.
- In stream play (T83, `app/stream-touch.ts`) only the host has the game's memory, so it steers for every phone. A
  guest's phone sends its fingers and what its Config menu does, and gets back the phase and the credits to show.
  `netplay/stream.ts` carries both as JSON over a reliable data channel that the guest opens; the host checks every
  message, forgets the fingers of a guest that is gone, and presses nothing for one whose page is hidden.
- TwinBee (T84, `input/touch-actions.ts`) sets `doubleTap`: a tap does not move the ship, a second finger presses
  button 2 as it lands while the ship goes on following the first one, and a double tap turns automatic fire off and
  on. The page always shows which it is. The ship gets faster with a bell, so its step is read from memory. Holding
  button 1 fires once, so the fire is quick tapping here too.
- In TwinBee nobody can join a game, and only player 2's Start begins one for two, so it has `turns` although both
  play at once. After a game it waits up to a minute for names; the controls tap button 1 through that. When a player
  has lost the last life and the partner has one to spare, Start in the Config menu takes it. The machine warms up for
  about 45 seconds before it takes a coin, and the controls try the coin until then.
- Tank Force (T85) also sets `stick: 4`: the first finger is a stick with four directions, held from where the finger
  landed until it lifts, so nothing has to know where the tank is. The stick's middle follows a finger that goes further
  than 12 game pixels, so a turn takes little travel. The game lines a tank up with its 8 pixel grid when it turns.
- Tank Force's work RAM is read through the bank chip (`:c117`), because the CPUs see it only behind handlers. A round, its
  results and the map before the next one are different steps of the program and all count as playing; otherwise auto
  continue would pay after every round. No button is pressed outside a round, because fire skips the results and
  shortens the countdown to continue. Each player pays one coin and can join a round that is running. Holding button 1
  fires once here too.
- Commando (T86) sets `stick: 8`: the same stick with eight directions, whose middle follows from 16 game pixels on, and
  a second finger that throws a grenade while he runs on. One press of button 1 fires a burst of two and holding it
  fires no more, so the fire is quick tapping. Its players take turns, so `turns` is set, and an armed core reads each
  player's own buttons (T75). No button is pressed in the partner's turn, while the soldier falls, or between two areas.
- In Commando a cleared area, the end of the game and the name after a high score are steps of a paid game. The name is
  shot letter by letter, for up to a minute; the controls tap button 1 through it, for the player whose name it is.
- Rygar (T87) sets `stick: 8` too, and a second finger jumps. An attack on the ground stops him for 12 frames, so quick
  tapping would leave him a sixth of his speed. `runAttack` makes it one attack in 32 frames while the stick points to a
  side and he is on the ground; standing, crouching and in the air it is quick tapping. A jump wins over an attack in
  the same frame, and ends one that is running. `tapAttack` lets a tap attack once while automatic fire is off.
- Rygar's two players take turns (`turns`), but after the last life the game counts down for that player alone, who goes
  on with one coin and their own Start. `offers` says so: it is not `playing`, and auto continue works there for player 1
  too. Nothing is pressed meanwhile, because buttons 1 and 2 together skip the countdown. From round 21 on the game
  offers no more. The name after a high score takes up to 90 seconds, and button 1 is tapped through it.
- Guerrilla War (T88) sets `aims` with `stick: 8`: the gun turns apart from running. It follows the first finger; a second
  one is a stick of its own that aims while it slides and stays down, and presses button 2 when it lifts without having
  slid. The dial has 12 clicks a turn, but the game turns the player by an eighth for each click, whatever the click was,
  on foot and in a tank. So the controls work with the eight directions the game keeps in RAM, not with the dial's place.
- `input/dial.ts` holds B5 or B6 until the gun is there, the short way round: about 7 frames a click, 27 for half a turn.
  RAM says the direction but not how far the dial is towards the next click, nor what buttons still on their way will do
  online. It counts both and lets RAM correct the count, also after a snapshot or a new life, so the gun does not turn
  past the finger and back. A turn that a quick flick began is finished after the finger has lifted.
- On foot quick tapping fires three times as fast as holding button 1. In a tank every shell costs a grenade, so there
  `holdFire` makes automatic fire hold the button.
- In Guerrilla War player 2 joins player 1's game with one credit; from the title or the countdown to continue, player 2's
  Start is for both and takes two (`pair`). A coin of player 2 is two credits (`coinPays`). A high score is signed after
  the last life while the game still runs, for about 30 seconds; the controls tap button 1 through it, and press nothing
  in the countdown, which button 1 cuts short.
- A game that starts up fills its memory with test patterns. The controls wait until its credits stand still.

## Browser wrapper (`web/src/core/`)
- `loadBrowserCore` must be handed the render canvas; it sets `Module.canvas` and the canvas is
  already in the DOM (SDL creates the WebGL context in `initRuntime`, before `onRuntimeInitialized`).
- The ROM is mounted in `onRuntimeInitialized` (not `preRun`, where `Module.FS` may not exist yet) but
  still before MAME's `callMain`.
- `netplay_post.js` resolves `cwrap` lazily, at call time: newer Emscripten returns the wasm export
  directly from `cwrap`, and the post-js runs before the async wasm instance assigns `Module._netplay_*`.
- Loads the core, mounts the ROM zip into Emscripten's FS, starts MAME with identical options on every peer:
  `-skip_gameinfo`, `-nothrottle` (the page paces the game, T82), empty per-session `-nvram_directory`, no `.ini`, DIP values from the room host.
- Exposes a typed `Core` interface: `load()`, `step(frame, inputs)`, `save()`, `load(state)`, `hash()`,
  `readScore(slot)`.
- `readScore(slot)` (T32b) reads a driver's score bytes through the native `netplay_read_bytes` hook from
  the address/format in `core/scoremap/<driver>.json` (docs/contracts/scoremap.md); it is a pure memory
  read that never steps the machine.
- If WASM threads are enabled, serve with `Cross-Origin-Opener-Policy: same-origin` and
  `Cross-Origin-Embedder-Policy: require-corp`.
