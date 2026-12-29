# 04 · Spectating and live streaming

## Path 1 – input-replay (default, ~1 KB/s per viewer)
- Viewer loads the same core version, gets the latest state from the relay, subscribes to the room's input stream.
- Runs about two frames behind the newest inputs (jitter buffer, T65, T79). It used to be a fixed 3 s, also so that players could not
  gain from the spectator feed. They cannot anyway: everyone in an arcade game sees the same screen.
- Pixel-perfect; replays come free (start state + input log).
- Fan-out: relay on uWebSockets.js; Redis pub/sub between relay nodes to scale out.

## Path 2 – video fallback (optional, opt-in by host)
- Host captures `canvas.captureStream(60)` + Web Audio, publishes via WebRTC to self-hosted LiveKit.
- Few hundred viewers direct (<500 ms); larger audiences via LiveKit Egress → HLS → CDN (5-10 s).
- Simulcast 3 layers. Costs host upload bandwidth.
- **Implemented in T41 (direct only):** the relay issues per-member LiveKit tokens over the
  authenticated WS (`livekit.access`, identity = the join JWT `sub`; host canPublish, viewers
  subscribe-only) and the web taps MAME's audio into the published stream. Egress → HLS **and
  simulcast** are **deferred** to a later task; only the direct LiveKit server runs today (`deploy/`).

## Stream play (T56) – playing over video
- Route `#/game/<driver>/room/<room>/stream`, or "Stream online" in the game list. This is the Steam
  Remote Play Together model: the lowest slot in the room is the host and runs the only copy of the
  game. Guests load no core and no ROM. They send buttons over an unreliable data channel and watch
  the host's canvas and audio over the same peer-to-peer WebRTC connection.
- It cannot desync and needs no save states, so it is offered for `netplayMode: "none"` games too.
- Delay: the host has none added. A guest waits a full round trip plus capture, encode, decode and
  display. `e2e/stream.e2e.ts` measured a median of 70-73 ms with no network (software rendering, two
  pages on one 4-core machine); add the ping. Lockstep and rollback only wait on the one-way time, so
  prefer them where the game supports them.
- **PyroWave picture:** each guest can switch its own picture between ordinary WebRTC video (the
  default) and [PyroWave](https://github.com/Themaister/pyrowave), the wavelet codec Steam Remote Play
  offers for wired networks. `netplay/pyrowave.ts` implements its frozen v1 bitstream on the CPU, in a
  worker, so it needs no WebGPU. Every frame is sent whole over a second unreliable data channel
  (`stream-picture`, opened by the guest), so a lost packet blurs at most one frame. Sound stays on
  WebRTC audio.
  - Same test: median 63 ms against 70-73 ms for video, p95 81-83 ms against 98-108 ms. It shortens the
    video pipeline only, never the ping.
  - It is capped at about 20 Mbit/s per guest and shrinks frames when the channel backs up. Pictures are
    reduced by a whole number to at most 100,000 pixels (640x480 becomes 320x240), which softens games
    that draw more than that. Detailed scenes still get visibly softer than the original at this rate.
- **Watching (T61):** `#/game/<driver>/room/<room>/stream/watch`, or "Watch" in the lobby. A watcher joins
  the relay room as a viewer and gets the same picture, without a seat or buttons. Someone who opens the
  stream's normal link when every seat of the game is taken watches too. The host uploads the picture once
  per guest and per watcher, at up to 6 Mbit/s each as video.
- **Sound (T69):** `audio/mame-sound.ts` plays MAME's samples instead of MAME's own browser backend, which
  kept no reserve: a game running a little slow chopped the sound for the host, and so for everyone on the
  stream. `audio/sound-buffer.ts` keeps about 90 ms. When a game makes too much or too little sound it leaves
  out or repeats a few ms where the wave matches, so the pitch never changes (T70). It runs on the audio
  thread, or on the main thread when the page is not served over HTTPS or from localhost. Guests ask for
  stereo Opus at 128 kbit/s, keep 80 ms of sound in reserve, and get every packet's sound twice (RED) where
  the browser can, about 260 kbit/s in all. Netplay uses the same output and does not replay rolled-back
  sound.
- **Picture shape (T64):** the host sends its canvas, and MAME fills a canvas with black around the game. So
  the host's canvas takes the game's shape (`screen` in `games.json`), not the window's, and every guest and
  watcher fits just the game to its own screen. A game without `screen` still sends the whole window.
- **Watcher delay (T65):** `e2e/stream.e2e.ts` measures the time from the host's draw to the watcher's picture:
  median 33 ms (2 frames), p95 50 ms, without a network. With 3-11 ms of simulated one-way delay plus a 25 ms
  hold-up four times a second it was 50 ms. Building the track from single `VideoFrame`s instead of
  `captureStream()` made no measurable difference, so the host does not.
- **Picture size and codec (T66):** the host's canvas is as large as its window, so ordinary video is sent
  at no more than 480 pixels on its shorter side, about twice what arcade games draw. H.264 is what graphics
  cards encode, but browsers do not reveal which chip they use, so for each guest and watcher the host times
  VP8 and then H.264 on the live picture (about seven seconds in all) and keeps H.264 only when it needs at
  least 10% less time per frame (`netplay/encoder-choice.ts`). The host's console logs the result as
  `stream-codec`.
  - A vertical game in a 1920x1080 host window with one guest and one watcher, no graphics card: 3-4 ms to
    encode a frame instead of 9-10, 54-60 frames a second sent instead of 46-49, and a median button delay of
    58-68 ms instead of 80-85. The smaller size alone gives most of that.
- The host must keep its tab visible. There is no input log, so these games never reach the
  leaderboard.

## Viewer UI
Player names, live score overlay, chat (same WS), viewer count, "watch from start".

## Implemented in T31
- Entry point: `#/game/<driver>/room/<room>/watch` (a "Watch" control in the lobby).
- The viewer joins the relay as role `viewer` and receives `viewer.state`: the match
  identity (`driver`/`coreHash`/`mameCommit`/`romHash`/`dips`), the start
  (`startFrame`/`inputDelay`), the roster and the latest live-join snapshot.
- **A state is uploaded only when somebody starts to watch (T74).** The relay asks the host with
  `viewer.snapshot.request`, the host answers with `viewer.snapshot {frame, blobUrl}`, and only then the
  viewer gets its `viewer.state`. Viewers that join within 5 s of game time share one upload. The viewer
  fetches the blob, `core.load(bytes, frame)`, then replays the relayed inputs since that frame. If it
  cannot load the blob it asks again; if the host leaves without answering, the relay asks the next host.
  Until T74 the host uploaded a state every 5 s, watched or not. `e2e/watch.e2e.ts` checks this with real
  games.
- The relay fans every binary `input` frame to all members except the sender, so viewers
  get the stream (and players get it as redundancy). The viewer's pure playback buffer
  (docs/contracts/ws-messages.md, `netplay/playback.ts`) starts 33 ms behind the inputs and then goes by its
  reserve, the inputs still in hand after a step. What was never needed for 1.5 s is caught up; without a
  reserve it plays 5% slower until there is one. It catches up in bounded bursts when it is more than 0.2 s off,
  and a display at about the game's rate gets one frame per refresh, not none and then two (T65, T79, T80).
  Until T80 each short wait between the players pushed it back for seconds: with a real Twin Cobra in three
  pages on a busy machine it was 6-47 frames behind the host, now 0-4. A viewer that lost its connection, or got
  no input for 5 s outside a pause, joins again by itself and starts from a new state (T82). The relay keeps every viewer's delay,
  pauses and page version in the match's input log (`diagnostics`, docs/contracts/input-log.md).
  Live score overlay/chat/viewer count are later (T32/T36).
- A collaborative pause (T29, `player.pause`) is fanned to viewers too: no fresh inputs arrive
  while the room is paused, so the viewer simply drains its buffer and waits — no separate
  pause handling is needed in the playback loop.

## Implemented in T35 ("watch from start")
- Entry point: `#/game/<driver>/replay/<key>`, where `key` is the closed match's
  `matches.replay_key` (`match/<room>/<id>.json.gz`), URL-encoded because it contains
  slashes. The driver sits in the route so the catalogue entry (core URL, ROM URL) is
  known before the log is decoded.
- The page fetches the gzip artifact from `GET /api/replays/:key` (T34), gunzips it and
  decodes the closed `InputLog` (docs/contracts/input-log.md) with the shared
  `decodeInputLog`, then verifies `core_hash` / `rom_hash` / `mame_commit` against the
  catalogue entry. A mismatch is refused, never replayed.
- It boots the **same** WASM core the match used, armed (`netplay: true`) so the machine
  is frozen at boot, and steps frames `start.frame … end.frame` from the log's `frames`
  only — the offline sibling of the live viewer. Controls: play/pause, restart (reloads a
  boot snapshot via `core.load`), and a frame progress indicator; the match reaches status
  `ended` at `end.frame`. No clock reading reaches `core.step` (determinism rule).
- No new link UI: replay links come from T34's API (`/api/matches/:id/replay`, leaderboard
  `replayUrl`); a leaderboard/match page that surfaces them is later work.
