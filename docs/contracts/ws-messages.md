# Contract · Relay WebSocket messages (JSON, except `input` which is binary)

Every JSON message: `{ "t": "<type>", ...fields }`.

| Type | Direction | Fields | Purpose |
| --- | --- | --- | --- |
| `room.join` | client → relay | room, role (`player`/`viewer`), token | join a room |
| `room.state` | relay → client | room, self, players[], game, coreHash, romHash, dips, status | room snapshot (`self` = recipient's slot or null; game fields null pre-game) |
| `rtc.signal` | both | to, sdp?, candidate? (client); from, to, sdp?, candidate? (relay) | WebRTC signalling relay |
| `player.ready` | both | ready, player? (relay-stamped slot) | a player toggles its own lobby ready flag |
| `player.pause` | both | paused, player? (relay-stamped slot) | a player toggles its own pause; the relay fans the aggregate |
| `player.left` | relay → all | player, frame | a player left a running match; its slot holds no buttons from `frame` on (T57) |
| `game.set` | host → relay → all | driver, coreHash, mameCommit, romHash, dips | host picks the game + DIPs (fills `room.state`) |
| `game.start` | host → relay → all | startFrame, inputDelay | begins input log; relay fans it out and sets status `playing` |
| `input` | player → relay → all members | binary input packet | recorded; fanned to viewers + peers as redundancy (T31) |
| `state.snapshot` | host → relay → client | frame, blobUrl | desync recovery |
| `viewer.snapshot` | host → relay | frame, blobUrl | live-join snapshot (T31), sent when asked for (T74) |
| `viewer.snapshot.request` | relay → host, viewer → relay | – | a viewer needs a live-join snapshot (T74) |
| `viewer.stats` | viewer → relay | version, frame, newest, steps, refreshes, stops, longest, busy | how the viewer is doing, for the input log (T80) |
| `viewer.state` | relay → viewer | room, driver, coreHash, mameCommit, romHash, dips, startFrame, inputDelay, players[], snapshot (nullable), video | viewer join handshake (T31); `video` = host A/V opt-in (T41) |
| `video.set` | host → relay → all | enabled | host opt-in for the LiveKit A/V fallback (T41) |
| `livekit.access` | relay → client | url, room, token | per-recipient LiveKit join credentials (T41) |
| `hash` | player → relay | frame, crc32 | desync detection |
| `input.request` | player → relay | fromFrame | ask to resend recorded inputs after a stall (T31) |
| `input.resync` | relay → player | fromFrame | reply to `input.request`; catch-up frames follow as binary |
| `desync` | relay → players | frame | trigger resync |
| `score.live` | player → relay → all | player, score, frame | live scoreboard (display only) |
| `game.end` | host → relay | frame | closes log, queues verification |
| `chat` | both | text | chat |
| `error` | relay → client | code, message | errors |

Types live in `packages/protocol/src/messages.ts` (zod schemas). Both relay and web import them.
Use `parseMessage` / `safeParseMessage` (the `anyMessage` discriminated union), or the narrower
`clientMessage` / `serverMessage` unions for direction checks. Objects are strict: unknown fields are
rejected. `input` is binary and deliberately **not** in the JSON union — tag it with `INPUT_TYPE`
(`"input"`) and codec it with `encodeInput`/`decodeInput`.

## Pinned in T22
- `room.state.players` is `{ slot: 0-3, name: string, ready: boolean }[]` in slot order.
- `room.state.game`, `coreHash`, `romHash` are **null until the host picks a game and DIPs**; before
  that `dips` is `{}` and `status` is `"waiting"`. Once a game is set they carry the driver, the WASM
  core hash and ROM hash (both lowercase sha256 hex).
- `room.state` is broadcast to every member on join, leave and game/DIP change.
- `rtc.signal` keeps `sdp`/`candidate` as opaque shapes (`docs/03` pins the SDP/candidate handling for
  T23); `to` must name an occupied slot in the sender's room.

## Pinned in T23
- `room.state.self` is the recipient's own player slot (`0-3`) or `null` for a viewer. Each member
  receives a personal snapshot, so `self` differs per recipient.
- `rtc.signal` is sent client → relay with `to`; the relay **stamps `from`** (the sender's own slot)
  on the forwarded relay → client message and ignores any client-supplied `from`. `from` is therefore
  optional on the wire and always present on a forwarded signal.
- Negotiation (docs/03): the lower slot of a pair offers, the higher answers; the offerer creates the
  data channel with `{ ordered: false, maxRetransmits: 0 }`.

- Stream play (T56) uses the same message in its own room, `<room>~stream`. A `rtc.signal` with
  neither `sdp` nor `candidate` asks the host for a fresh offer: a guest sends it when it joins, when
  the host returns, and when its connection fails. The guest's answer carries the offer's session id
  in an `a=x-wma-offer:` SDP line, so the host can ignore an answer to an offer it has replaced.
- A stream room's viewers watch over the same signalling (T61). The relay gives each viewer its own
  number, from 4 (`PLAYER_SLOTS`) up and never reused in that room, and uses it as `from`/`to`. A viewer
  may only signal the host (the lowest occupied slot), otherwise `not_host`. In every other room viewers
  still cannot signal (`not_joined`).

## Pinned in T24
- `game.start` is sent host → relay; the relay verifies the sender is the **lowest occupied
  player slot** (`not_host` otherwise, `already_started` if the room already started), records
  `startFrame`/`inputDelay`, then fans the message out to **every** member and broadcasts the
  updated `room.state` with `status: "playing"`. So `game.start` is valid in both directions.
- Binary `input` frames are accepted by the socket binding and currently dropped (the append-only
  log and spectator fan-out land with T30/T31). They are never JSON-validated.
- `room.state.status` becomes `"playing"` on a successful `game.start`; `snapshot` reflects it.

## Pinned in T27
- `room.state.players[].ready` is the player's lobby ready flag, default `false` on join.
- `player.ready` is a single strict schema used in both directions: a client sends
  `{ t: "player.ready", ready: boolean }`; the relay stamps the sender's own `player` slot and
  fans it out to the room as `{ t: "player.ready", ready, player }`, then re-broadcasts
  `room.state` so every lobby shows the updated flags.
- A `player.ready` from a non-seated connection (a viewer, or one that has not joined) is rejected
  with `not_joined`; `player` is relay-authoritative and any client-supplied value is ignored.
- The host's `game.start` is gated on readiness in the UI only (all peers connected and all
  non-host players ready); the relay does not enforce readiness, so a lone host may still start.

## Pinned in T29
- `player.pause` is a single strict schema used in both directions: a client sends
  `{ t: "player.pause", paused: boolean }`; the relay stamps the sender's own `player` slot,
  aggregates the room's paused slots and fans `{ t: "player.pause", paused, player }` out to
  **every member** (players + viewers). `paused` is the relay-authoritative **aggregate**:
  true while **any** seated player is paused, so one player resuming cannot unpause a peer
  that is still hidden (or otherwise away). A client-supplied `player` is ignored.
- Only a seated player in a `playing` room may toggle (`not_joined`/`not_playing` otherwise).
  A player that leaves (or whose socket closes) is dropped from the paused set, so a hidden
  tab that disconnects cannot leave the room wedged paused. `game.start` clears the set, so a
  fresh match always starts running.
- Pause is display/control only and **never enters the emulation path**: a paused peer simply
  stops calling `core.step` until `paused` returns to false. No clock reading reaches `step`,
  so pause/resume cannot make two peers diverge (AGENTS.md determinism rule).

## Pinned in T25
- `hash` is sent relay-ward only, by a **seated player**, every 60 simulated frames
  (`frame % 60 == 0 && frame > 0`, the frame just stepped). The relay stamps the sender's
  own slot (the wire message carries no slot) and compares hashes **per frame, across
  players**: two distinct `crc32` values for the same `frame` is a desync.
- On a genuine same-frame mismatch the relay broadcasts `desync { frame }` to the room.
  A repeated `hash` from the same slot for the same frame is ignored (first write wins), so
  a driven peer cannot flap the comparison. A lone player never triggers a `desync`.
- `state.snapshot` is sent by the **host** (lowest occupied player slot) and only while the
  room `status` is `"playing"`; the relay fans it out to every member **except the sender**.
  The origin carries `frame` (the frame the snapshot represents, i.e. the last stepped frame)
  and `blobUrl` (absolute URL of the relay's in-memory snapshot blob).
- A receiving peer fetches `blobUrl`, calls `core.load(bytes)` with the reset frame, and
  resumes the lockstep at `frame + 1`.
- New error codes: `not_host` (a non-host sent `state.snapshot`), `not_playing`
  (`state.snapshot` before `game.start`; reused for `hash` before the game starts).
- Every desync and resync is logged with room, frame and (once available) game/`coreHash`.

## Pinned in T30
- `game.set` is sent host → relay by the **lowest occupied player slot** (same host rule
  as `game.start`; `not_host` otherwise) and only while the room is `waiting`
  (`already_started` once `playing`). It carries `driver`, `coreHash`, `mameCommit`,
  `romHash` (all lowercase hex: 64 for the hashes, 40 for the commit) and `dips`
  (string|number values). The relay records them on the room and fans the message out to
  every member, then re-broadcasts `room.state` — so `room.state.game/coreHash/romHash/dips`
  are **non-null/`{}`** after a `game.set`. `mameCommit` is kept for the input log
  (docs/contracts/input-log.md) and is not part of `room.state`.
- Binary `input` frames are accepted from seated players only, in a `playing` room, and
  appended to the match's input log (docs/contracts/input-log.md). A frame outside the
  log's open window (before `startFrame`, after `game.end`, or a repeated `(frame, slot)`)
  is ignored. The relay does not fan inputs out to peers here (viewers are T31); peers
  already exchange them P2P.
- `game.end` is sent host → relay by the lowest occupied player slot (`not_host`
  otherwise) and only in a `playing` room (`not_playing` otherwise). The relay closes the
  input log at `frame`, writes the artifact (object storage), queues a verification job
  and flips `room.state.status` to **`ended`**. `game.end` is client→relay only; the room
  learns the match ended from the refreshed `room.state`.
- `game.set`, `game.start`, `input` and `game.end` therefore require a seated player; a
  viewer or unjoined connection is rejected with `not_joined`.

## Pinned in T31
- Binary `input` frames are now fanned out by the relay to **every member of the room
  except the sender** (players + viewers). Peers already exchange inputs P2P, so the
  relayed copy is redundancy for players and the live stream for viewers. A sender's own
  inputs are never echoed back; each peer's `applyPacket` ignores packets for its own
  slot in any case, and a repeated `(frame, slot)` is first-write-wins.
- `viewer.snapshot` is sent host → relay (lowest occupied player slot, `not_host`
  otherwise; `not_playing` before `game.start`) and carries `frame` (the host's last
  stepped frame at save time) and `blobUrl`. Unlike `state.snapshot` it is **not** a
  resync: the relay records it as the room's live-join point and names it in `viewer.state`.
  It is not forwarded to anyone (T74).
- A viewer that joins a `playing` room receives `viewer.state`: the match identity
  (`driver`, `coreHash`, `mameCommit`, `romHash`, `dips`), the start (`startFrame`,
  `inputDelay`), the seated roster `players[]` (`{ slot, name }` in slot order) and the
  live-join `snapshot` (`{ frame, blobUrl }`; `null` only for a viewer that was in the room at
  `game.start`). See T74 for when it is sent.
  It is relay → client only. `mameCommit` is included here because `room.state` omits it
  (docs/contracts/core-version.md) and the viewer needs it to pin the core.
- Immediately after `viewer.state`, the relay replays the recorded inputs from
  `snapshot.frame + 1` (or `startFrame` when there is no snapshot) up to the highest
  recorded frame as binary `input` packets, so a late viewer can fast-forward to live.
  `game.start` re-sends `viewer.state` to viewers so a pre-join viewer learns the roster.
- **Stall recovery.** When a seated player's lockstep stalls (the next frame's input is
  later than the 8-frame redundancy window), it sends `input.request { fromFrame }` (at
  most once per second). The relay validates it like `hash` (seated player, `playing`
  room; `not_joined`/`not_playing` otherwise) and replies with `input.resync { fromFrame }`
  plus the log's recorded frames from `fromFrame` as binary `input` packets — the same
  encoding as viewer catch-up — so a peer that fell behind catches up instead of waiting
  forever. Frames already stepped are refused by the receiver's frame floor.

## Pinned in T41
- `video.set` is sent host → relay by the **lowest occupied player slot** (same host rule
  as `game.start`; `not_host` otherwise) and only while the room is `playing`
  (`not_playing` otherwise). It carries `enabled: boolean`. The relay records it as the
  room's A/V flag, fans the message out to every member and, when `enabled`, sends each
  member its own `livekit.access`. Disabling only flips the flag and re-broadcasts.
- `livekit.access` is relay → client only, per recipient: `url` (LiveKit WS endpoint),
  `room` (the LiveKit room name = arcade room id) and `token` (a LiveKit JWT). The
  LiveKit `identity` is the member's join-JWT `sub`, so it is naturally unique per room
  (the relay already collapses same-`sub` members). The host's token grants publish +
  subscribe; a viewer's grants subscribe only. A viewer that joins while the flag is set
  receives `livekit.access` right after `viewer.state`; `viewer.state.video` mirrors the flag.
- A/V is display-only and **never enters the emulation path**: the host publishes
  `canvas.captureStream(60)` + MAME's Web Audio output to LiveKit; a viewer watches the
  video/audio tracks instead of (or alongside) replaying inputs. Determinism is untouched.

## Pinned in T57
- `player.left { player, frame }` is relay → all, sent when a seated player leaves (or loses its
  socket in) a `playing` room, before the refreshed `room.state`. `frame` is one past the last input
  the relay recorded for that slot, and never inside the input-delay window. Every peer and viewer
  uses mask 0 for the slot from `frame` on, exactly as the input log does.
- If the departure ends the room's pause, a `player.pause { paused: false }` follows; if the host left
  while sharing A/V, a `video.set { enabled: false }` follows. The next lowest slot is the host.
- `game.end` is sent by the **last** player to leave. A host that leaves earlier just leaves.
  When the last player goes without sending it, the relay ends the match itself (T81, docs/contracts/input-log.md).
  When the last player disappears without it, the room becomes `ended`.
- A `room.join` as `player` into a `playing` room is refused with `match_started`, also for someone
  who was seated before. Viewers may join at any time.
- `viewer.state.players` lists everyone who started the match; a `player.left` follows the catch-up
  for each one who has left.
- `input.resync` carries each slot's inputs only up to its own last recorded frame. Late inputs used
  to be filled in as "no buttons", which receivers kept, so their game diverged.
- A `room.join` as `player` into an `ended` room without seated players (a viewer kept it open) resets
  it to `waiting`. Its viewers get a second `viewer.state` when the next match starts.
- The host in a `blobUrl` is the one the sender used and may be `localhost`. Clients take only the
  `/rooms/<room>/snapshot/<id>` path and fetch it from the relay they are connected to.
- `video.set { enabled: true }` without LiveKit on the relay is answered with `error unsupported`; the
  lobby then says so.

## Pinned in T74
- The host uploads a live-join state only when asked. When a viewer joins a `playing` room and the
  relay's snapshot is missing or more than 300 frames behind the input log, the relay sends the host one
  `viewer.snapshot.request {}` and holds the viewer's `viewer.state` back until `viewer.snapshot` arrives.
  All viewers waiting then start from it. With a younger snapshot `viewer.state` is sent at once.
- If the host leaves without answering, the next host is asked. The host retries a failed upload itself.
- A viewer that cannot load its snapshot sends `viewer.snapshot.request {}` and gets a new `viewer.state`
  under the same rule. From anyone else, or in a room that is not playing, the message is ignored.

## Pinned in T80
- A viewer sends `viewer.stats` about every two seconds while it plays. The relay keeps it in the match's input log
  (`diagnostics`, docs/contracts/input-log.md, which explains the fields) and forwards it to nobody. From a player,
  or in a room without an open log, it is ignored.

## Pinned in T32
- `score.live` is sent player → relay → all and is **display only**: it never enters the
  emulation path (AGENTS.md determinism rule). A seated player samples **its own slot's**
  score at most once per second and sends `{ t: "score.live", score, frame }` — `player` is
  optional on the wire. The relay stamps the sender's own slot (ignoring any client-supplied
  `player`) and fans out `{ t: "score.live", player, score, frame }` to **every member**,
  including the sender. A non-seated connection is rejected with `not_joined` and a room that
  is not `playing` with `not_playing`, mirroring `hash`. `score` is a non-negative integer
  and the sample's `frame` is the sender's last stepped frame.
- The relay keeps the latest `score.live` per slot and writes them into the closed input
  log's `end.scores` (docs/contracts/input-log.md) on `game.end`, in slot order; a seated
  slot that never reported defaults to 0. A new match (`game.start`) clears the recorded
  scores.
- The per-driver address/format of the score lives in `core/scoremap/<driver>.json`
  (docs/contracts/scoremap.md); a slot with no scoremap entry is simply not sampled.

## Auth
`room.join.token` is an HS256 JWT. Claims: `sub` (required, non-empty user id), `name` (optional
display name), `exp` (required, unix seconds). The relay verifies it with the shared secret and rejects
an invalid/expired token before adding the member. Issuance is the API's job (T34): `POST
/api/auth/register` and `/api/auth/login` mint the token with `sub` = the `users.id`, so the roster in a
verification job can be written to `match_players.user_id` directly.

## Room list (HTTP)
`GET /rooms` on the relay's port lists the rooms with at least one seated player, for the lobby page (T59).
It needs a join token in `Authorization: Bearer <token>`, or answers 401 `{ "error": "invalid_token" }`.

`{ "rooms": [ { "room", "driver", "status", "players": [ { "slot", "name" } ], "viewers" } ] }`

`driver` is null until the host has loaded the game, and always for stream play (room ids ending in
`~stream`). Rooms opened from the lobby have ids starting with `<driver>-`, so the lobby knows the game anyway.

## Relay error codes
Relay replies to a client problem with `error { code, message }`. Codes used in T22:
`invalid_token`, `room_full`, `already_joined`, `not_joined`, `unknown_peer`, `bad_message`,
`unsupported`. T24 adds `not_host` (a non-host sent `game.start`) and `already_started`
(`game.start` on an already-playing room). A connection belongs to one room at a time: a
`room.join` for a different room is rejected with `already_joined`, while replaying `room.join`
for the same room is an idempotent no-op (a role change on that replay is applied).
