# Contract · Input packet (binary, little-endian)

Sent every frame over the WebRTC data channel to each peer, and over WS to the relay.

| Offset | Field | Type | Notes |
| --- | --- | --- | --- |
| 0 | version | u8 | protocol version, currently 1 |
| 1 | player | u8 | slot 0-3 |
| 2 | ack_frame | u32 | latest frame received from the receiver |
| 6 | first_frame | u32 | frame of inputs[0] |
| 10 | count | u8 | 1-8 frames carried (newest last) |
| 11 | inputs | u16 × count | button bitmask per frame |

Button bitmask (bit → field): 0 up, 1 down, 2 left, 3 right, 4 B1, 5 B2, 6 B3, 7 B4, 8 B5, 9 B6,
10 start, 11 coin, 12-15 reserved. Mapping to MAME ioport fields per driver lives in
`core/inputmap/<driver>.json`.

Bits 12-15 are reserved and unused. The v1 input layer (T12) carries digital controls only:
gamepad analog sticks are quantised to the four direction bits (deadzone + hysteresis), not sent
as analog values. True analog inputs (wheels, paddles, spinners) require a protocol extension and
are out of scope until then.

**Rotary joysticks (T63).** A stepped dial (MAME `IPT_POSITIONAL`, e.g. Guerrilla War's 12-way
stick) needs no analog value: while B5 (bit 8) is held it turns one way (MAME's "decrement"), and
while B6 (bit 9) is held the other. The core binds a dial this way only when the game has no B5/B6
buttons for that player (`core/patches/netplay/netplay.cpp`), and then ignores the local keyboard and
mouse for it, because MAME's default dial keys (Z/X, N/M) include this app's default fire keys.

**Trackballs (T75).** A trackball (Gridlee) is rolled the same way by the four direction bits, one step per
frame while the bit is held. It too ignores the local keyboard and mouse.

Implementation: `packages/protocol/src/input.ts` — button bits plus `encodeInput`/`decodeInput`
(little-endian, `INPUT_HEADER_SIZE = 11`, `MAX_FRAMES = 8`). `decodeInput` rejects a wrong
`version`, a `player` outside 0-3, a `count` outside 1-8, and any length that disagrees with `count`.
`packages/web/src/input/` turns devices into a mask. `InputPacket` is the decoded shape.

## `ack_frame` (local diagnostics only)

`ack_frame` is the highest frame the **sender** has received from the recipient. A peer records
the local wall-clock time it scheduled each frame; when a later packet arrives whose `ack_frame`
reaches that frame, the difference is a round-trip estimate for that peer. `ack_frame` is also
used to count losses (a gap in a peer's `firstFrame` series before redundancy fills it) and jitter
(inter-arrival variance). All of this is **local telemetry** (T28): it drives the dev overlay only,
never `core.step`, so a clock reading can never make two peers diverge. The one-frame-lagged
`ack_frame` remains informational until rollback (T40) needs a real per-peer acknowledgement.

The adaptive input delay (T29) is sized **before the match starts**, in the lobby, from
`RTCPeerConnection.getStats` RTT — not from `ack_frame`, which only exists once packets flow
(docs/03-netplay-protocol.md). `ack_frame` is therefore not the adaptive-delay source.

## Local input config vs host default
Which physical key/button/axis feeds each bit is **per-browser local configuration**, never sent
over the wire — only the resulting mask is. Each peer therefore keeps its own mapping and never
inherits another player's. A room/host announces an `InputConfig` as a *default*; a peer stores
only its own overrides (`LocalInputConfig`, `wma.input.local` in localStorage) and resolves them
over that default. Consequently two peers may emit different masks for the same physical gesture,
but they replay each other's *masks*, so this is not a desync source.
