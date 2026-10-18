# T54 · Netplay performance strategy (decision spike)

**Status:** proposed / decision pending. No production implementation is in scope until a go/no-go
decision is recorded at the bottom of this document.

**Goal:** understand where a netplay tick spends its budget, then decide whether to invest in

- **Option 3** — move emulation/rendering/audio off the browser main thread
  (Web Worker + OffscreenCanvas + AudioWorklet), or
- **Option 4** — server-authoritative native emulation + video (T45), or
- neither: keep the current client-side lockstep/rollback and spend effort on cheaper
  optimizations and T29-style visibility handling.

This task exists so the decision is made from measurements and product needs, not from the
frustration of one bad match.

---

## Context (measured before this task)

T40 rollback is implemented and enabled only for `raiden`. On the headless/SwiftShader dev
machine (`pnpm --filter @wma/e2e test:rollback-budget`, warmed):

| Driver | WASM `core.step` | rollback tick (`save + step`) | 60 Hz budget |
| --- | ---: | ---: | ---: |
| commando | 10.3 ms | 15.5 ms | 16.7 ms |
| gridlee | 13.3 ms | 15.8 ms | 16.7 ms |
| raiden | 14.6 ms | 15.7 ms | 16.7 ms |

The over-load meter has seen ticks above 20 ms in the real browser/e2e environment, which means
roughly **3–6 ms of the tick is outside `core.step`** (save, hash, send, OSD/JS, browser scheduling).
That number is the entire ceiling for Option 3: moving work off the main thread can recover it, but
cannot make a 14 ms emulated frame cheaper.

T53 (start/arming race + boot-state barrier) is **fixed**: peers now start from the host's frozen
boot state, so the two-tab and three-tab gates agree on every hash. gridlee/jackal/rygar/commando
still run lockstep because of the rollback budget/netem gates, not the start race. T54 must not be
used as a reason to ignore any *new* desync evidence.

---

## Field report from the T53 stutter check (input for Phase A)

T53 fixed the start/desync bug, but a real-match stutter remained. The T53 session deliberately did
**not** try to fix it; this is the handoff evidence for T54.

**Reproduction**

- Two Chromium windows **side by side and visible**, localhost relay + Vite dev server.
- `rygar`, two players, after the T53 start barrier was in place (hashes agreed, no `desync`).
- Compared with native MAME on the same machine, the browser match stutters **visibly**.
- The stutter type (freeze/wait vs rewind/catch-up) was not classified yet.

**DEV overlay observed**

| Client | `lost` | packets | ratio | notes |
| --- | ---: | ---: | ---: | --- |
| P1 | 267 | 62,349 | ~0.43% | relay/P2P counts differ from P2 |
| P2 | 903 | 45,891 | ~1.97% | relay/P2P counts differ from P1 |

- Both overlays showed **RTT/jitter**, but the user could not find an rAF/FPS number (the overlay
  does not expose one yet).
- `lost` is a gap estimate over the packet `firstFrame` series. Because the same packet arrives over
  **both** P2P and relay, the current metric mixes two paths into one series and can **overstate**
  real input loss (a gap on one path may already be filled by the other).
- In lockstep, `ack_frame` is currently informational (the sender's own current frame), so the
  overlay's RTT is **not** a trustworthy network RTT. Do not use it as a T54 baseline without fixing
  the metric.

**What Phase A must add before deciding**

1. A real FPS/rAF meter per client (e.g. count `requestAnimationFrame` over 1 s, and record the
   longest gap), so "visible-but-slow" vs "hidden/occluded" is measured, not guessed.
2. Per-path packet metrics (P2P and relay separately) with duplicate suppression, so `lost` means
   *frames still missing after both paths*, not "one path skipped a packet".
3. A per-tick budget split (`core.step`, save/hash, send, present/OSD, JS/GC) on a real visible tab,
   not only the headless probe.
4. Whether Chrome is throttling an occluded-but-not-`document.hidden` window (T29 only reacts to
   `visibilitychange`; a window behind another can still be throttled without firing it).

**Working hypotheses (not conclusions)**

- Delay-lockstep waiting for one slower peer, amplified by a throttled/occluded window.
- Dual-path packet gaps or reordering making the lockstep wait longer than the network warrants.
- Main-thread contention (`core.step` 10–15 ms + save/send/present) leaving too little slack for
  the 60 Hz tick on a visible tab.

These map directly to Phase A/B and to the T45-vs-Worker decision; none of them is proven yet.

---

## Option 3 — Worker / OffscreenCanvas / AudioWorklet

### What it would change

- Move the WASM MAME instance, the netplay loop, rollback ring, rendering (`OffscreenCanvas`), and
  audio (`AudioWorklet`) into a Worker.
- Keep input sampling and `RTCPeerConnection` on the main thread (WebRTC is not available in Workers);
  `WebSocket` can move.
- Use `SharedArrayBuffer` for input rings if useful (COOP/COEP is already configured).

### Expected benefit

- Removes UI/paint/GC/WebRTC/JS contention from the emulation tick.
- Smoother audio, fewer rAF hitches, fewer false "slow" rollback degradations.

### What it does **not** fix

- The 10–15 ms WASM emulation cost stays.
- Rollback still needs one extra frame of simulation per corrected frame.
- It does not improve network RTT, packet loss, or T53's boot race.
- It does not help weak CPUs enough to unlock many more rollback drivers.

### Cost

- **Engineering:** 4–8 person-weeks for an MVP, high risk.
  - Emscripten + SDL3 + bgfx + OffscreenCanvas integration;
  - audio path rewrite;
  - moving input/scheduling/rollback across a thread boundary without new timing races;
  - re-running the golden replay, save-integrity, two-tab and netem gates.
- **Infrastructure:** ~zero.
- **Ongoing:** more complex debugging, browser-specific behavior, larger tab memory (worker + WASM).
- **Opportunity cost:** those weeks cannot be spent on T53, onboarding, or a T45 pilot.

### When it becomes worth it

Only if the T54 profiling report shows **non-core tick overhead > 5–8 ms** and that overhead is
removed by isolation. If the gap is 2–3 ms, do cheaper optimizations instead:

- `-O3` / LTO / build flags;
- remove per-tick allocations (`save()` copies, packet buffers);
- reduce hash cost or move it off the hot path;
- simplify rendering/overlay work.

**Default recommendation:** do not do Option 3 first.

---

## Option 4 — Server-authoritative native MAME + video (T45)

### What it would change

One native MAME process per match on a server:

```text
clients → input aggregation (fixed D + jitter buffer) → authoritative native MAME
        → frame capture → hardware encode → LiveKit/WebRTC → clients
```

Clients send inputs and watch video. Client CPU, tab visibility, browser/GPU differences, and
rollback correctness stop mattering.

### Expected benefit

- Absolute sync: no desync, no rollback, no slow-client stalling.
- Works on weak clients, phones, hidden tabs.
- Works for drivers without save states (twincobr, gwar, …).
- Spectators and replays can reuse the same authority/log.
- Strong anti-cheat: state never leaves the server.

### What it does **not** fix

- Network latency. Felt latency becomes roughly
  `input uplink + jitter buffer + encode + video downlink + decode`, i.e. `RTT + 40–100 ms`.
- Cost: it adds one server simulation and one video stream per player.

### Latency estimates (order of magnitude)

| Scenario | RTT | Expected feel |
| --- | ---: | ---: |
| Same city/region | 10–30 ms | ~50–130 ms |
| Cross-region | 80–120 ms | ~120–220 ms |
| Cross-continent | 200 ms+ | ~240 ms+ |

For comparison, P2P rollback with `inputDelay = 2` is ~33 ms plus corrections. **Rollback wins on
latency for good, nearby clients; server-authoritative wins on consistency and weak clients.**

### Cost

- **Engineering:** 6–10 person-weeks for an MVP:
  - headless native MAME rendering/capture (EGL/OSMesa or Xvfb);
  - H.264/VP9 hardware encode (NVENC/QSV/VA-API);
  - input aggregation and room→process orchestration;
  - LiveKit publish (T41 already exists for client-side A/V);
  - crash recovery, monitoring, regional deployment.
- **Infrastructure (rough, 100 concurrent video endpoints, 720p60 @ 2.5 Mbps):**
  - ~250 Mbps sustained egress; ~2.7 TB/day at full load;
  - ~13 GPUs at 8 concurrent encodes/GPU (model-dependent);
  - cloud GPU at ~$1/hour: ~$9–10k/month at 24/7 full load; ~$2k/month at 20% average use;
  - bandwidth/egress can dominate on cloud; self-hosting is cheaper but still needs capacity.
- **Operations:** per-match process supervision, regional latency, GPU availability, capacity planning.

Numbers are indicative; the T54 report must record the assumptions.

### When it becomes worth it

- Ranked/competitive play or leaderboard integrity is the product priority.
- Cross-region play, weak devices, or drivers without save states matter.
- The cost per concurrent match is acceptable for the target mode.

**Default recommendation:** run T45 as a small pilot (one game, one region, hardware encode) before
making it the default for all games.

---

## Decision matrix

| Dimension | Option 3 Worker | Option 4 T45 |
| --- | --- | --- |
| Fixes main-thread jank | yes | yes |
| Fixes WASM frame cost | no | yes (native is much faster) |
| Absolute sync | no | yes |
| Input latency | D + network (rollback can be 2 frames) | RTT + 40–100 ms |
| Weak clients | still limited by WASM | yes |
| Engineering | 4–8 person-weeks, high risk | 6–10 person-weeks + ops |
| Infra cost | ~0 | per-match GPU/bandwidth |
| Client requirement | modern OffscreenCanvas/Worker | video decode only |
| Best for | casual 2-player, decent PCs | ranked, cross-region, weak devices |

These are not mutually exclusive: T45 replaces the client simulation for the matches it covers;
Option 3 only improves the P2P path.

---

## Plan for this task (timeboxed, no production changes)

### Phase A — profiling (2–3 days)

Extend the existing probe/e2e instrumentation (no protocol or game changes) to report per-tick:

- `core.step` time;
- `save()` time and bytes;
- hash time (every 60 frames, amortised);
- packet build/send time;
- OSD/present time;
- remaining JS/browser time;
- GC/allocation counts (Chrome DevTools or a dev-only counter).

Deliverable: a `## T54 profiling` section in `core/spike/README.md` with per-driver numbers and the
fraction of the tick spent outside `core.step`.

### Phase B — cheap optimizations assessment (2–4 days)

Measure, on one driver, whether these move the budget enough:

- `-O3` / LTO build;
- avoiding synchronous `save()` copies (if the API allows a reusable buffer);
- reducing per-tick allocations;
- simplifying overlays/rendering.

Deliverable: expected gain in ms/tick and whether it unlocks more `rollbackWindow` drivers.

### Phase C — decision memo (1 day)

Record in this file and in `docs/08-roadmap-risks.md`:

- measured overhead split;
- projected benefit/cost of Option 3;
- T45 pilot cost/latency estimate for the target region(s);
- **go/no-go** for each option and the trigger to revisit.

### Acceptance for T54

- Profiling report committed (numbers reproducible with a documented command).
- Explicit go/no-go decision with rationale and cost assumptions.
- No production code, protocol, catalogue, or core changes in this task.
- If a follow-up is chosen, a separate task/plan is created (Worker spike or T45 pilot).

---

## Decision triggers (use these instead of re-litigating)

- **Option 3 only if:** non-core tick overhead > 5–8 ms, profiling confirms it is main-thread
  contention, and cheap optimizations have already been tried.
- **T45 pilot if:** ranked/competitive/cross-region/weak-device support is required, or a driver
  cannot be made netplay-safe client-side.
- **Neither if:** the target is same-region casual play, raiden-class rollback is acceptable, and
  the T53 field report shows the remaining stutter is cheap to remove (visibility/pacing/metrics).
  In that case keep lockstep/rollback and fix the cheap items first; revisit after T53 (now done).

---

## T54 result (2026-10-18)

Measured with `core/spike/README.md` → `## T54 profiling` on the local headless
Chromium + SwiftShader machine. The probe reached only 6–14 fps, so the numbers
are a conservative dev-machine sample; the manual two-window run remains the
authoritative real-window check.

### Measured overhead split

- `core.step` dominates an active tick: **8.6–19.9 ms** for
  `rygar`/`commando`/`raiden` in the live two-client run.
- Outside `core.step` (save/hash/send + JS/browser/GC): **0.2–4.4 ms** in the
  visible runs, median ~**1.9 ms**. The single 9.1 ms sample in the
  background-attempt run was not reproduced on the other client (0.5 ms).
- Rollback's per-tick `save()` is **1.2–5.0 ms** and the every-60-frames hash is
  **0.9–3.9 ms** (amortised <0.07 ms/frame). A JS allocation proxy was
  0.01–0.55 ms, so a reusable save buffer would recover less than 1 ms.
- Build flags are not a lever: `mame/makefile` already defaults
  `OPTIMIZE=3`, and there is no supported LTO switch without editing `mame/`.

### Go/no-go

| Option | Decision | Rationale / trigger to revisit |
| --- | --- | --- |
| **Option 3 — Worker / OffscreenCanvas / AudioWorklet** | **NO-GO now** | The removable non-core share is below the 5–8 ms trigger on this machine (median ~1.9 ms), and Worker isolation cannot make the 8.6–19.9 ms WASM step cheaper. Revisit if a real visible 60 Hz run shows >5–8 ms outside `core.step` **and** Phase B confirms it is main-thread contention. |
| **Option 4 — T45 server-authoritative native MAME + video** | **NO-GO as the default; keep as a pilot option** | Client-side cost is acceptable for same-region casual play, and no driver in this set requires it. Trigger: ranked/competitive integrity, cross-region play, weak clients, or a driver that cannot be made netplay-safe client-side. Latency assumption stays `RTT + 40–100 ms`; cost stays one server sim + video stream per player (prior estimate: ~2.7 TB/day at 100 × 720p60 @ 2.5 Mbps, ~13 GPUs at 8 encodes/GPU). |
| **Neither — keep lockstep/rollback and fix cheap items** | **Selected** | The measured tick is dominated by emulation, not main-thread overhead. Continue T29-style visibility/pacing work and the T28/T54 metrics. Revisit at the triggers above. |

A first manual real-window check is recorded in `core/spike/README.md`. On a
144 Hz monitor with `raiden` (rollback): solo was normal at a 15.4 ms active
tick and 0.85 ms outside `core.step`; two players on **two separate machines**
raised the active tick to 26.7 ms while outside-core stayed at 1.7 ms and
produced a `stall-escalate` recovery (1 689 ms max tick). `activeParts.step` is
step work per active tick, not one step: the single-step probe is ~13 ms, so the
25 ms mean indicates catch-up bursts (more than one step in some ticks) and/or
rollback re-simulation, not JS isolation. This confirms the decision: the
removable main-thread share is still <2 ms. A P2 dump is still needed to see
which side waits and whether both peers inflate; neither is expected to change
the no-go for Option 3, but the two-machine result is a real pacing/catch-up
signal for the follow-up work. If a two-machine run contradicts the ~2 ms
outside-core result, reopen this decision before starting either implementation.

## Non-goals

- Implementing Worker/OffscreenCanvas in this task.
- Implementing T45 in this task (T45 is the existing implementation task; T54 only decides whether
  and how to fund it).
- Changing netplay protocol, relay, verifier, catalogue or core builds.
- Promising "zero latency": physics and video encoding impose a floor.
