# 03 · Netplay protocol

Start with delay-based lockstep; add rollback per game once stable.

## Transport
- WebRTC data channels, unreliable + unordered, peer-to-peer. Signalling via the relay WS. coturn for strict NAT.
- Every input packet is also sent to the relay (feeds viewers + verifier).
- Wire format: see `contracts/input-packet.md`. Each packet repeats the last 8 frames of input.

## Signalling and negotiation (pinned in T23)
- `room.state` carries `self`, the recipient's own player slot (null for viewers), so every
  client knows its role in each pair.
- Full mesh: one `RTCPeerConnection` per pair of player slots. For a pair the **lower slot
  initiates** — it creates the data channel with `{ ordered: false, maxRetransmits: 0 }` and
  offers; the higher slot answers. Exactly one offerer per pair, so there is no glare.
- SDP and ICE cross the relay as `rtc.signal`; the relay stamps `from` (the sender's slot) on the
  forwarded message and the receiver routes it to the peer for that slot. Trickle ICE: candidates
  go out as gathered, and a peer buffers remote candidates until it has set the remote description.
- ICE servers are configured in the browser (`VITE_STUN_URL`, `VITE_TURN_URL`,
  `VITE_TURN_USERNAME`, `VITE_TURN_CREDENTIAL`). coturn runs from `deploy/docker-compose.yml`
  with `use-auth-secret`; the API mints short-lived TURN credentials (T34).

## Start
- A netplay (`task lockstep`) core is **frozen at boot**: the loader calls `netplay_enable()` from
  `onRuntimeInitialized`, before MAME's generated glue runs `callMain()`. The native hook records the
  request when no machine exists yet and activates on the first main-loop tick, so MAME never
  free-runs a stock frame before the lockstep owns the clock (fixed in T53; arming after
  `loadCoreBundle()` resolved was too late on a slow/throttled tab).
- Starting is **manual**: the lowest-slot host clicks "Start game" in the lobby once every peer's data
  channel is open, then sends `game.start {startFrame, inputDelay}`. A lone player may start too, which
  plays solo under the lockstep. This avoids the first player entering a room locking out later joiners.
- **Deterministic start barrier (T53).** The boot save buffer is not guaranteed to be bit-identical
  across two independently constructed core instances (observed on rygar/jackal even with
  `t=0`/`next=0`), so "everyone booted the same ROM" is not enough for the cross-peer hash. The host
  saves its frozen boot state before sending `game.start` and, once the relay has fanned the start
  out, publishes it as `state.snapshot {frame: startFrame}` (the existing T25 message, no wire change).
  Every other peer waits for that blob, `core.load(bytes, startFrame - 1)` and only then opens the
  gate; the host starts immediately. The 0xffffffff wrap makes `startFrame - 1` resume at
  `startFrame`, the same convention rollback uses for its boot state (T40). Upload failure is
  fail-open: a non-host that sees no blob for 10 s starts from its own frozen state and logs
  `boot-sync-timeout`, leaving recovery to T25/T29.
- `startFrame` is 0: the barrier pins every peer to the host's frame-0 bytes. Mid-game join / resume
  from a snapshot is T25.
- The first `inputDelay` frames (`startFrame` .. `startFrame + inputDelay - 1`) are **neutral (mask 0)**
  for every slot, by construction: the lockstep pre-fills them so the first real input lands `D` frames
  after the start without any peer inventing a mask. An input log or a test script must therefore place
  its first non-zero mask at frame `startFrame + inputDelay`; a mask written inside the delay window is
  never requested and never stepped.

## Lockstep loop, per frame N
0. Ask the pacer whether a game frame is owed (T55, below); if not, do nothing this callback.
1. Read local controls, schedule them for frame N + D (D = 2-7, sized from measured RTT).
2. Send to all peers and to the relay.
3. When all players' inputs for N are present: `core.step(N, inputs)`.
4. Late input → wait. After 2 s without input → show "waiting for player", pause.

## Pacing and the schedule lead (T55)
The button delay a player feels is the **schedule lead**: how many frames our newest scheduled input
is ahead of the frame being simulated. Three rules keep it at D for the whole match:
- **The lead is capped at D.** While the loop waits it may schedule one extra frame, no more
  (`maxLookahead = D + 1`). It used to grow to 8 frames (lockstep) or 256 (rollback) during any wait
  and nothing shrank it, so one slow start or hiccup became lag for the rest of the match.
- **Frames are paced by the clock, not by `requestAnimationFrame`** (`netplay/pacer.ts`, 60 Hz). A
  144 Hz display neither runs the game fast nor races ahead of a 60 Hz peer. The clock decides only
  *when* a frame runs and never reaches `core.step`. A stall forgives the backlog, so a late packet
  shifts that peer slightly later instead of causing a fast-forward burst.
- **Early inputs are kept.** Packets that arrive while a peer still loads the boot snapshot are held
  and replayed into its loop; dropping them forced a 2 s stall and a resend at every start.

In rollback the peer that runs ahead also gives up one frame at a time until both are level. It uses
the peer's packets and half the live `getStats` RTT. Otherwise it would rewind up to a full window on
every remote button change. `netplay/pacing.test.ts` checks all of this with the real loops over a
simulated network. The DEV overlay shows the live value as `input delay`.

## Adaptive input delay (T29)
D is chosen **once, in the lobby, by the host**, from the round-trip time to every peer
(`RTCPeerConnection.getStats`, the nominated succeeded `candidate-pair`) — never mid-game, so
the frame schedule is fixed for the whole match. The host picks the worst peer's one-way
time (RTT / 2) plus 1.5 frames of margin, rounded up and clamped to `[2, 7]`, and announces it in
`game.start`; every peer steps that agreed value, so it stays deterministic. An explicit
override (tests/e2e) wins over the measurement. `ack_frame` remains play-time telemetry
(`docs/contracts/input-packet.md`), not the lobby measurement.

## Resilience: collaborative pause and stall recovery (T29)
- **Collaborative pause.** A hidden/occluded tab throttles `requestAnimationFrame`, so that peer
  stops feeding inputs and stalls everyone. On `visibilitychange` the client sends
  `player.pause {paused}`; the relay keeps the room's paused slots and fans one aggregate
  boolean (docs/contracts/ws-messages.md). While the room is paused every peer's lockstep is
  frozen (`core.step` is not called; inbound packets still buffer). Our own hidden intent is
  OR-ed with the relay aggregate, so a peer's resume cannot unpause a tab that is still hidden.
  Pause is control-only: no clock reading reaches `core.step`, so it cannot cause a desync.
- **Stall recovery.** After 2 s without the next frame's input the peer sends `input.request`
  (T31) and the relay resends the recorded frames. If that does not unstick the loop within a
  further interval, the **host** escalates: it saves its last stepped frame and broadcasts a
  full `state.snapshot` (T25 path), so peers still stuck on a frame both sides lost re-load one
  authority's state and resume from it. Escalation is skipped while the room is paused.
  - **Resync and the input log (fixed in T40).** After a resync the loop re-uses the local masks
    it already sent for frames after the snapshot frame instead of re-sampling the device. Those
    values are first-wins in the relay log, so a verifier replay now sees exactly the inputs the
    recovered simulation used.

- **What counts as a stall (T57).** Only a tick that ran no frame. A tight network ends every tick
  waiting for the next frame, which used to be reported as a stall and made the host reset everyone.
- **The host goes back too (T57).** The snapshot upload takes a few frames. The host then loads its
  own snapshot like everyone else; before, it only reset its frame counter, so in rollback a later
  state was filed under the snapshot's frame and each recovery caused the next desync. A rollback
  host publishes its newest *final* state, never one built on predicted inputs. After loading, every
  peer asks the relay for the inputs since that frame.

## Dropping out (T57)
Any player, host included, can leave a running match; the others play on. The relay announces
`player.left {player, frame}` and every peer uses "no buttons" for that slot from `frame` on. The
relay picks the frame because it is the one place with every player's inputs in order, and the input
log has the same zeros, so the verifier replays the same game. Rollback rewinds the frames it had
guessed. A closed tab counts at once; a dead network counts when the relay's 5 s ping is missed. The
emulated player stays in the game without moving until the game itself ends it. Rejoining a running
match is not supported. `netplay/drop-out.test.ts` covers this with the real relay and match code;
`pnpm --filter @wma/e2e test:drop-out` runs it in two browser pages.

## Rollback (opt-in per game, T40)
Predict missing remote input = that player's last **confirmed** mask; save state every stepped frame; on
mismatch load the state from just before the first wrong frame and re-simulate through the last stepped
frame in one browser tick. Enabled per game with `netplayMode: "rollback"`.

- **Delay.** Rollback uses one frame less than lockstep would, at least 2 (announced by the host in
  `game.start`); prediction hides the rest. The earlier fixed `inputDelay = 2` made both peers rewind
  on every button change from about 100 ms RTT, and replaying one frame per tick then cost more time
  than the shorter delay saved (T55).
- **Window.** The correctable window is 2..8 frames (`rollbackWindow`, default 8). A correction for
  frame `F` needs the snapshot labelled `F - 1`; the loop keeps `window + 1` recent states plus the
  boot state, and never runs more than `window` frames ahead of the slowest confirmed peer. That bound
  guarantees every late packet is still recoverable; when it is reached the loop stalls (and falls
  into the T29 `input.request` / snapshot recovery) instead of predicting past the ring.
- **Incremental replay.** A correction re-simulates **one already-shown frame per animation tick**,
  not the whole window in one tick. The driver's draw still runs (screen partial-update state is part
  of the save buffer and hash), but OSD presentation is suppressed during catch-up so the player does
  not see the rewind; the corrected current frame is presented once when catch-up finishes. The tick
  budget is therefore `save + one step`, independent of the window; a correction needs up to `window`
  ticks and briefly slows the local game instead of blowing the frame budget.
- **Budget.** Each driver is measured by `pnpm --filter @wma/e2e test:rollback-budget`: it passes when
  `saveMs + min(stepMs, silentStepMs) <= 16 ms`, and the window is then written to `games.json`
  (`rollbackWindow`). A driver with no fitting tick stays `lockstep`. The probe is machine-specific;
  record results in `core/spike/README.md`.
- **Hashes.** A frame's hash is reported only after it can no longer be corrected
  (`frame <= current - window - 1`). The relay drops hashes older than its current comparison frame,
  so reporting a predicted hash early could hide the comparison or raise a false `desync`.
- **Overload.** A local, wall-clock-only meter stops prediction for the rest of the match when the
  measured per-tick rollback cost stays above 20 ms for one second, or after more than 20 rewinds in
  60 frames. The first 120 ticks are a warm-up (WASM/JIT compilation), and one-off samples above
  100 ms are treated as browser hitches, so a fast machine is not degraded by its first frames.
  Degraded rollback waits for real inputs (like lockstep) but keeps the window/ring so predictions
  made before degradation can still be corrected. The clock never reaches `core.step`.
- **Fallback.** If the core cannot save (empty/throwing state) or the ring would exceed the memory
  budget, the client runs wait-based lockstep for that match. Mixed peers are safe: rollback only
  changes when a frame runs, not the inputs it ends up with.
- **Input log.** Only real inputs are sent, so the relay log and verifier replay are unchanged. On any
  resync the client re-uses the local masks it already sent for frames after the snapshot (they are
  first-wins in the relay log) instead of re-sampling the device, closing the divergence noted in T29.

## Desync detection
Every 60 frames each peer sends `netplay_hash()` to the relay (`hash {frame, crc32}`). The relay
compares hashes **per frame across players**; a genuine same-frame mismatch broadcasts `desync`.
The host (lowest slot) then saves its state and sends `state.snapshot {frame, blobUrl}` labelled
with **its own last stepped frame** (not the relay's, which lags), and everyone else fetches the
blob, `core.load(bytes, frame)` + resyncs the lockstep to `frame + 1`. Log game + core version;
repeated desyncs ⇒ remove the driver from online play.

A state is sent gzipped (T72), and packed and uploaded in a worker (`netplay/snapshot-worker.ts`): sending
Tank Force's from the page itself froze the host for 0.6 s, and with it every player waiting for its inputs.
The relay stores the bytes as they come; the receiver unpacks them.

Both the start barrier and this recovery upload a whole save state. The relay's size limit is kept
above the biggest unpacked state in the catalogue (T71): tankfrce is 14.5 MB, twinbee 18.9 MB, the limit 32 MB
(`WMA_MAX_SNAPSHOT_BYTES`). A refused upload is logged by the relay as `snapshot-rejected`. When a
desync is not repaired, both players see "Out of sync" on the room button: the host as soon as its
upload fails, a guest after 5 s of desyncs without a snapshot.

## Late join / reconnect
Joiner receives the latest host state + inputs since, then fast-forwards to live.

## Save/load continuation (T46 — partial)
Everything above recovers by `core.load(save())` + continue (desync `state.snapshot`,
viewer late-join, replay boot snapshot). That invariant was **broken**. T46 found and fixed
one root cause in MAME's scheduler: `device_scheduler::time()` returns the unsaved
`m_callback_timer_expire_time` while inside a callback, so loading a state from a frame
callback (a Lua/plugin notifier) left `time()` a frame ahead of the restored `m_basetime`;
`core/patches/netplay/0007-schedule-clock.patch` re-bases it in `postload`. Verified
natively by `core/spike/native-save-continuation.sh` (`SI_DET=PASS`), with T02/T28 passing.

A second root cause was found and fixed in the browser path:
`lua_engine::on_machine_postload()` reset the Lua resume timer on every load, changing the
timer's saved bytes (`m_enabled`/`m_start`). Because `netplay_hash()` hashes the whole save
buffer, a peer that recovered via `state.snapshot` no longer hashed to the state it was
saved from and would report a **false desync** on every recovery;
`core/patches/netplay/0009-lua-engine-postload.patch` only re-arms the timer when there are
waiting tasks. After it, `e2e/save-integrity.e2e.ts` reports `loadByteEqual=true` /
`loadDiffCount=0` (the round-trip is byte-exact) and continuation passes for zero input,
joystick/buttons and START (gridlee, native RAM and full buffer both exact).

A third root cause was the **unsaved ioport live state**. MAME's save buffer does not
include an ioport field's externally-set value / live state (`last`, `impulse`, `toggle`,
…) nor the port's cached `digital` value; `ioport_port::read()` returns that cached value,
which is only recomputed once per frame. After a load the CPU therefore read a stale input
port and the first frame diverged (worst with COIN, whose edges/impulse make it visible).
`netplay_save_state`/`load_state` now append and restore this state, so the browser seam is
byte-exact (`forward == reload`, `fwdReloadDiffCount=0`) for gridlee and twinbee, over zero
/ joystick-button / START inputs, at every boot/span tried.

`raiden`/`raiden2` throw on `Core.save()` (empty save buffer) and remain catalogued
`supportsSave:false` / `netplayMode:"none"`.
