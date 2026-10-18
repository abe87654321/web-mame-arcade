# T28 netplay feasibility spike

Decision input for the rollback (T40) and server-authoritative (T45) tracks: how
big is a MAME state, and what does saving/loading/hashing it cost per frame?

- **Native** — `core/spike/native-save-hash.sh <driver>` boots a free driver
  headless, then times `machine:buffer_save()` / `buffer_load()` and checks a
  save → advance → load round-trip restores the same RAM hash
  (`core/spike/save-hash.lua`).
- **WASM** — `pnpm --filter @wma/e2e test:spike` boots the netplay-armed core in
  a page (a room route freezes it at frame 0) and times `Core.save()/load()/hash()`
  (`e2e/spike.e2e.ts`, needs a Dev build and the built core + ROM).

Both use the same driver and MAME commit so the state sizes match. Numbers below
are wall-clock on one dev machine; they are indicative, not a guarantee.

## Results — gridlee

MAME commit `b67e5bc`, core hash `d26f80aa…`.

| Host | State bytes | save ms | load ms | hash ms | round-trip |
| --- | ---: | ---: | ---: | ---: | --- |
| native (`--boot 120 --iters 100`) | 1 848 286 | 1.13 | 0.38 | — | PASS |
| WASM (`--iters 50`) | 1 848 286 | 4.85 | 1.79 | 9.32 | PASS |

- Native `hash` is not comparable: MAME's Lua API exposes only `buffer_save/load`,
  not the patched `netplay_hash()`; the Lua reference fold used for the equality
  check (~20 ms over 1.8 MB byte-by-byte) is not the engine's C CRC32.
- WASM `hash` is the engine `netplay_hash()` (CRC32 over the full save buffer).

## Read for the roadmap

- **State size ≈ 1.8 MB** for gridlee — a rollback ring of 8 frames is ~15 MB per
  peer, and grows with each driver.
- **WASM save ≈ 4.9 ms/frame**, load ≈ 1.8 ms, hash ≈ 9.3 ms. A rollback frame
  must fit save + re-sim of the missed frames + occasional hash in the ~16 ms
  budget; at ~5 ms just to snapshot, T40 rollback is tight on this build.
- **Server-authoritative (T45) needs memory, not per-frame snapshots**: the
  native save/load cost is small (sub-millisecond to ~1 ms) and off the client,
  which is consistent with running one authoritative instance per match.
- Every driver must be measured; gridlee is the smallest free case, not the worst.

## Save-integrity check (WASM)

`e2e/save-integrity.e2e.ts` answers a question the cost spike above does not:
**is the save state complete enough to netplay?** MAME only promises that for
drivers flagged `MACHINE_SUPPORTS_SAVE` (`gamedrv.h:76`), and netplay's desync
recovery, viewer late-join snapshots and replay all depend on a save that reloads
into a machine which continues identically (docs/00, docs/03).

The T28 round-trip (`save-hash.lua`, `spike.e2e.ts`) only hashes *right after* a
load, so a save that silently dropped device state still passes it. This spec
replays the future twice on the **real netplay seam** (`Core.save`/`Core.load` →
`netplay_save_state`/`netplay_set_frame`) and compares the engine CRC32 at the
same frame: step to `boot`, `save()`; step `span` frames (forward hash);
`load(snapshot, boot-1)`; step the *same* frames with the *same* inputs (reload
hash). `PASS` iff the two match.

```sh
pnpm --filter @wma/e2e test:e2e        # needs built cores + ROMs; not in CI
```

The spec is a **diagnostic**: it asserts only harness self-consistency (the core
does not move without an explicit step; two reloads agree) and *reports* the
`forward == reload` verdict per driver in a `SAVE-INTEGRITY <driver> ...` line.
Flip that report into an assertion once the recovery path is trusted, to make it a
regression gate.

| Driver | MACHINE_SUPPORTS_SAVE | core.save() | forward == reload | verdict |
| --- | --- | --- | --- | --- |
| gridlee | yes | yes | **no** | FAIL |
| twinbee | yes | yes | **no** | FAIL |
| raiden | yes | **throws** ("does not support save states") | — | NO_SAVE |
| raiden2 | yes | **throws** ("does not support save states") | — | NO_SAVE |
| twincobr | no | yes | no | FAIL |

(The `forward == reload` column is the original pre-fix baseline; the root causes and fixes
are in the sections below.)

### Finding (2026-10, MAME `b67e5bc`) — tracked as T46

Every driver that exposes a save buffer reloads it **consistently** (`reload ==
reload2`, and no background stepping) but the reloaded machine does **not**
reproduce the uninterrupted future one frame later (`forward != reload` at
`--span 1`), **even with all-zero inputs** (`WMA_SI_MASK=0`): not an input/edge
artifact. Worse, the load does not even re-hash to the saved value
(`afterLoad != atSave`). It is not a harness artifact — it uses the real
`Core.save`/`Core.load` (`netplay_save_state`/`netplay_set_frame`) and the exact
frame convention `match.ts:669` uses for `state.snapshot` recovery (save at
`lockstep.frame() - 1`, load that frame, resume `+1`). Further anomalies:

- **raiden / raiden2**: their WASM cores have no save buffer (`Core.save()`
  throws) even though the drivers are flagged `MACHINE_SUPPORTS_SAVE` in MAME.
- **twinbee**: `core.save()` returns ~18.9 MB (a full GX400 state) but still fails
  the continuation.

This puts the premise of T25 desync recovery, T31 viewer late-join snapshots and
T35 replay in doubt. Root cause is under investigation in **T46**
(`docs/tasks/T46-save-load-continuation.md`); likely candidates are the
`scheduler` presave/postload timer re-ordering, the scheduler clock after load,
and the unsaved ioport live state.

### Root cause and fix (2026-10, MAME `b67e5bc`, T46)

The bug is in MAME's scheduler, and reproduces **natively** (no netplay involved):
`core/spike/native-save-continuation.sh <driver>` boots a native binary headless
and checks save → advance → load → advance on MAME's own
`buffer_save`/`buffer_load`.

- RAM is restored **exactly** by `buffer_load` (`SI_RAM_AFTER_LOAD_EQ_SAVE=true`),
  yet the very next frame diverges (`forward != reload` at `--span 1`) and it
  accumulates. So the fault is non-RAM state that drives the first timeslice.
- The save/load byte diff (mapped to save entries with the `WMA_SI_ENTRY` log,
  patch `0005-save-debug.patch`) lands exactly on `timer/…/m_index` — timer
  canonicalisation, not the cause of the behavioural split (normalising the
  disabled-but-active `screen_device::vblank_begin` out of the list at presave
  does not fix it).
- The decisive evidence is the scheduler clock (`WMA_SI_PRESAVE_CLOCK` /
  `WMA_SI_POSTLOAD_CLOCK`, patch `0006-schedule-debug.patch`): at save
  `time() == m_basetime` (2.2752 s), but **after `buffer_load` `time()` returns
  4.5504 s** while `m_basetime` restored to 2.2752 s. `device_scheduler::time()`
  returns the cached `m_callback_timer_expire_time` while a timer callback is
  running; that cache is **not in the save buffer**. Saving/loading from inside a
  callback (a Lua/plugin frame notifier, or netplay's frame gate) therefore leaves
  `time()` a full frame ahead of the restored machine, and every device that
  schedules relative to `time()` runs off the restored timeline.

**Fix** (`0007-schedule-clock.patch`, `device_scheduler::postload`): re-base the
callback-time cache on the restored base time —

```cpp
if (m_callback_timer != nullptr)
    m_callback_timer_expire_time = m_basetime;
```

With the fix, the native continuation passes (`SI_DET=PASS`) for gridlee at
`--span 1/60/120/240` and `--boot 120/300`, and the T02 determinism spike and T28
native round-trip still pass.

### Second fix: the Lua resume timer broke load hashing (0009)

The native and browser paths are not the same seam. In the browser the e2e drives
`Core.save`/`load`/`step` from JS, so the load is **not** inside a timer callback and the
clock bug above does not apply (instrumenting `netplay_hash` confirmed `time()` is restored
exactly, `afterLoad == atSave`).

That path had a second, real bug: `lua_engine::on_machine_postload()` unconditionally
called `m_timer->reset()`, changing the Lua resume timer's saved bytes
(`m_enabled`/`m_start`) on every load. `netplay_hash()` hashes the whole save buffer, so a
peer that recovered via `state.snapshot` did not hash to the state it was saved from and
would report a **false desync** on every recovery. `0009-lua-engine-postload.patch` only
re-arms the timer when there are waiting tasks. After it, `loadByteEqual=true` /
`loadDiffCount=0` (round-trip byte-exact) and continuation passes for zero input,
joystick/buttons and START; native is byte-exact for the whole buffer
(`SI_SNAP_FORWARD_DIFF_COUNT=0` at every boot/span tried).

### Third fix: the unsaved ioport live state (field + port)

The browser seam still diverged for gridlee once COIN was in the input (~11-21 bytes: CPU
PC + watchdog timer); per-bit bisection showed zero/joystick-buttons/START passed, COIN
(wire bit 11) failed. The cause is that MAME's save buffer does not include the ioport live
state that seeds switch edges / impulses:

- each bound `ioport_field`'s externally-set value and live state
  (`last`/`impulse`/`toggle`/`value`/`joydir`/`lockout`), and
- each port's cached `m_live->digital`, which `ioport_port::read()` returns and which is
  only recomputed once per frame (`ioport_port::frame_update`).

`netplay_save_state`/`load_state` now append and restore both (see
`core/patches/netplay/netplay.cpp`; `netplay_debug_state` dumps the field live state for
diagnosis). After the fix `e2e/save-integrity.e2e.ts` reports `forward == reload`
(`fwdReloadDiffCount=0`) for gridlee and twinbee across zero / joystick-buttons / START /
COIN inputs and every boot/span tried; native stays byte-exact.

(Twinbee's T29 golden is not recorded: the golden harness itself is intermittently
nondeterministic for twinbee even though its `atSave` state is stable across runs — a
separate harness/boot-race issue, tracked outside T46.)

**raiden / raiden2** (`Core.save()` throws with an empty save buffer) is a
separate, still-open anomaly; they are catalogued `supportsSave:false` /
`netplayMode:"none"` until then.

## T40 rollback budget probe

`e2e/rollback-budget.e2e.ts` boots each catalogue driver's frozen netplay core and measures
`save()`, `step()` and `load()` on the WASM build, plus a presentation-suppressed step (rollback
still draws the re-simulated frame because screen state is saved/hashed, but skips OSD presentation
until catch-up finishes). Replay is incremental (one already-shown frame per animation tick), so the
gate is the steady tick cost `saveMs + min(stepMs, silentStepMs) ≤ 16 ms`; the correctable window is
then `rollbackWindow`. A driver without a fitting tick stays `lockstep`.

```sh
pnpm --filter @wma/e2e test:rollback-budget   # needs built cores + ROMs
```

Each run prints one line per driver:

```text
ROLLBACK-BUDGET {"driver":"gridlee","bytes":...,"saveMs":...,"loadMs":...,
                 "stepMs":...,"silentStepMs":...,"tickMs":...,"correction8Ms":...,
                 "suggestedWindow":...,"verdict":"PASS|FAIL"}
```

`tickMs` is the steady cost of one normal (or one corrected) frame; `correction8Ms` is the wall
time an 8-frame catch-up needs (spread over up to 8 ticks). The probe is machine-specific (JIT,
CPU, browser); record the table for the machine that produced the enabled catalogue entries.

### Result (2026-10, headless Chromium + SwiftShader, incremental replay)

Warmed with 60 frames before measuring. `tickMs = saveMs + min(step, silentStep)` is the steady
per-tick cost; the gate is `tickMs ≤ 16 ms`. Even the emulated frame alone costs 10-22 ms in this
environment, so only the drivers just under the line pass and the rest stay `lockstep`.

| Driver | State bytes | save ms | step ms | silent step ms | tick ms | verdict | mode |
| --- | ---: | ---: | ---: | ---: | ---: | --- | --- |
| gridlee | 1 848 362 | 2.52 | 13.30 | 15.97 | 15.81 | PASS* | lockstep |
| twinbee | 18 917 002 | 26.48 | 15.27 | 15.09 | 41.57 | FAIL | lockstep |
| raiden | 330 511 | 1.08 | 14.65 | 15.87 | 15.73 | PASS | rollback |
| raiden2 | 1 284 471 | 2.16 | 21.24 | 43.78 | 23.41 | FAIL | lockstep |
| twincobr | 292 905 | 1.08 | 15.98 | 44.51 | 17.06 | FAIL | none |
| commando | 4 081 958 | 5.22 | 10.32 | 15.72 | 15.54 | PASS* | lockstep |
| jackal | 494 255 | 1.03 | 14.62 | 15.78 | 15.65 | PASS* | lockstep |
| rygar | 1 862 400 | 2.74 | 12.95 | 15.94 | 15.68 | PASS* | lockstep |
| tankfrce | 14 514 719 | 16.75 | 15.42 | 14.90 | 31.65 | FAIL | lockstep |
| gwar | 489 407 | 4.37 | 17.86 | 15.70 | 20.07 | FAIL | none |
| geminij | 1 798 400 | 2.38 | 13.44 | 15.93 | 15.81 | PASS* | lockstep |
| tigerh | 4 549 752 | 5.98 | 16.66 | 16.42 | 22.40 | FAIL | lockstep |

The PASS margins are tight on this headless/SwiftShader machine; the local over-load meter degrades
a match to wait-only if a tick costs more than 20 ms for a second. Re-run the probe on the target
hardware before widening the enabled set.

\* Fits the CPU budget but failed the two-tab gate (geminij/commando without netem or under
`tc netem "100ms 1%"`; gridlee/jackal/rygar under netem), so they stay `lockstep` until T53's
start/arming race is fixed. The enabled set after the netem gate is **raiden**.

## T54 profiling

Where a netplay tick spends its budget, measured for the three T54 drivers:
`rygar` and `commando` (lockstep) and `raiden` (rollback). Numbers are
wall-clock on the same headless Chromium + SwiftShader dev machine as the T40
probe; they are indicative, not a guarantee.

### Reproduce

```sh
# Per-driver steady tick: save/load/step/silent-step/hash/allocation.
pnpm --filter @wma/e2e test:rollback-budget

# Live two-client split (visible run, then background run).
WMA_E2E_DRIVERS=rygar,commando,raiden pnpm --filter @wma/e2e test:perf
WMA_E2E_DRIVERS=rygar,commando,raiden WMA_PERF_OCCLUDE=1 pnpm --filter @wma/e2e test:perf
```

The live probe waits for 60 frames, resets the meter (JIT warm-up), then
samples at least 30 **active** ticks (ticks that actually stepped a frame).
`WMA_PERF_WARMUP_FRAMES` and `WMA_PERF_ACTIVE_SAMPLES` override those counts.
A full 60 Hz run needs a machine that is not headless/SwiftShader; the FPS
column below shows what this environment actually reached.

### Per-driver tick cost

One `test:rollback-budget` run (20 iterations, 60-frame warm-up):

| Driver | Mode | State bytes | save ms | load ms | hash ms | alloc ms* | step ms | silent step ms | tick ms | verdict |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| raiden | rollback | 330 511 | 1.23 | 0.85 | 0.94 | 0.01 | 13.15 | 15.86 | 14.38 | PASS |
| raiden2 | lockstep | 1 284 471 | 1.95 | 1.16 | 1.51 | 0.03 | 13.28 | 17.06 | 15.23 | PASS |
| commando | lockstep | 4 081 958 | 5.04 | 2.12 | 3.94 | 0.55 | 15.30 | 15.79 | 20.34 | FAIL |
| rygar | lockstep | 1 862 400 | 2.89 | 1.07 | 2.09 | 0.04 | 10.62 | 15.95 | 13.51 | PASS |

\* `allocMs` is a JS `new Uint8Array(bytes)` proxy, not MAME's `_malloc`; it
bounds the allocation part a reusable save buffer could remove. It is
0.01–0.55 ms, far below `saveMs`, so buffer reuse is not a meaningful T54
lever.

`presentMs = step - silent step` is **not** reported: on this build the silent
step is not consistently cheaper (the driver still draws; only OSD
presentation is suppressed), so the differential is noise. The live tick's
`step` column therefore includes presentation.

### Live two-client split

`WMA_E2E_DRIVERS=rygar,commando,raiden pnpm --filter @wma/e2e test:perf`
(steady state, active ticks only):

| Driver | Client | active tick ms | step ms | save ms | send ms | outside core ms | outside % | fps | longest gap ms |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| rygar | P1 | 19.9 | 18.0 | 0.1 | 0.3 | 1.9 | 9.6 | 8.2 | 264 |
| rygar | P2 | 20.1 | 19.9 | 0.0 | 0.3 | 0.2 | 0.9 | 9.7 | 194 |
| commando | P1 | 11.2 | 8.6 | 0.4 | 0.4 | 2.6 | 23.4 | 9.8 | 990 |
| commando | P2 | 13.4 | 12.9 | 0.0 | 0.7 | 0.6 | 4.4 | 10.4 | 369 |
| raiden | P1 | 21.0 | 16.6 | 3.3 | 0.3 | 4.4 | 20.8 | 7.7 | 235 |
| raiden | P2 | 13.3 | 10.7 | 2.2 | 0.2 | 2.6 | 19.6 | 10.0 | 169 |

`outside core` = active tick − `core.step`; it includes save/hash/send,
DEV overlay work, browser scheduling and GC. Median across clients is ~1.9 ms
(range 0.2–4.4 ms). The WASM step (8.6–19.9 ms) dominates.

### Background / occlusion attempt

`WMA_PERF_OCCLUDE=1` brings one page to the front and leaves the other in the
background. In headless Chromium **both pages still report
`visibilityState: "visible"`**, so this run is not proof of OS-window
occlusion:

| Driver | Client | active tick ms | step ms | save ms | outside core ms | fps | longest gap ms |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| rygar | P1 | 30.7 | 30.5 | 0.0 | 0.3 | 10.7 | 406 |
| rygar | P2 | 23.4 | 20.2 | 0.4 | 3.2 | 14.0 | 700 |
| commando | P1 | 13.2 | 4.1 | 0.4 | 9.1 | 9.2 | 997 |
| commando | P2 | 9.1 | 8.6 | 0.0 | 0.5 | 7.3 | 164 |
| raiden | P1 | 16.2 | 13.0 | 2.6 | 3.1 | 9.1 | 191 |
| raiden | P2 | 32.2 | 26.1 | 5.0 | 6.1 | 6.3 | 461 |

The commando P1 9.1 ms outside-core sample is the only one above the 5–8 ms
trigger; it is not reproduced on P2 (0.5 ms), so it is treated as a scheduling
hitch, not steady main-thread contention. A manual two-window run on real
hardware is still the authoritative occlusion check (see the T54 memo).

### Dual-path input telemetry

`lostAfterBoth` stayed **0** in every run. The per-path gap counters are
estimates and differ by path (`rygar`/`commando`: p2p 0–3, relay 6–17;
`raiden` P2 under the background run: relay 42). `received` grows quickly and
`duplicates` are large (the packet repeats 8 frames), which is expected. The
ack RTT is explicitly labelled `rtt(ack)` in the overlay and is informational
only; in one run it showed 763 ms while the real localhost RTT was near zero.

### Manual real-window check (2026-10-18)

Not headless: one 144 Hz Chromium window, `raiden` (rollback) in a netplay
room. The solo run has no peers. The two-player run uses **two separate
machines**, not two pages on one PC. The P2 dump for the two-player run was not
captured, so only P1 is shown.

| Scenario | Client | active samples | active tick ms | step work ms* | save ms | outside core ms | fps | longest gap ms | notes |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| solo (no peers) | P1 | 2 525 | 15.36 | 14.51 | 0.66 | 0.85 (5.5%) | 58.6 | 363 | normal feel |
| two players, two machines | P1 | 1 102 | 26.72 | 25.00 | 1.43 | 1.71 (6.4%) | 56.5 | 1 689 | `stall-escalate` at frames 2025 and 2290 |

\* `activeParts.step` is the **sum of every `core.step` call divided by active
ticks**, not the duration of one step. The per-driver probe measures a single
step at ~13 ms for raiden (see the T40 budget table above), so a 25 ms mean
means some active ticks stepped more than once (catch-up burst) and/or ran a
rollback re-simulation. It is not evidence that one step doubled.

- Solo fits the 60 Hz budget (15.4 ms active tick) and the user reported a
  normal feel.
- With two players on two machines, the active tick rises to 26.7 ms while
  everything outside `core.step` stays at **1.7 ms**. The extra work is inside
  `core.step`: more than one step per tick (catch-up), plus rollback
  re-simulation where applicable. This is a pacing problem, not JS /
  main-thread overhead.
- The 1 689 ms `max tick` is the same event as the longest rAF gap and lines up
  with `stall-escalate`: the host published a recovery snapshot and the peer
  reloaded it. It is not a normal frame and should not be averaged into the
  steady tick.
- `relayGaps: 401` with `lostAfterBoth: 0` is the per-path metric working as
  intended: a gap on the relay path was filled by P2P. `rtt(ack) = 1897 ms` is
  informational only and is not a network RTT.
- The P2 dump is still needed to tell which side is waiting and whether both
  peers show the same active-tick inflation. A step-call count per tick would
  confirm the catch-up-burst hypothesis directly; that is T55 instrumentation,
  not a T54 change.

This does not change the T54 decision: the removable main-thread share is still
<2 ms, and the two-machine result is a real pacing/catch-up signal rather than
the same-PC CPU-contention artifact we originally suspected. It does mean the
next pacing work should target delayed-input bursts and rollback catch-up, and
must be measured on the two-machine setup.
