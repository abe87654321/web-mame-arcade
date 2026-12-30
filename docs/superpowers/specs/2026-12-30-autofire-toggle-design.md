# Auto-fire toggle for keyboard and gamepad (design)

User request (2026-12-30): the keyboard and gamepad control paths need an auto-fire
(子弹连击) switch, like the phone already has (T76 double-tap). Keyboard: **Left Ctrl,
fixed**. Gamepad: **the X button** (standard mapping, button index 2).

## What exists today

- Phone auto-fire (T76): `touch-actions.ts` keeps a `fire` flag (default **on**, double tap
  toggles it); `touch-game.ts` then presses **button 1** for it: most of the twelve games
  fire *once per press*, so auto-fire is a rhythm — `rhythm % 4 < 2` (2 frames on, 2 off,
  ~15 edges/s at 60 fps). One exception: Guerrilla War's tank sets `holdFire` (holding b1 is
  slower and shells cost grenades there). The view shows a floating "Auto fire on/off" label
  (`touch.autoFireOn`/`Off`, translated in all six locales).
- Keyboard/gamepad sampling is one choke point: `sampleFrameInputs` (rAF domain) feeds the
  solo loop (per paced game frame) and the netplay match (`LocalInput = number | (frame) =>
  number`, evaluated once per scheduled frame and cached first-wins, so resends/rollback
  reuse the stored mask).
- Left Ctrl (`ControlLeft`) is currently unbound. The gamepad X button (index 2) is the
  default **b3** binding; b3 is unused in all twelve games, so X is taken over for the
  switch (b3 stays assignable in the Controls panel).
- Per-game state readers for all twelve drivers exist in `touch-maps.ts`
  (`map.read(core, slot)` → `playing`/`ship`/`drives`/`naming`/`holdFire`/…).
- In touch mode the keyboard-sampled mask (`held`) is OR'd into the touch player's mask
  (`touch-game.ts` `buttons()`/`run()`), so the new auto-fire must stay **off in touch
  mode** — touch keeps its own double-tap auto-fire.

## Behaviour

- One auto-fire state per player slot, default **off**, not persisted (every game starts on
  a fresh page, so it resets naturally).
- Toggling is edge-based (a press toggles once; key auto-repeat is filtered, a held X does
  not re-toggle):
  - Keyboard: **Left Ctrl** toggles slot 0 — the local keyboard player (in netplay, this
    browser's player).
  - Gamepad: a rising edge of **button 2 (X)** toggles the slot that pad is assigned to.
- While on, the b1 contribution for that slot (OR'd into its mask, computed in the sample
  loop each rAF tick from a per-slot gate):
  - **suppressed** — the game's `naming` screen (so a real name can be typed with the
    arrows + Z in TwinBee/Commando/Rygar/Guerrilla War), or nothing to act with
    (`acts`: no ship / soldier not on the field — title, results, opponent's turn, death
    animation);
  - **held** — `holdFire` (Guerrilla War tank): b1 on every frame;
  - otherwise a **rhythm**: b1 on 2 ticks, off 2 ticks (same cadence as the phone).
- The gate is updated **once per game frame** by reading the local core (`map.read`), in the
  frame boundary of the mode that owns it:
  - solo: the solo loop (extended to accept a per-frame inputs provider);
  - netplay: the `LocalInput` function form (already the pattern touch online uses);
  - before the first read: suppressed (the core is still booting).
  - Slots 2/3: the maps are only verified for slots 0/1, so they get **no gate** (plain
    rhythm) — documented limitation of local 4-player setups.
- **Stream play** has no local core to read (a guest runs no core at all), so its auto-fire
  works with no gate (plain rhythm). As in the play route the toggle is absent **only in
  finger mode** (a touch device on a phone game), where the finger controls own it; a computer
  player of a phone game keeps its Left Ctrl / pad-X toggle. A watcher does not play, so none
  at all. (Bug fixed: the stream once dropped the toggle for every phone game, so Ctrl/X never
  fired in Raiden / Tiger-Heli / Gemini Wing on a computer.)
- **Indicator**: a small label in the picture's corner, shown **only while on**, reading
  the existing `touch.autoFireOn`/`Off` strings (same wording as the phone, no new
  translations), reflecting slot 0 (the local player). It is shown in stream play as well as
  the play route.
- In **touch mode** the toggle is not wired (keys do nothing); touch keeps its own
  auto-fire.

## Implementation

All changes in `packages/web/`. No core patch, no protocol change, no relay change.

1. `input/autofire.ts` (new, pure — no DOM, no clock):
   - state: `on: boolean[4]`, `gate: { suppress, hold }[4]` (per-mode initial),
     `tick` counter, `prevX: boolean[4]`;
   - `toggle`, `keyboardToggle(code)` (`ControlLeft` → slot 0), `gamepadToggle(slot, x)`
     (rising edge; `prevX` reset when the slot's live pad changes), `b1For(slot)`,
     `setGate(slot, gate)`, `advance()` (per sample tick).
2. `input/sample.ts`: `sampleFrameInputs` takes the auto-fire state as an option; ORs
   `b1For(slot)` into each slot's mask and runs the gamepad X edge detection (it already
   sees each live pad and resets per-slot state when the pad changes).
3. `input/keyboard.ts`: `attachKeyboard` gains an optional `onKeyEdge(code)` callback,
   fired on `keydown` with `!event.repeat`.
4. `app/autofire-gate.ts` (new): per game frame, for the managed slots,
   `map.read(core, slot)` → `{ suppress: naming || !acts, hold: holdFire }`; reuses an
   exported `canAct(map, state)` helper from `touch-game.ts` (extracted from
   `createTouchPlayer`'s private `acts`).
5. `app/solo-game.ts`: `inputs` may be `FrameInputs | ((frame) => FrameInputs)`; resolved
   at the frame boundary (where the gate update runs).
6. `app/app.ts` (non-touch branch only): build the auto-fire state, wire
   `ControlLeft` edge → toggle + indicator, wrap the frame loop so the gate updates at the
   frame boundary (solo: the provider; netplay: the `LocalInput` function form), mount the
   indicator label.
7. `input/bindings.ts`: default gamepad **b3 loses button 2** (X) — b3 is `[]` by default.
8. Tests updated where they pin the old default (bindings/gamepad tests, sample tests,
   solo-game tests) plus new coverage; `docs/contracts/input-packet.md` and README notes if
   they state the default mapping.

## Determinism (golden rule 1)

- The toggle state and the gate are **host-local observations**. What crosses the wire is
  still only the per-frame mask (contract unchanged); the verifier replays the recorded
  masks, so every peer and the server see the same inputs.
- The gate is a read-only memory read of the local core; it never feeds `core.step` — the
  same pattern as the phone path.
- No wall clock, no `Math.random` anywhere on this path.
- Known side note: with auto-fire on, a player's input stream is periodic, which T36's
  anti-cheat heuristics may flag as an inhuman pattern. T36 is advisory only (no score or
  status change); no action.

## Tests

- Unit (`autofire.ts`): edge semantics (repeat filtered, held X single toggle, pad-change
  reset); gate combinations (naming → 0, hold → b1, acts → 2/2 rhythm, off → 0, guest gate
  → plain rhythm); per-slot isolation.
- Unit (`sample.ts`): b1 OR'd per slot, gamepad X edge toggles the right slot, keyboard
  slots unaffected when off; `keyboard.ts`: `onKeyEdge` fires once per physical press;
  `solo-game.ts`: per-frame provider form; `bindings.ts`: default b3 has no button 2.
- e2e (real core + ROM, play-alone pattern): boot TwinBee, press Left Ctrl, assert through
  the dev hook `__WMA_INPUTS__` that b1 alternates in the sampled mask, and stops after a
  second press.
- Gates: `pnpm --filter @wma/web typecheck`, `pnpm --filter @wma/web test`,
  `pnpm lint`, `pnpm --filter @wma/e2e typecheck`.

## Out of scope

- Remapping the toggle (fixed to Left Ctrl / X, per the request); a per-player indicator in
  local 4-player; telling stream guests the host's game state; changing the phone's
  auto-fire.
