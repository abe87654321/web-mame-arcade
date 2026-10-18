# 08 · Roadmap and risks

| Phase | Deliverable | Gate (must pass before next phase) |
| --- | --- | --- |
| 0. Determinism spike | Native MAME record/playback of one free ROM, compared twice | Identical RAM hash after 10 min replay, 10/10 runs |
| 1. Solo in browser | WASM core, ROM loading, keyboard + gamepad, Nginx headers | Full speed in Chrome, Firefox, Safari |
| 2. Two-player lockstep | Netplay patch, signalling, TURN, lockstep, desync hash | 30-min remote match, zero desyncs |
| 3. Spectating + leaderboard | Relay input log, viewers, live score, verifier, boards, replays | Verifier reproduces 200/200 test matches |
| 4. Scale + polish | Rollback for chosen games, LiveKit fallback, more drivers, monitoring | Load test: 1 000 viewers on one relay |
| 5. Strong-sync (SLO C) | Server-authoritative native emulation + video (T45) | Absolute sync at fixed latency; cost is one sim + video per match |

| Risk | Mitigation |
| --- | --- |
| Driver not deterministic | 200 automated replay tests per game before listing online |
| Heavy save states | Lockstep only; late join waits for next save point |
| Browser frame jitter | Small input buffer; pace with `performance.now()` |
| Mixed core versions in a room | Room locked to one core hash |
| ROM rights unclear | Online catalogue limited; option A for the rest |
| Upstream MAME changes main loop | Small isolated patch; pin each game to a tested commit |
| WASM frame cost / main-thread contention | T54 decision spike: profile the tick, then choose main-thread isolation (Worker/OffscreenCanvas/AudioWorklet), a T45 server-authoritative pilot, or neither. Do not trade T53 correctness for unmeasured optimization. |

## T54 · Netplay performance strategy (decided)

T54 measured `rygar`/`commando` (lockstep) and `raiden` (rollback) on the headless dev machine
(`core/spike/README.md` → `## T54 profiling`). `core.step` dominates the active tick
(8.6–19.9 ms); save/hash/send plus JS/browser overhead is **0.2–4.4 ms**, median ~1.9 ms.
The JS allocation proxy for a reusable save buffer is <0.6 ms, and MAME already builds with
`OPTIMIZE=3`.

- **Worker isolation (Option 3): no-go now.** The removable main-thread share is below the
  5–8 ms trigger, and it cannot reduce the emulated frame cost. Revisit only if a real
  visible 60 Hz run measures >5–8 ms outside `core.step`.
- **T45 server-authoritative emulation: no-go as the default; keep as a pilot option.**
  Trigger: ranked/competitive integrity, cross-region play, weak clients, or a driver that
  cannot be made netplay-safe client-side. Latency `RTT + 40–100 ms`; one sim + video per match.
- **Selected: neither.** Keep client-side lockstep/rollback and spend effort on the cheap
  visibility/pacing/metrics items.

The full memo and cost assumptions are in `docs/tasks/T54-netplay-performance-strategy.md`.
