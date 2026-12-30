# Task list

One task = one opencode session = one branch (`task/<id>`). Do them in numeric order; a task may start only
when every listed dependency is done (a later task whose dependencies are already met may start earlier).
Mark done by changing `[ ]` to `[x]` in the same PR.
Each task: read the listed docs only, plan first (Plan agent), then build, then run `/review-task <id>`.

## Phase 0 · Foundations and determinism spike
- [x] **T00 Repo scaffold** – pnpm workspace (`pnpm-workspace.yaml`) with `packages/protocol`, `web`, `relay`,
  `api`, `verifier`; TS strict, eslint, vitest; CI workflow (lint + typecheck + test); `.gitignore`
  (`node_modules`, `roms/`, `*.wasm`, `core/out/`, `.env`); `.nvmrc`; and the `.opencode/` agents
  (`reviewer`, `determinism-auditor`) + commands (`/next-task`, `/review-task`, `/netplay-check`) that the
  loop in `DEVELOPMENT.md` needs. Docs: 00, contracts/db-schema. Done when `pnpm test` passes in CI and the
  documented workflows actually exist. This unblocks everything below.
- [x] **T01 MAME submodule + native build script** – add fork as `mame/`, `core/build-native.sh <driver>` builds one
  free driver (from mamedev.org/roms) and prints the binary sha256. Docs: 01, 02. Human runs the first full build.
- [x] **T02 Determinism spike** – script records a 10-min session with MAME `-record`, plays it back twice with
  `-playback`, and compares a RAM hash from a Lua script at the end. Docs: 01, 08. Done when 10/10 runs match.
  Note: T00/T01 are prerequisites; this is the first gate that must pass before any netplay work.
- [x] **T03 Contracts & version pinning** – make `docs/contracts/` the single source of truth: reconcile the
  outdated `design.md` input packet (L95) and `games.rom_set` (L167) with `contracts/input-packet.md` /
  `contracts/db-schema.sql`, and pin emsdk (replace "latest" in docs/02), Node and MAME commit. Record how the
  core hash is stored per match. Docs: 00, 02, contracts/*. Depends: T00.

## Phase 1 · Solo play in the browser
- [x] **T10 WASM build script** – `core/build-wasm.sh <driver>` via emsdk; outputs to `core/out/<driver>/<sha>/`. Docs: 02.
- [x] **T11 Core wrapper** – `web/src/core/` typed `Core` interface (load, step, save, load, hash, readScore) around the
  stock WASM build; ROM zip mounted into FS. Docs: 02. Depends: T10.
- [x] **T12 Input layer** – keyboard + Gamepad API → 16-bit mask per contract; remapping UI. Docs: contracts/input-packet. Depends: T11.
  Note: the remapping UI was only a module until T52 wired it into the app (`input/setup.ts`): the play
  page now has a **Controls** panel, gamepads hot-plug and persist per browser, and a freshly connected
  pad takes **P1** while P1 is still the default keyboard (otherwise the lowest free slot). P2–P4 are
  gamepads; there is no keyboard binding for P2 because one device serves one slot, and in netplay each
  player is a separate browser/token (not a key).
- [x] **T13 Game page + catalogue** – game list from a static JSON, play page, Nginx dev config with COOP/COEP. Depends: T11.

## Phase 2 · Two-player lockstep
- [x] **T20 Netplay patch** – frame gate, `netplay_set_inputs`, `netplay_save_state/load_state`, `netplay_hash`,
  frame clock, in `core/patches/`. Docs: 01, 02. Human reviews every C++ line. Depends: T10.
- [x] **T21 Protocol package** – `encodeInput/decodeInput`, zod message schemas, round-trip + fuzz tests. Docs: contracts/*. Depends: T00.
- [x] **T22 Relay: rooms + signalling** – `room.join`, `room.state`, `rtc.signal`, auth token check. Docs: 03, 06, contracts/ws-messages. Depends: T21.
- [x] **T23 WebRTC peer connection** – data channel (unordered, maxRetransmits 0), coturn in docker-compose. Docs: 03. Depends: T22.
- [x] **T24 Lockstep loop** – input delay D, 8-frame redundancy, wait/pause behaviour. Docs: 03. Depends: T20, T23.
- [x] **T25 Desync detection + resync** – `hash` every 60 frames, `state.snapshot` recovery, logging. Docs: 03. Depends: T24.
- [x] **T26 Netplay test harness** – Playwright opens two tabs, runs a scripted input file, asserts equal hashes;
  Linux `tc netem` profiles (50/100/150 ms, 1% loss). Depends: T24, T25.
- [x] **T27 Lobby & room UI** – turn the minimal T24 start bar into a proper lobby: player slots with
  names/ready state, host-only "Start game" enabled only when all peers are connected, room status
  (waiting/playing), leave/disconnect handling, and a place for chat (T30/T36 server side). Reuses
  `room.state`/`game.start` (T22/T24); feeds the viewer (T31) and replays (T35). Docs: 03, contracts/ws-messages.
  Depends: T22, T24.
- [x] **T28 Netplay observability + save/load/hash spike** – before hardening the lockstep, make it
  measurable and gather the data the next decisions need: a pure, clock-injected metrics module
  (per-peer RTT from the input packet's `ack_frame`, jitter, gap-based loss, P2P-vs-relay source
  tally), a DEV-only frame/lag/ack overlay, and a reproducible spike measuring `save()/load()/hash()`
  ms and bytes on the WASM core and native MAME plus a state round-trip check (feeds T29/T40 and the
  SLO-C decision T45). Docs: 02, 03, 08, contracts/input-packet, contracts/ws-messages. Depends: T24,
  T25, T31. Acceptance: metrics + overlay unit tests; committed spike report (`core/spike/README.md`:
  per-driver ms/bytes + round-trip PASS); no change to the emulation path.
- [x] **T29 Client lockstep hardening** – make the browser lockstep
  resilient once the metrics show what actually stalls: visibility-aware collaborative pause (a
  hidden/occluded tab throttles `requestAnimationFrame`, so that peer stops feeding inputs and stalls
  everyone), mutual-stall recovery + a host-snapshot fallback, adaptive input delay from measured
  RTT, and a golden-replay regression. Docs: 03, 04, contracts/ws-messages, contracts/input-packet.
  Depends: T28.

## Phase 3 · Spectating and leaderboard
- [x] **T30 Relay input log** – define `docs/contracts/input-log.md` (core/rom hash, DIPs, start state, per-frame
  inputs, end score), append-only log per match, close on `game.end`, upload to object storage (local disk or
  MinIO). Docs: 04, 05, contracts/input-log. Depends: T21, T24.
- [x] **T31 Viewer page** – load state + subscribe to inputs, 3 s buffer, catch-up after stalls. Docs: 04. Depends: T11, T30.
- [x] **T32a Live scoreboard (browser)** – `scoremap` schema/loader + `score.live` messages (player samples its
  slot's score once per second, relay stamps and fans out, fills the input log's `end.scores`) + overlay UI for
  players and viewers. `readScore` stays behind `CoreCapabilityError` until T32b. Docs: 05, contracts/ws-messages. Depends: T24.
- [x] **T32b Scoremap core read** – native `netplay_read_bytes` + WASM rebuild + gridlee address discovery
  (`core/scoremap/<driver>.json`), wired into `Core.readScore`. Docs: 05, contracts/ws-messages. Depends: T32a.
  Note: gridlee score found (3-byte BCD @0x0433; `core/scoremap/gridlee.json`).
- [x] **T33 Verifier worker** – Redis job → native MAME + `verify.lua` → compare → write scores / flag. Docs: 05. Depends: T01, T21, T30.
- [x] **T34 API + leaderboards** – Fastify, auth/JWT, schema migrations, board endpoints (Redis sorted sets), replay links. Docs: 05, 06. Depends: T33.
  Note: boards are derived from PostgreSQL `scores` (ZSET write-through deferred); the verifier upserts `matches`/`match_players` from the closed log.
- [x] **T35 Replays** – "watch from start" using the stored log. Depends: T31.
- [x] **T36 Anti-cheat input analysis** – flag inhumanly regular / recorded input patterns from the log for review.
  Docs: 05, 07. Depends: T30, T33.
  Note: pure `analyzeInputLog` (periodic/uniform-hold heuristics) + advisory `match_flags` rows in the verifier; no score or status change.
  Also added a local-dev PostgreSQL service to `deploy/docker-compose.yml` (+ `deploy/.env.example`) so the `0004_match_flags`
  migration can be applied and verified locally; T42 still owns the production database (backups, monitoring).
- [x] **T46 Netplay save/load continuation is not reproducible (bug)** – `e2e/save-integrity.e2e.ts` showed that
  on the real netplay seam `Core.load(save())` + same inputs did **not** reproduce the uninterrupted future.
  Fixed three root causes in `core/patches/`: the scheduler callback clock (`0007`), the Lua resume timer
  (`0009`), and the unsaved ioport live state (netplay snapshot). gridlee/twinbee now report `forward == reload`
  at every boot/span and input tried; native stays byte-exact. raiden/raiden2 `Core.save()` throws despite
  `MACHINE_SUPPORTS_SAVE`, so they are catalogued `supportsSave:false` / `netplayMode:"none"`. Docs: 00, 03, 04.
  Plan: `docs/tasks/T46-save-load-continuation.md`.
- [ ] **T47 Scoremaps for the local-dev drivers** – discover and add `core/scoremap/<driver>.json`
  (live scoreboard + verified leaderboard) for `twinbee`/`raiden`/`raiden2`/`twincobr`, following the
  T32b workflow (`core/scoremap/README.md`, cheat search). Docs: 05, contracts/scoremap. Depends: T32b, T33.
  Note: the multi-slot decode is wired (`core/verify.lua` reads every `players[]` entry; CI guard
  `core/test/verify-lua.test.mjs`), `core/scoremap/watch.lua` is parameterized for any driver, and a dev-only
  in-browser cheat search (`?cheatsearch=1`, `packages/web/src/cheatsearch.ts`, `core/scoremap/README.md`
  Option C) lets discovery run without the native MAME UI. `twinbee` and `twincobr` are done (slot 0) — the
  latter needed the T50 byte-lane fix and a `divisor` (it stores the score ×10). T49 (raiden/raiden2 black
  screen, bad ROM sets) is fixed and the T50 core rebuild has landed, so their scoremaps can now be
  discovered. The **verified** half of the leaderboard is blocked on T48 (the replay path itself is broken).
- [x] **T50 netplay_read_bytes misreads 16-bit address spaces (bug)** – `netplay_read_bytes` (T32b)
  returns each 16-bit word's **low byte for both lanes**, so every byte read of a 68k/V30 game is wrong.
  Evidence: reading twincobr's `:maincpu`/`program` ROM at `0x0` gives `03 03 00 00 02 02 94 94` where the
  real interleaved ROM is `00 03 20 00 00 02 01 94` (the low byte duplicated); the same mirroring appears in
  RAM. This is why no score value ever matched for twincobr and blocks T47's twincobr/raiden/raiden2
  scoremaps (the 8-bit twinbee is unaffected). Fix the byte read for 16-bit spaces (correct lane selection
  via `get_read_ptr`), rebuild the WASM cores, and prove it by re-reading the ROM and re-running the cheat
  search. Docs: 02, 05, contracts/scoremap. Depends: T32b.
  Note: fix landed in `core/patches/netplay/netplay.cpp` (byte lane via `lowmask` + `BYTE8_XOR_BE/LE`,
  matching MAME's `direct_mem_read`; guarded by `core/test/netplay-patch.test.mjs`) and the twincobr WASM
  core was rebuilt/republished — re-reading the twincobr ROM at `0x0` now returns the correct
  `00 03 20 00 00 02 01 94`, and RAM discovery found the twincobr score (`0x3184e`). Once T49 fixed their ROM
  sets, the `raiden`/`raiden2` cores were rebuilt/republished too; reading raiden's `:maincpu`/`program` at
  `0xa0000` now returns the correct interleaved `00 00 00 02 12 02 24 02` (was the duplicated low byte).
- [x] **T49 raiden/raiden2 WASM cores render a black screen (bug)** – in the browser the `raiden`/`raiden2`
  cores reach "running Raiden" but draw nothing (the canvas screenshot is all black) and every
  `:maincpu`/`program` byte read in `0x00000-0x06fff` returns -1 (no direct pointer), so the score can
  neither be seen nor searched — blocking T47's raiden/raiden2 scoremaps. Reproduce `#/game/raiden`;
  investigate the WASM build (driver SOURCES / video wiring) or the ROM set. Docs: 02, 05.
  Note: not a video/build bug — the local ROM zips were the wrong MAME **version**. `roms/raiden.zip`
  was a 0.225-era `raidenj` set (missing the parent's `4.u023`; MAME #11257, 2023, renamed the sets) and
  `roms/raiden2.zip` lacked the two PALs (`jj4b01`/`jj4b02`) 0.289 requires. MAME refused to start and
  blocked on its ROM warning modal, so the canvas stayed black and no address space was populated
  (`netplay_read_bytes` → -1). Fixed by replacing both with MAME 0.289 **split sets** (`verifyroms` →
  `1 were OK`) and updating their `games.json` `romHash`. Guarded by `core/test/rom-audit.test.mjs`
  (ROM audit + romHash ↔ zip sha256, skips in CI) and `e2e/boot.e2e.ts` (asserts the emulated clock
  advances). Docs: 02.
- [ ] **T48 Fix the native verifier replay path (bug)** – `core/verify.lua` (T33) was only tested against
  mocked output and fails on a real run: it passes JSON to Lua `load()`, native MAME ships no `json` module,
  and it calls the wrong APIs (`m:input()`, `m:step()`). Implement a Lua JSON decode of the closed log,
  correct ioport input injection, and frame-accurate stepping, then un-`fixme` the `e2e/verify.e2e.ts`
  golden (two-slot fixture ready). Docs: 05, contracts/input-log, contracts/scoremap. Depends: T33.
- [x] **T62 Netplay for Twin Cobra: make its save state complete, then add `MACHINE_SUPPORTS_SAVE` (gap)** –
  `twincobr` was catalogued `supportsSave:false` / `netplayMode:"none"`: MAME reports
  `savestate="unsupported"` (flag `0` on the `GAME(...)` lines of `src/mame/toaplan/twincobr.cpp`), and
  the T49 follow-up (`fcc0d1c`, after the T46 fixes) records that its save/load continuation "genuinely
  FAILs". The flag only declares support: the core already returns ~293 KB from `Core.save()` without it.
  So **find the state that is not restored first; do not start with the flag**.
  Earlier source reading at the pinned `b67e5bcb`, to be re-checked: the TMS320C1x core registers its
  registers, `toaplan_dsp_device` its 5 host-side flags, `buffered_spriteram16_device` its buffer, and
  `toaplan_scu_device` has only config-time members. That does not explain the FAIL, so also check the
  DSP/main-CPU handshake, memory banks, video registers and anything derived that needs a postload.
  Plan: (1) run `e2e/save-integrity.e2e.ts` for `twincobr` on the currently published core (it reports
  solo-only drivers without asserting) and record the verdict; (2) on FAIL, narrow it with
  `WMA_SI_SPAN=1` and `WMA_SI_MASK=0` and map `fwdReloadDiffOffsets` to save entries (`WMA_SI_ENTRY` log,
  patch `0005`) to name the device; (3) re-check whether upstream has fixed it, then add one patch under
  `core/patches/netplay/`, listed in `PATCHES` in `core/patches/apply.sh`, with the missing save items /
  postload **and** the flag (C++: human review, golden rule 1). Flag only drivers whose ROM set we can
  run through the gate; the fshark family and `gulfwar2` are not in the catalogue; (4) rebuild native and
  WASM (`core/build-native.sh`, `core/build-wasm.sh`, `core/publish-web.sh`); `pnpm onboard --check
  twincobr` must report save state supported; (5) `save-integrity` must report `verdict=PASS` at several
  `WMA_SI_BOOT` / `WMA_SI_SPAN` values, including during real play with the DSP active; else back to (2);
  (6) add `e2e/fixtures/inputs/twincobr.e2e.json` and pass
  `WMA_E2E_DRIVERS=twincobr pnpm --filter @wma/e2e test:e2e -g "netplay lockstep"`; (7) only then set
  `supportsSave:true` / `netplayMode:"lockstep"` and update what says solo-only: `catalogue.test.ts`,
  `core/drivers.sh`, `README.md`, docs/07.
  Finding: no save item was missing. Three things went wrong around a load:
  (a) `toaplan_dsp_device::device_post_load` re-drove the DSP and halt lines, although the CPUs save their
  line state, so every load queued events the uninterrupted machine never had (`0016`); (b) the HD6845S
  reconfigured its screen after a load, re-arming the saved screen timers in another order (`0017`);
  (c) the boot snapshot (T53) was taken at time 0, with the reset's temporary timers still pending. A load
  discards those, which also wedges the affected input lines' event queues, so the second peer desynced from
  frame 60 on and every resync failed. `netplay.cpp` now runs due timers before save, load and hash.
  `0015` adds the flag (`twincobr` only). (c) does not show at a non-zero `WMA_SI_BOOT`; use `WMA_SI_BOOT=0`.
  Evidence (core `b00b36ff`, real ROM set matching `romHash`): save-integrity PASSes at boot/span 0/120,
  120/120 and 1800/600, and at 2000/600 with both players in play (`WMA_SI_FIXTURE=1`); reloads at 16 points
  between frames 1987 and 2542 and a load into a freshly booted peer match on every frame; the two-tab
  lockstep run agrees on every hash to frame 2280 (`WMA_E2E_HASHES=38`), with both players flying from about
  frame 2000. Controls: the unpatched core fails 120/1 and all 16 reloads; without (c), 0/120 fails.
  Not run: `tc netem`, and two separate machines.
  Out of scope: rollback (T40 measured 17.06 ms per tick against the 16 ms gate); player 2's live score
  (the scoremap has slot 0 only); verified scores (T48).
  Docs: 01, 02, 03. Runbook: T51 below. Depends: T46, T49, T51.
- [x] **T63 Netplay for Guerrilla War (gap)** – `gwar` is an **SNK** game (`src/mame/snk/snk.cpp`, see
  `core/drivers.sh`), not Toaplan's Gulf War II (`gulfwar2`), so T62 does not cover it. It was catalogued
  `supportsSave:false` / `netplayMode:"none"` because MAME omits `MACHINE_SUPPORTS_SAVE`. It may need less
  work than T62: the T53 entry says save-integrity PASSes for the drivers it lists, `gwar` included, and
  `e2e/fixtures/inputs/gwar.e2e.json` exists. Its recorded two-tab run desynced at frames 60/120/180/240,
  and no rerun is recorded since the T53 start fix.
  Plan: (1) run `e2e/save-integrity.e2e.ts` for `gwar` on the published core, at several `WMA_SI_BOOT` /
  `WMA_SI_SPAN` values and during real play; on FAIL find the missing state as in T62 step 2; (2) audit
  the save registration of `snk.cpp` and the devices `gwar` uses at the pinned commit; (3) add a patch
  under `core/patches/netplay/`, listed in `core/patches/apply.sh`, with the flag for `gwar` and any
  missing save items (C++: human review, golden rule 1); (4) rebuild native and WASM, publish, and repeat
  the gate: `verdict=PASS`, and `pnpm onboard --check gwar` reports save state supported; (5) pass
  `WMA_E2E_DRIVERS=gwar pnpm --filter @wma/e2e test:e2e -g "netplay lockstep"`; (6) only then set
  `supportsSave:true` / `netplayMode:"lockstep"` and update `catalogue.test.ts` and `README.md`.
  Finding: `gwar` aims with a 12-way rotary joystick (`IPT_POSITIONAL`), which the plan above missed. MAME
  read it from the local keyboard even during netplay, and its default keys (Z/X, N/M) include our default
  fire keys, so firing turned the dial on one peer only. `0013-netplay-dial.patch` drives it from wire
  bits B5/B6 and carries its position in snapshots; `0012-gwar-save.patch` adds the flag (`gwar` only).
  Missing save state: `y8950::save_restore` (ymfm) skips the chip's ADPCM-B engine, which plays the game's
  samples, so a reload during a sample diverged; fixed by `0014-y8950-save.patch`. The rest of `snk.cpp`,
  `snk_v.cpp`, the tilemaps, Z80s and YM3526 register what `gwar` uses.
  Evidence (core `a25c06bc`, real ROM set matching `romHash`): save-integrity PASSes at boot/span 120/120 and
  1800/600, and three times mid-game; `e2e/dial.e2e.ts` (new gate) passes; the two-tab lockstep run agrees on
  every hash to frame 2100 (`WMA_E2E_HASHES=35`), with both players in play from about frame 1700. Controls,
  run with a synthetic ROM set: save-integrity fails without `0014`, and the dial gate fails without `0013`.
  Not run: `tc netem`, and two separate machines.
  Out of scope: rollback (T40 measured 20.07 ms per tick against the 16 ms gate).
  Docs: 01, 02, 03. Runbook: T51 below. Depends: T46, T49, T51, T53.

## Phase 4 · Scale and polish
- [x] **T40 Rollback** (per game flag) – Docs: 03. Depends: T25.
  Note: bounded rollback loop (`packages/web/src/netplay/rollback.ts`): last-confirmed prediction,
  2..8 frame correctable window (per-driver `rollbackWindow`), boot-frame correction, deferred hashes,
  fixed `inputDelay = 2`, and a local over-load meter that degrades to wait-only for the rest of the
  match (>20 ms for 1 s, or >20 rewinds per 60 frames). Re-simulation is incremental (one already-shown
  frame per tick; the draw still runs, OSD presentation is suppressed until catch-up finishes), so a
  slow core never re-simulates a whole window in one frame; it briefly slows down instead. Resync now re-uses the local masks already sent for frames after the snapshot,
  closing the verifier/input-log gap previously deferred here. The per-driver probe
  (`pnpm --filter @wma/e2e test:rollback-budget`) gates on `save + one step <= 16 ms`; on the
  headless/SwiftShader dev machine gridlee, raiden, commando, jackal, rygar and geminij fit the CPU
  budget, while twinbee/raiden2/twincobr/tankfrce/gwar/tigerh stayed `lockstep`. After the two-tab
  gate (and `tc netem "100ms 1%"` via a NET_ADMIN container), only **raiden** is enabled for
  rollback (`rollbackWindow: 8`); geminij/commando failed without netem or under netem and
  gridlee/jackal/rygar under netem, all with the T53 start/arming race, so they stay `lockstep`
  until T53. Presentation is committed once per stepped frame (`present_frame`), and netplay skips
  the OSD watchdog reset so local render timing can never change machine state. Presentation is a
  T40 core patch (`0010-netplay-silent.patch` + `0011-osd-watchdog.patch`); `raiden`, `commando` and
  `gridlee` cores were rebuilt locally with it (only raiden is rollback; the others stay lockstep
  but use the rebuilt cores).
- [x] **T41 LiveKit video fallback** – Docs: 04. Depends: T31.
- [ ] **T42 Production deploy** – docker-compose for Ubuntu 24.04, TLS, backups, monitoring (Prometheus + Grafana). Docs: 06. Depends: T23, T34.
- [ ] **T43 Load test** – 1 000 simulated viewers on one relay (k6 or a Node script). Docs: 04. Depends: T30.
- [ ] **T44 Relay scale-out** – Redis pub/sub between relay nodes so inputs/spectator fan-out spans processes.
  Docs: 04, 06. Depends: T30, T43.

## Phase 5 · Strong-sync (SLO C): server-authoritative emulation
- [x] **T54 Netplay performance strategy (decision spike, no implementation)** – measure where a
  netplay tick spends its budget (core step vs save/hash/send/OSD/JS), then decide between
  Worker+OffscreenCanvas+AudioWorklet isolation, the T45 server-authoritative pilot, or neither.
  Timeboxed: profiling + cheap-optimization assessment + written go/no-go; no production changes
  until the decision. Trigger: ranked/cross-region/weak-client needs, or main-thread overhead
  >5–8 ms/tick. Docs: 03, 04, 06, 08, `docs/tasks/T54-netplay-performance-strategy.md`.
  Depends: T40, T53.
  Note: T40 currently enables rollback only for raiden; base WASM `core.step` is 10–15 ms on the
  headless dev machine, so moving work off the main thread cannot make slow drivers fast by itself.
  The decision memo also records the T45 latency/cost assumptions (RTT + 40–100 ms, per-match GPU/bandwidth).
  T53's handoff field report (in `docs/tasks/T54-netplay-performance-strategy.md`) records the
  remaining stutter with two visible localhost windows: ~0.43% / ~1.97% estimated packet gaps on the
  two clients, a dual-path `lost` metric that can overstate real loss, and an informational
  `ack_frame` that makes the overlay RTT untrustworthy in lockstep. Phase A must add a real rAF/FPS
  meter and per-path metrics before any go/no-go.
  Result: measured non-core overhead is **0.2–4.4 ms** (median ~1.9 ms) for rygar/commando/raiden,
  below the 5–8 ms trigger, so **Option 3 is no-go now**; T45 stays a pilot option for
  ranked/cross-region/weak clients; keep lockstep/rollback and fix cheap visibility/pacing items.
  Report: `core/spike/README.md` → `## T54 profiling`; memo: `docs/tasks/T54-netplay-performance-strategy.md`.
- [x] **T55 Netplay input delay grows and never recovers (bug)** – the local input schedule ran ahead
  during any wait and never came back, and the game was clocked by the display's refresh rate. Cap the
  lead at D, pace by the clock, keep inputs that arrive during boot sync, level rollback peers, and
  size D from the one-way time. Docs: 03. Depends: T29, T40, T53, T54.
  Note: simulated at 20 ms RTT, a 144 Hz host against a 60 Hz guest went from 126 ms to 50 ms of button
  delay in lockstep and from 4254 ms to 34 ms in rollback (`netplay/pacing.test.ts`). This also
  explains T54's `rtt(ack) = 1897 ms`, which was read as informational. Still to do by hand: the
  two-machine run with real cores (overlay `input delay`), and the golden/two-tab e2e, which need the
  gitignored WASM builds and ROMs.
- [x] **T56 Stream play (Steam Remote Play Together model)** – one browser hosts the only copy of the
  game; guests get its picture and sound over WebRTC and send their buttons. Separate route and relay
  room, so lockstep/rollback are unchanged. Guests can switch the picture to PyroWave. Test: `pnpm --filter @wma/e2e test:stream` (no core or ROM
  needed). Docs: 04, contracts/ws-messages. Depends: T23, T41.
  Note: tested with a stand-in core only; a run with a real core on two machines is still to do.
- [x] **T57 Drop out of a match, and recover from a stall (bug)** – a player who left froze the other
  one, the host leaving ended the match for everyone, and a hidden player's closed tab left the room
  paused. Now `player.left` lets the rest play on. Stall recovery also made rollback games diverge for
  good: the relay invented "no buttons" for late inputs, and the host did not reload its own snapshot.
  Docs: 03, contracts/ws-messages. Depends: T25, T29, T31, T40, T55.
  Note: tested with a stand-in core; a run with a real core on two machines is still to do.
  Follow-up from play testing: a page boots only one core, so a second game (Watch, Play again) reloads
  the page; "Share video" says why it did not work; viewers fast-forward from the snapshot instead of
  skipping frames; snapshots are fetched from the client's own relay address; an `ended` room kept open
  by a viewer can be played in again.
- [x] **T58 F11 full screen, and the netplay panel off the picture** – SDL asked for full screen once and
  only for the canvas; now the page does it (`app/fullscreen.ts`), and F11 enters and leaves every time.
  The panel and the scoreboard stay in the dark strips beside the picture, or above and
  below it (`screen` in `games.json`), and hide when those are too small. Depends: T28.
- [x] **T59 Lobby page** – the home page lists every game; each game has a page to choose player or watcher,
  open, join or watch a room, and see its scoreboard. People sign in on the page, so no token or room link is
  typed. Adds the relay's `GET /rooms`, the `plays` table and `pnpm arcade`. Docs: 05, contracts/ws-messages,
  contracts/db-schema. Depends: T13, T31, T34, T56. Test: `pnpm --filter @wma/e2e test:lobby`.
  Note: scores need a scoremap, so Raiden, Raiden II and most other games show "Score not readable yet"
  until T89; tested with a stand-in core only.
- [x] **T60 "Watch instead" and "Leave room" froze a real game (bug)** – MAME's `JSMAME.exit` throws (the stock
  `emscripten_post.js` binds it before the wasm exports exist, and emsdk 6's `cwrap` then returns `undefined`),
  which stopped the page between closing the match and showing the next view. Stopping a core can no longer
  block the page, and every route after a game starts on a new page, which also ends its sound. The e2e
  stand-ins now throw there like the real core. Depends: T57, T59.
- [x] **T61 Watch a stream, and come back to one (bug)** – the lobby hid a stream once both seats were taken
  and never offered to watch one, so a third person could not find it. If a third person came by link, they
  took a seat the game does not use, and a player who left could not find the room again. Streams now have
  watchers without a seat. Docs: 04, contracts/ws-messages. Depends: T56, T59.
  Note: tested with a stand-in core; a run with a real core on several machines is still to do.
- [x] **T64 Small picture for stream watchers (bug)** – the host sent its whole window, black bars included, so
  the game shrank again inside a watcher's screen, worst on a phone. The host's canvas now has the game's
  shape, and the stream and viewer panels stay off the picture. Docs: 04. Depends: T56, T58, T61.
- [x] **T65 Watchers far behind the players** – someone watching an online match saw it a fixed 3 s (180 frames)
  late, and never its last 3 s. The viewer now stays about 0.1 s behind, falls back only while inputs arrive
  late, and plays a match to its end. In the room simulation (20 ms each way) it is 5-7 frames behind instead of
  181-183. Stream watchers were measured too, at 2-3 frames; nothing there was worth changing. Docs: 04.
  Depends: T31, T57, T61.
- [x] **T66 Lighter stream video** – the host encoded its whole window for every guest and watcher, on the CPU.
  Video is now sent at about twice the game's size, and as H.264 where the host's machine encodes that
  faster. Docs: 04. Depends: T56, T64.
  Note: measured without a graphics card and with a stand-in core; a run on real machines is still to do.
- [x] **T67 Ping and video times missing in a stream (bug)** – the panel dropped them whenever the strip beside
  the picture was under 260 px wide or 270 px high: on phones, and in full screen on a 1920x1080 desktop with
  a 4:3 game. They now stay, except where the strip has no line left. Docs: 04. Depends: T64.
- [x] **T68 Real game faces in the lobby** – the lobby shows a picture taken from each game's own ROM, from the
  gitignored `packages/web/public/static/faces/<driver>.png`, over the drawn one, which stays as the
  fallback. Docs: 07 (how to take one). Depends: T59.
- [x] **T69 Music cutting out for player 2 and watchers (bug)** – a stream guest or watcher was muted on every
  (re)connect until they pressed a key, the sound had no reserve against a slow game or late and lost packets,
  and rollback played the replayed frames again. Docs: 04. Depends: T40, T41, T56.
  Note: measured with a stand-in core; a run with a real core on several machines is still to do.
- [x] **T70 Music out of tune after T69 (bug)** – T69 matched the sound to the game by playing it faster or slower,
  which bent the pitch by up to a semitone each way whenever a match waited for the other player. It now
  stretches time without touching the pitch. Measured in a real two-player Twin Cobra match. Docs: 04.
  Depends: T69.
- [x] **T71 Tank Force and TwinBee split into two games online (bug)** – the relay refused save states
  above 8 MB, and theirs are 14.5 MB and 18.9 MB (`core/spike/README.md`, T28 table). So the guest never
  got the host's start state (T53) and no desync was ever repaired (T25), and nothing said so: the relay
  hung up without logging, the browser saw only a network error. The limit is now 32 MB
  (`WMA_MAX_SNAPSHOT_BYTES`), a refusal is answered and logged (`snapshot-rejected`), both players see
  "Out of sync" when a desync is not repaired, and a room's states are freed when it empties. The
  `test:drop-out` e2e plays matches with states of both sizes in two real pages, without a core or ROM.
  The first run with the real games still desynced, because the published cores were from October and lacked
  T62's fix (c): the start snapshot dropped timers pending at power-on, so the guest's copy differed from
  frame 0, and Tank Force split again after every repair. Both cores are rebuilt from the current patches; no
  new C++. Evidence (real ROM sets matching `romHash`): a Tank Force core built from the October patches gives
  the reported run exactly (desync at 60, 120 and 180, a repair after each); the new cores (`d108c602`,
  `ceee3922`) stay byte-identical in two pages, also when loaded in mid-game; the two-tab lockstep run agrees
  on every hash to frame 2400 (Tank Force, `WMA_E2E_HASHES=40`) and 3840 (TwinBee, `WMA_E2E_HASHES=64`), with
  both players in play from about frames 1850 and 3500. The other cores
  built in October (gridlee, raiden, raiden2, commando, jackal, rygar, geminij, tigerh) lack the same fix and
  have not been rebuilt or tested again here. Not run: two separate machines. Docs: 03, 06. Depends: T25, T53.
- [x] **T72 Music and game freezing every 5 s in Tank Force and TwinBee (bug)** – the host uploads its save state for
  watchers every five seconds, watched or not. Theirs are 14.5 and 18.9 MB, and sending that froze the host's
  page for 0.6-0.8 s; the other player waited too, and the sound ran dry. States are now gzipped and sent from a
  worker. Measured in two pages with the real games. Docs: 03. Depends: T31, T70, T71.
- [x] **T73 The eight October cores rebuilt; Jackal and Gridlee drift after a load (bug)** – gridlee, raiden, raiden2,
  commando, jackal, rygar, geminij and tigerh are rebuilt with T62's fix (c). Checking them with a load during
  play found two more gaps, both sound data missing from the save: the YM2151's noise vibrato table
  (`0018`, the same fix as upstream ymfm; also in raiden2 and tankfrce, so those are rebuilt too) and
  Gridlee's tone generator, which saved nothing (`0019`). Either way a guest that joined late, or any repaired
  match, split from the host again. Evidence (real ROM sets matching `romHash`): without the patches Jackal and
  Gridlee differ within 10 frames of a load at frame 2400; with them every core matches after a load at boot
  (600 frames) and during play (300-600 frames, compared every 10); the two-tab run agrees on every hash to
  frame 2400 (`WMA_E2E_HASHES=40`; raiden in rollback). The input fixtures now start a game and play it. Not run:
  the October builds for comparison, two separate machines. Docs: 02. Depends: T62, T71.
- [x] **T74 No upload for watchers while nobody watches** – the host still uploaded a state every five seconds, watched
  or not: 30-100 KB in Tank Force and 105-190 KB in TwinBee since T72 packs them, up to 0.3 Mbit/s. The relay now
  asks for one when somebody starts to watch, and everyone who joins within five seconds shares it. With the real
  games in three pages (`e2e/watch.e2e.ts`: tankfrce, twinbee, raiden) the host sent the start state, then exactly
  one more for the watcher, who saw the same game (three hashes each) 2-3 s after opening the page. Not run: separate
  machines. Docs: 03, 04, contracts/ws-messages. Depends: T31, T65, T72.
- [x] **T75 Player two cannot move in Gridlee, Commando and Rygar (bug)** – players take turns in these games, and an
  upright cabinet (MAME's default) reads player one's controls for both, so player two's were ignored. Gridlee's
  trackball was not on the wire at all: each page moved its own copy from the local keyboard, and the next resync
  put it back. An armed core now selects the board's cocktail setting, where each player uses their own controls on
  their own turn, and skips the picture flip that comes with it; the direction bits roll the trackball
  (`0020-own-controls.patch`, `netplay.cpp`). Rygar scrolls its foreground 160 pixels short on a cocktail's flipped
  turn, which is made up for. MAME's smoothing of analog controls is off for wire-driven ones: its timing is not in
  the save state, so Gridlee drifted after a load. The bug predates the rebuilt cores of T73. `tigerh` also takes
  turns, but reads both sticks on either turn, so it is unchanged. Evidence: `e2e/own-controls.e2e.ts` (new) fails
  on the T73 cores and passes on the new ones for all three. Docs: 02, input-packet. Depends: T63, T73.
- [x] **T76 Shooters with fingers on a phone** – Raiden, Raiden II, Twin Cobra, Jackal, Gemini Wing, Tiger-Heli and
  Gridlee on a phone or tablet, alone or online, is steered with fingers: drag or
  tap to move, a second finger for a bomb (Jackal: grenade, Gemini Wing: gun, Gridlee: nothing), automatic fire, and a Config menu with Coin, Start, enemy speed, sensitivity,
  the ship's top speed and auto continue. Enemy speed is for playing Raiden, Raiden II, Twin Cobra or Gemini Wing alone. A computer keeps its controls, and
  no core was rebuilt.
  Docs: 02 ("Touch controls"). Depends: T13, T59.
  Test: `pnpm --filter @wma/e2e test:e2e touch` (real core and ROM, emulated phone). Not run: a real phone.
- [x] **T78 Play alone ignores the page's keys and gamepad (bug)** – alone, MAME ran itself and read its own default
  keys (Ctrl and Alt fire) and no gamepad; the page sampled its controls and dropped them. The arrows are the same in
  both, so only they worked. The page now runs the core frame by frame alone too, with every local player's buttons.
  At most one frame per display refresh, and the core's second drawing of each frame is off, so a slow computer keeps
  its speed. No core was rebuilt. Docs: 02. Depends: T12, T20, T76.
  Test: `pnpm --filter @wma/e2e test:e2e play-alone` (real cores and ROMs, all twelve games, a simulated gamepad).
  Not run: a real gamepad.
- [x] **T79 A room's watcher looks late and uneven (bug)** – reported with Raiden, next to the players and to a stream's
  watcher. The viewer kept 100 ms of inputs in reserve, plus the whole length of any hiccup for at least ten seconds,
  and it counted milliseconds, so on a 60 Hz display it showed no frame and then two up to eight times a second. It
  now keeps 33 ms, falls back at most 50 ms per hiccup and returns sooner, and shows one frame per refresh. In pages
  on one machine it went from 83-100 ms behind the host to 0-17 ms, and from up to 32 doubled frames in 240 to at
  most 1. Not run: separate machines, and Raiden itself at full speed. Docs: 04. Depends: T65.
- [x] **T80 A room's watcher falls further and further behind (bug)** – reported with Gemini Wing and Twin Cobra after T79.
  Whenever the players waited for each other for a moment, the viewer ran out of inputs and then kept a bigger
  reserve for seconds, so on real computers the waits added up. The reserve now follows what was needed in the last
  1.5 s. With the real Twin Cobra in three pages on a busy machine the watcher went from 6-47 frames behind the host
  to 0-4. The watcher's core also stops drawing each frame a second time (as in T78), which gave it a third more
  refreshes there. Every match log now has each watcher's delay, pauses and page version. Not run: separate
  machines. Docs: 04, contracts/input-log, contracts/ws-messages. Depends: T30, T65, T78, T79.
- [x] **T81 A match's log is never saved (bug)** – reported after a Gemini Wing match with two watchers, whose log was
  nowhere to be found. Only the last player's `game.end` saved the log, and a page sent that only when its player used
  Leave after hearing that the other one had left. Closing the tab, reloading, leaving at about the same time or
  stopping the arcade lost it. The relay now saves the log whenever the last player goes. The log also has the match's
  start and end time and who left when. Docs: contracts/input-log. Depends: T30, T57, T80.
- [x] **T82 Watching phones stuck at 7-15 pictures a second (bug)** – the log of a Gemini Wing match with two watching
  phones (T80) showed frames played in clumps of 4 to 8, each frame taking 16.4 ms. That was MAME's own speed limit,
  which makes every step last 1/60 s although the game needs about 2 ms: a page held up once was busy all the time and
  could never catch up. The page already paces the game, so the cores now run with `-nothrottle`. With the real Gemini
  Wing in three pages and the watcher held up for 0.4 s: before, 8 refreshes a second and 15-26 frames behind for
  good; after, 41 and 3-4. The save states (geminij, raiden, twincobr, tankfrce at frames 300, 600 and 900) and the
  sound (geminij, raiden, 600 frames) are identical with and without it. One phone's connection also died in that match
  and it stayed "disconnected"; a watcher now joins again by itself. Not run: real phones. Docs: 02, 04.
  Depends: T31, T55, T80.
- [x] **T83 Fingers in stream play** – a phone that opens or joins a stream of the seven shooters (T76) has the
  finger controls and the Config menu; before, it could not play there at all. The host steers for all phones. Also
  fixed, in online matches too: player 2's ship in Raiden II was not found while player 1 was not playing, and
  Jackal's menu asked player 2 for one coin where the game wants two. No core was rebuilt.
  Docs: 02 ("Touch controls"). Depends: T56, T76.
  Test: `pnpm --filter @wma/e2e test:e2e touch-stream` (real cores and ROMs, emulated phones). Not run: a real
  phone, so whether one is fast enough to run a game and send its picture is not known.
- [x] **T84 TwinBee with fingers on a phone** – alone, online and in stream play: drag to move, a second finger bombs
  the ground without stopping the ship, a double tap turns automatic fire off and on (a label shows which). It types
  the names after a game by itself, and Start in the Config menu can take one of the partner's lives. The first of the
  five games in `docs/superpowers/specs/2026-12-29-one-finger-touch-design.md`. No core was rebuilt.
  Docs: 02 ("Touch controls"). Depends: T76, T83.
  Test: `pnpm --filter @wma/e2e test:e2e touch -g twinbee` (real core and ROM, emulated phone). Not run: a real phone,
  and a whole first stage.
- [x] **T85 Tank Force with a finger on a phone** – alone, online and in stream play: drag and hold to drive in four
  directions, a double tap turns automatic fire off and on. The second of the five games in
  `docs/superpowers/specs/2026-12-29-one-finger-touch-design.md`. No core was rebuilt.
  Docs: 02 ("Touch controls"). Depends: T84.
  Test: `pnpm --filter @wma/e2e test:e2e touch-tank` (real core and ROM, emulated phone). Not run: a real phone, and
  more than the first round and the start of the second.
- [x] **T86 Commando with fingers on a phone** – alone, online and in stream play: drag and hold to run in eight
  directions, a second finger throws a grenade without stopping him, a double tap turns automatic fire off and on. It
  types the name after a high score by itself. The third of the five games in
  `docs/superpowers/specs/2026-12-29-one-finger-touch-design.md`. No core was rebuilt.
  Docs: 02 ("Touch controls"). Depends: T75, T85.
  Test: `pnpm --filter @wma/e2e test:e2e touch-commando` (real core and ROM, emulated phone). A bot also played the real
  game through area 1 into area 2, and to a high score. Not run: a real phone.
- [x] **T87 Rygar with fingers on a phone** – alone, online and in stream play: drag and hold to run, climb and crouch,
  a second finger jumps without stopping him, a double tap turns the automatic attacks off and on, and a tap attacks once
  while they are off. Each player continues with their own coin. The fourth of the five games in
  `docs/superpowers/specs/2026-12-29-one-finger-touch-design.md`. No core was rebuilt.
  Docs: 02 ("Touch controls"). Depends: T75, T86.
  Test: `pnpm --filter @wma/e2e test:e2e touch-rygar` (real core and ROM, emulated phone). A bot with extra lives also
  played the real game through rounds 1 and 2 with this rhythm of attacks. Not run: a real phone.
- [x] **T88 Guerrilla War with fingers on a phone** – alone, online and in stream play: drag and hold to run and aim,
  slide a second finger to aim another way, tap with it for a grenade or a tank, and double tap to turn automatic fire off
  and on. The last of the five games in `docs/superpowers/specs/2026-12-29-one-finger-touch-design.md`. No core was
  rebuilt: both players' aim is in work RAM.
  Docs: 02 ("Touch controls"). Depends: T63, T87.
  Test: `pnpm --filter @wma/e2e test:e2e touch-gwar` (real core and ROM, emulated phone). Not run: a real phone.
- [x] **T89 Every game's score** – score maps for the nine games without one, and player 2 in all 12. Twin Cobra's
  map lost the digits above 99,990 and Gridlee's moved only at the end of a turn; both are fixed. The format got
  `multiplier` and `elsewhere` (also in `verify.lua`), the web app serves `core/scoremap/` without publishing, and a
  demo after the game over no longer counts. No core was rebuilt. A stream guest's score is still not recorded: only
  the host runs the game. Docs: 05, contracts/scoremap, `core/scoremap/README.md`. Depends: T47, T59, T76.
  Test: `pnpm --filter @wma/e2e test:e2e scores` (real cores and ROMs; the numbers were read off the picture).
- [x] **T90 Best scores of all games** – the home page lists every game with its best score and the player who holds
  it, signed in or not. Adds `GET /api/scores/best`. Docs: 05. Depends: T59, T89. Test: `test:lobby`.
- [x] **T91 A phone that hosts a stream keeps its speed** – the canvas is captured only while a guest or watcher gets
  its video, and a phone draws it no larger than that video (short side 480). Depends: T83. Test: `touch-stream.e2e.ts`.
- [ ] **T45 Server-authoritative live emulation (SLO C)** – one authoritative native MAME per match on
  the server: input aggregation with a fixed input delay + jitter buffer, frame capture + hardware
  encode, and LiveKit WebRTC publish; clients send inputs and watch video, so synchronization is
  absolute regardless of client tab/CPU/network. Reuses the native build and LiveKit (T41). Cost: one
  server sim + video bandwidth per match. Depends: T01, T41, T28, T54 (go decision).

## Ongoing · game intake
- [x] **T51 Onboard a newly-added game (repeatable)** – a runbook + read-only helper for whenever a new
  `roms/<driver>.zip` appears, so publishing never ships a black-screen core (T49), a stale `romHash`, or
  a game wrongly marked solo-only. **Every game in this arcade is meant to be played by 2+ players over
  the network**, so `netplayMode` starts at `"lockstep"` and may only fall back to `"none"` on recorded
  evidence (MAME says `savestate="unsupported"`, or `e2e/save-integrity.e2e.ts` fails).
  `pnpm onboard --list` shows every `roms/*.zip` with no catalogue entry, its sha256 (`romHash`) and
  whether `core/drivers.sh` knows it; `pnpm onboard --check <driver>` reports catalogue/`drivers.sh`
  status and, when a native build exists, runs MAME's own ROM audit (`verifyroms`) plus MAME's
  `savestate` netplay flag (`-listxml`). Full per-game flow:
  (1) `pnpm onboard --list`; (2) add the driver's `SOURCES` to `core/drivers.sh` and
  `core/build-native.sh <driver>`; (3) `pnpm onboard --check <driver>` → expect "set matches the pinned
  commit" and read the recommended netplay mode; (4) add a `packages/web/public/games.json` entry
  (name/title/`romHash`/`supportsSave`/`netplayMode`/`maxPlayers`/`romLicensed`/urls) —
  `supportsSave:true` + `netplayMode:"lockstep"` by default; (5) `core/build-wasm.sh <driver> &&
  core/publish-web.sh <driver>`; (6) **prove netplay**: `e2e/save-integrity.e2e.ts` must report
  `verdict=PASS` (forward == reload) for the driver before it ships as lockstep (twincobr is the
  counter-example: `savestate="unsupported"` and the gate FAILs, so it is `none`); (7) add an input
  fixture `e2e/fixtures/inputs/<driver>.e2e.json` so the two-tab lockstep e2e exercises it, and run
  `WMA_E2E_DRIVERS=<driver> pnpm --filter @wma/e2e test:e2e -g "netplay lockstep"`; (8) optionally
  discover `core/scoremap/<driver>.json` (T47 workflow); (9) `node --test core/test/rom-audit.test.mjs`
  and `pnpm --filter @wma/e2e test:e2e -g boot`; commit. Docs: 02, 03, 05, contracts/scoremap. Depends:
  T49, T46 (save-integrity gate), T47. Helper: `core/onboard-game.mjs`
  (`core/test/onboard-game.test.mjs`).
  Note: onboarded all seven — `commando`, `jackal`, `rygar`, `tankfrce`, `geminij` (split clone;
  `extraRomZips` mounts the parent `gemini.zip`) and `tigerh` (device ROM; `extraRomZips` mounts
  `m68705p5.zip`) as lockstep (ROM + save-integrity OK), plus `gwar` solo-only (MAME omits
  `MACHINE_SUPPORTS_SAVE`). The `extraRomZips` catalogue field (parent set / bios·device ROM mounted
  by name under `-rompath`) is the general fix for clones and MCU-bearing drivers. Netplay reliability
  of the new lockstep drivers is tracked by T53.
- [x] **T53 Cross-peer lockstep is intermittent (reliability, bug)** – the two-tab `e2e/netplay.e2e.ts`
  is flaky even for the reference driver: one run had `gridlee`/`jackal` pass while `commando`/`rygar`/
  `tankfrce`/`gwar` FAILED with repeated `desync` at frames 60/120/180/240, and `raiden` failed once then
  passed on rerun. A direct two-core probe (two pages, identical `core.step` inputs, compare `hash()`)
  gave **non-correlating** results (`gridlee`/`commando` equal, `jackal`/`rygar` diverge), so this is a
  cross-peer **frame-0/arming alignment race** in the delay-lockstep, not a per-driver emulation bug
  (`e2e/save-integrity.e2e.ts` PASSes for every one of them single-instance). Impact: constant
  `stall-escalate` resyncs → stutter, and it does not scale to >2 players. Fix path: a deterministic
  start barrier (all peers pinned to a common frame 0 before the gate opens) and **rollback** (T40);
  re-run the two-tab e2e as the gate. Docs: 03, 04. Depends: T24, T25, T29, T40.
  Scope for the follow-up session: (a) the **frame-0/alignent race** (this task) and (b) **input
  responsiveness**: in delay-based lockstep the felt latency is `inputDelay + RTT` (worse with 3-4
  players), so a gamepad feels laggy — **rollback (T40)** is the fix, not pushing video. Measure with the
  T28 metrics + the two-tab/3-tab e2e after each change.
  Note: the new `e2e/two-core.e2e.ts` probe (opt-in `WMA_TWO_CORE=1`) isolated the root cause: the two
  independent cores are already at `t=0`/`next=0`, but their **boot save buffers differ** before any
  input (rygar: 5 bytes; jackal: 39 bytes, periodic ~45-byte stride), so the divergence is boot-state
  nondeterminism, not an arming/frame-0 race. Two fixes landed: (1) `packages/web/src/core/browser.ts`
  now calls `netplay_enable()` from `onRuntimeInitialized`, before `callMain()` can schedule a stock
  frame; (2) the host pins every peer to its frozen boot bytes by publishing `state.snapshot
  {frame:startFrame}` after `game.start`, which peers load at `startFrame - 1` before opening the gate
  (fail-open after 10 s; no protocol/relay change). Evidence: `WMA_E2E_DRIVERS=gridlee,commando,jackal,
  rygar` lockstep two-tab passed, and the new `e2e/netplay-3p.e2e.ts` (gridlee, 3 tabs) passed.
  (3) Lockstep now caps the schedule lead at one `MAX_FRAMES` (8) redundancy window instead of 256, so
  a peer that starts late or lags can catch up from a recent packet instead of waiting for a resend.
  `test:rollback-budget` passes for gridlee/raiden/commando/jackal, but only gridlee passed the two-tab
  rollback gate and netem could not be run here (needs sudo), so `raiden` remains the only catalogue
  rollback driver. Remaining stutter is not this desync: the e2e metrics show multi-hundred-ms rAF gaps
  while one tab is throttled/occluded, which is T29/T54 territory (delay lockstep still waits for that
  peer; rollback/occlusion detection is the responsiveness fix).
- [x] **T49 follow-up · raiden/raiden2 netplay re-enabled** – the T46 "raiden/raiden2 `Core.save()`
  throws" finding was a downstream symptom of the bad ROMs (T49): MAME never started, so
  `netplay_state_size()` returned 0. With the corrected 0.289 sets, `Core.save()` returns 330 KB / 1.3 MB
  and `e2e/save-integrity.e2e.ts` reports `verdict=PASS` (forward == reload == reload2, loadByteEqual) for
  both, so the catalogue flips them to `supportsSave:true` / `netplayMode:"lockstep"`. Docs: 02, 03.
