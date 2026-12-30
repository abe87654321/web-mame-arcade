# Plan: auto-fire toggle for keyboard and gamepad

**Spec:** `docs/superpowers/specs/2026-12-30-autofire-toggle-design.md` (approved 2026-12-30)
**Branch:** `feat/autofire` (already open, from `main` @ `3efdffe`)

A switch that makes the page's fire button (b1, `0x0010`) auto-tap for a player slot:
left Ctrl toggles the keyboard player (local slot 0), the gamepad's X button (standard
mapping, index 2) toggles the slot its pad is assigned to. While on, b1 is tapped
2 frames on / 2 off (the phone's rhythm, `rhythm % 4 < 2`), except Guerrilla War's
tank mode, which holds b1. Gating is game-aware (approach B): every game frame the
local core is read (the touch maps' `read`) and auto-fire is suppressed on name-entry
screens and wherever there is nothing to act with.

**How it wires together (the load-bearing shape):**

- The per-slot toggle state + rhythm live in a pure module, `input/autofire.ts`.
- `sampleFrameInputs` ORs the slot's b1 bit into the sampled mask (rAF domain, the
  rhythm counter advances once per sample tick). The sampled mask is the only thing
  that reaches the solo loop, the netplay match (`current[0]`), and the stream —
  so no loop needs to change for the *firing* itself.
- The game-aware gate is the only per-game-frame work. It is updated:
  - solo: by a new `onFrame` hook on `createSoloGame`, at the step boundary;
  - netplay: inside the match's `LocalInput` function form (the same pattern the
    touch path uses), keyed by frame number so re-evaluation is idempotent;
  - stream: not at all — stream play has no gate (plain rhythm), the guest has no
    local core to read.
- What crosses the wire stays the per-frame mask (contract unchanged); toggle state,
  gate, rhythm are host-local observations. No core patch, no protocol change, no
  clock/randomness on the path.

**Ground rules for every task:** TDD (test first, watch it fail, implement, green);
one commit per task; `pnpm --filter @wma/web typecheck && pnpm --filter @wma/web test`
green before the next task.

---

## Task 1 — `input/autofire.ts`: the pure state module

**New file** `packages/web/src/input/autofire.ts`:

```ts
import { BUTTON_BITS, PLAYER_SLOTS } from "@wma/protocol";

/** Per-frame game-state gate for one slot (approach B). */
export interface AutofireGate {
  /** No firing at all: a name-entry screen, or nothing to act with. */
  suppress: boolean;
  /** b1 held on every frame (Guerrilla War's tank: tapping costs shells). */
  hold: boolean;
}

/** The fixed keyboard key that toggles auto-fire for the keyboard player. */
export const TOGGLE_KEY = "ControlLeft";
/** The standard-mapping gamepad button (X) that toggles auto-fire. */
export const TOGGLE_PAD_BUTTON = 2;

export interface AutofireOptions {
  /**
   * Slots gated by game state; they start suppressed (no fire before the first
   * gate read). Every other slot starts with no gate at all (plain rhythm).
   * Default: [0, 1].
   */
  managed?: readonly number[];
  /** Called after a slot's on/off state flips. */
  onChange?: (slot: number, on: boolean) => void;
}

export interface AutofireState {
  /** Flip a slot's auto-fire. */
  toggle(slot: number): void;
  /** A keyboard key edge; true if it toggled a slot. */
  keyToggle(code: string): boolean;
  /** Feed the slot's live pad X state; toggles on the rising edge. */
  padSample(slot: number, xPressed: boolean): void;
  /** The slot's live pad changed: forget the X state (first sample cannot toggle). */
  padChanged(slot: number): void;
  /** The slot's b1 contribution to its mask right now. */
  b1(slot: number): number;
  /** Set the slot's per-frame gate; null means no gate (plain rhythm). */
  setGate(slot: number, gate: AutofireGate | null): void;
  /** One sample tick: advance the tap rhythm. */
  sampleTick(): void;
  isOn(slot: number): boolean;
  anyOn(): boolean;
}

export function createAutofireState(options?: AutofireOptions): AutofireState
```

Semantics (all in the closure over `on: boolean[PLAYER_SLOTS]`,
`gate: (AutofireGate | null)[PLAYER_SLOTS]`, `tickCount: number`,
`prevX: (boolean | null)[PLAYER_SLOTS]`):

- `on` starts all false. `gate` starts `{suppress:true, hold:false}` for slots in
  `managed` (default `[0,1]`) and `null` for the rest.
- `toggle(slot)`: flip `on[slot]`, call `onChange?.(slot, on[slot])`.
- `keyToggle(code)`: `code === TOGGLE_KEY` → `toggle(0)`, return true; else false.
  (Right Ctrl never toggles; the key is fixed, per the spec.)
- `padSample(slot, x)`: `prevX[slot] === null` → set `prevX[slot] = x`, no toggle
  (a pad connected with X already held must not toggle). Else if `x && !prevX[slot]`
  → `toggle(slot)`. Then `prevX[slot] = x`. A held X toggles exactly once.
- `padChanged(slot)`: `prevX[slot] = null`.
- `b1(slot)`:
  ```
  !on[slot]                        → 0
  gate && gate.suppress            → 0
  gate && gate.hold                → BUTTON_BITS.b1
  otherwise (no gate or no hold)   → (tickCount % 4 < 2) ? BUTTON_BITS.b1 : 0
  ```
- `sampleTick()`: `tickCount += 1`.
- `anyOn()` / `isOn(slot)`: obvious.

**Test** `packages/web/src/input/autofire.test.ts` (new):
- off → `b1` 0 for all four slots regardless of gates/ticks.
- on, no gate (plain): `b1` follows the rhythm `tickCount % 4 < 2` over 8 `sampleTick()`s
  (on, on, off, off, …); changing `on` does not reset the phase.
- on + `{suppress:true}` → 0 even on an "on" tick; back to a plain gate → rhythm resumes.
- on + `{hold:true}` → b1 on every tick.
- per-slot isolation: slot 1 on/off and gate never affect slot 0's `b1`.
- `keyToggle("ControlLeft")` toggles slot 0 (returns true); `keyToggle("ControlRight")`
  and `keyToggle("KeyZ")` do nothing (return false).
- `padSample` edges: first sample with X held → no toggle; release+press → toggle;
  holding → no further toggles; `padChanged` makes the next sample re-arm without
  toggling even if X is held.
- initial gates: default options → slots 0/1 suppressed, slots 2/3 plain (b1 rhythm
  works for slot 2 immediately); `{ managed: [0] }` → only slot 0 suppressed;
  `{ managed: [] }` → all plain.
- `onChange` fires with the new value on each flip, from both `toggle` and the edge paths.

Commit: `input: pure auto-fire state (toggle, rhythm, gate)`.

## Task 2 — keyboard key-edge hook

**Edit** `packages/web/src/input/keyboard.ts`:
- `AttachKeyboardOptions` gains `onKeyEdge?: (code: string) => void`.
- In `onDown`, after `state.press` and the preventDefault: `if (!event.repeat) options.onKeyEdge?.(event.code);`
- No `preventDefault` for ControlLeft anywhere: Ctrl alone has no browser default, and
  blanket-preventing it would eat the user's Ctrl shortcuts.

**Test** — extend `packages/web/src/input/keyboard.test.ts`:
- a `keydown` (repeat false) fires `onKeyEdge` with the code;
- a `keydown` with `repeat: true` does not fire it (the `KeyboardEvent` in these tests
  is constructed the way the existing tests build them — match their pattern);
- `keyup` and `blur` never fire it; `state.press/release` behaviour is unchanged.

Commit: `input: fire a key-edge callback on non-repeat keydown`.

## Task 3 — `sampleFrameInputs` consumes the auto-fire state

**Edit** `packages/web/src/input/sample.ts`:
- New optional last parameter: `autofire?: AutofireState` (import from `./autofire`,
  re-export nothing new from `input/index.ts` — or do re-export `createAutofireState`,
  `AutofireState`, `AutofireGate`, `TOGGLE_KEY`, `TOGGLE_PAD_BUTTON` if `app.ts`
  importing from `../input/autofire` directly is awkward; decide by keeping imports
  tidy, either is fine).
- In the per-slot loop:
  - where the slot's device changes (the `sameSlotDevice` reset block) and where the
    live pad id changes (the `state.live[slot] !== liveId` reset block): call
    `autofire?.padChanged(slot)`.
  - inside `if (live)`: `autofire?.padSample(slot, live.buttons[TOGGLE_PAD_BUTTON]?.pressed ?? false);`
  - the b1 bit is ORed into the slot's mask at **every** exit: the `if (!bindings)
    return 0` becomes `return autofire?.b1(slot) ?? 0`, and the final `return mask`
    becomes `mask |= autofire?.b1(slot) ?? 0; return mask;` (apply the OR on both
    the keyboard-only and keyboard+pad paths — it is computed once per slot either way).
- After the loop: `autofire?.sampleTick();`

**Test** — extend `packages/web/src/input/sample.test.ts` (real `createAutofireState`,
fake pads the file already fakes):
- without `autofire`: masks identical to today (existing tests stay green).
- autofire on (plain gate) for slot 0: sampled mask includes `0x0010` on "on" ticks and
  not on "off" ticks as `sampleFrameInputs` is called repeatedly.
- slot 1 gated suppress → its mask never gains b1 even when on.
- a live pad on slot 1 with button 2 pressed once (edge) turns slot 1's auto-fire on;
  a pad with X held from the first sample does not.
- replacing the live pad (different index) re-arms the edge without toggling.

Commit: `input: fold auto-fire b1 and the X edge into sampled masks`.

## Task 4 — X is no longer the default b3

**Edit** `packages/web/src/input/bindings.ts`: in `DEFAULT_GAMEPAD_BINDINGS` delete the
line `b3: [{ kind: "gamepadButton", index: 2 }]` (b3 defaults to empty; it stays
assignable in the Controls panel). Keyboard defaults are untouched (b3 = KeyC stays;
ControlLeft was unbound and stays unbound).

**Test** — update whichever of `input/bindings.test.ts` / `input/gamepad.test.ts` /
`input/remap.test.ts` pins the old default (grep for `index: 2`): the default b3 is now
`[]`; everything else in `DEFAULT_GAMEPAD_BINDINGS` unchanged (b1=0, b2=1, b4=3, …);
`DEFAULT_KEYBOARD_BINDINGS` unchanged.

Commit: `input: X is the auto-fire button, not the default b3`.

## Task 5 — the game-aware gate

**Edit** `packages/web/src/app/touch-game.ts`:
- lift the private `acts` expression (line ~97: `map.stick ? state.drives === true :
  state.ship !== null`) into an exported module-level
  `export function canAct(map: TouchGameMap, state: TouchGameState): boolean`;
  the private `acts` keeps calling it (behaviour identical).
- add `export` to the existing module-level `look` (line ~258).

**New file** `packages/web/src/app/autofire-gate.ts`:

```ts
import type { Core } from "../core/types";
import type { AutofireState } from "../input/autofire";
import { canAct, look } from "./touch-game";
import type { TouchGameMap } from "./touch-maps";

/**
 * The per-frame game-state gate for auto-fire (approach B): one read-only memory
 * read of the local core per frame, per managed slot. It never feeds core.step.
 */
export function createAutofireGate(deps: {
  core: Pick<Core, "readMemory">;
  map: TouchGameMap;
  state: AutofireState;
}): {
  /** Update a slot's gate from the game's current state. Best effort: a failed
   *  read (core still loading, capability missing) keeps the prior gate and
   *  never throws into the frame loop. */
  update(localSlot: number, gameSlot: number): void;
};
```

`update` body: `try { const s = look(map, core, gameSlot); if (s === null) return;
deps.state.setGate(localSlot, { suppress: s.naming === true || !canAct(map, s),
hold: s.holdFire === true }); } catch { /* keep the prior gate */ }`
(`look` rethrows `CoreCapabilityError`; that is caught here on purpose.)

**Test** `packages/web/src/app/autofire-gate.test.ts` (new; fake `core.readMemory`
and a minimal fake `TouchGameMap` whose `read` returns scripted `TouchGameState`s):
- playing state (ship set / drives, no naming, no holdFire) → gate
  `{suppress:false, hold:false}`;
- `naming: true` → `suppress: true`;
- no ship (and `drives` false for a stick map) → `suppress: true`;
- `holdFire: true` → `hold: true`;
- `read` returns null (other error) → gate unchanged, no throw;
- `read` throws `CoreCapabilityError` → gate unchanged, no throw;
- `update(1, 1)` never touches slot 0's gate.

Commit: `app: per-frame game-state gate for auto-fire`.

## Task 6 — solo loop: per-frame hook

**Edit** `packages/web/src/app/solo-game.ts`:
- `createSoloGame` deps gain `onFrame?: () => void` (doc: called at the boundary of
  every frame that will actually be stepped; not called while MAME is still
  building or while the pacer skips a refresh).
- in `tick`, between `if (pacer.due() === 0) return;` and `core.step(frame, inputs);`:
  `deps.onFrame?.();`

**Test** — extend `app/solo-game.test.ts`: `onFrame` is called exactly once per
stepped frame, in order, before the step; not called before the machine exists
(`debugInfo() === "no-machine"`) and not on a skipped (not-due) tick.

Commit: `app: solo loop fires a per-frame hook at the step boundary`.

## Task 7 — play controller: wire the state to the devices

**Edit** `packages/web/src/app/play-controller.ts`:
- `PlayDeps` gains `autofire?: AutofireState` (doc: the page's auto-fire state;
  absent in touch mode, where the finger controls own auto-fire).
- the `attachKeyboard` call passes
  `...(deps.autofire ? { onKeyEdge: (code: string) => deps.autofire!.keyToggle(code) } : {})`.
- the `sampleFrameInputs` call appends `deps.autofire` as the last argument.

**Test** — extend `app/play-controller.test.ts` (it already fakes the keyboard
target and the scheduler):
- with an `autofire` state, dispatching a non-repeat `keydown` ControlLeft on the
  fake target turns slot 0's auto-fire on; a repeat event does not flip it back;
- the sampled `inputs()` masks carry the b1 bit per the rhythm while on;
- no `autofire` dep → behaviour identical to before (existing tests stay green).

Commit: `app: play controller drives the auto-fire state`.

## Task 8 — app wiring: gate, indicator, stream, CSS, README

**Edit** `packages/web/src/app/app.ts`, play route (inside the
`void loadCore(...).then((core) => { ... })` block, non-touch branch only):

1. Indicator first (the callback references it):
   ```ts
   const indicator = deps.env.doc.createElement("div");
   indicator.className = "autofire-indicator";
   const syncIndicator = (): void => {
     indicator.className = autofire.isOn(0) ? "autofire-indicator on" : "autofire-indicator";
     indicator.textContent = autofire.isOn(0) ? t()("touch.autoFireOn") : "";
   };
   ```
   Appended to `deps.env.root` (same place as `screenUi`, `lobbyHost` — the route
   teardown clears them; no separate cleanup needed).
2. State + gate (after `frameLoop` is known, i.e. after the `touchScreen && touchMap`
   block that may replace it — but **before** `createPlayController`):
   ```ts
   const autofire = createAutofireState({
     managed: running ? [0] : [0, 1], // netplay sends only local slot 0
     onChange: () => syncIndicator(),
   });
   const gateMap = TOUCH_GAMES[entry.driver];
   const gate = gateMap ? createAutofireGate({ core, map: gateMap, state: autofire }) : null;
   if (!gate) { autofire.setGate(0, null); autofire.setGate(1, null); } // plain rhythm
   ```
3. Solo: the `createSoloGame` call gains, when `gate`:
   ```ts
   onFrame: () => { for (const s of [0, 1]) if (autofire.isOn(s)) gate!.update(s, s); }
   ```
4. Netplay: when `running && gate`, replace `frameLoop` (the match) with the wrapper —
   the touch block's existing pattern:
   ```ts
   const match = running;
   let lastGate = -1;
   frameLoop = {
     tick: (held) =>
       match.tick((frame) => {
         if (frame !== lastGate) {
           lastGate = frame;
           if (autofire.isOn(0)) {
             gate!.update(0, match.lobby().players.find((p) => p.self)?.slot ?? 0);
           }
         }
         return held;
       }),
   };
   ```
   (b1 needs no wrapper work: it is already in `held` from `sampleFrameInputs`.)
5. Pass `autofire` into the `createPlayController` call (line ~1303):
   `...(autofire ? { autofire } : {})` — always present in the non-touch branch, so
   just `autofire,`. In touch mode (`touchScreen && touchMap`) the state is never
   created and never passed — CtrlLeft does nothing there, by design.
6. Stream (`startInput`, line ~680): when `!touchMap`, create
   `createAutofireState({ managed: [] })` (all slots plain rhythm — neither a guest
   nor the host's frame loop here can read the game) and pass it to
   `createPlayController`. The stream's `lockstep.tick` stays as is (its `mask` is
   `current[0]`, which already carries b1).

**Edit** `packages/web/index.html` — after the `.touch-fire` block (line ~180):
```css
/* Keyboard/gamepad auto-fire (left Ctrl / X): shown only while on. */
.autofire-indicator {
  display: none;
  position: fixed;
  top: 16px;
  right: 16px;
  z-index: 6;
  pointer-events: none;
  font: 700 13px/1 var(--font-body);
}
.autofire-indicator.on {
  display: block;
  padding: 9px 8px;
  border-radius: var(--radius-md);
  background: rgba(0, 0, 0, 0.72);
  color: var(--on-canvas);
  animation: touch-fire 0.5s;
}
```
(No new i18n keys: the label reuses `touch.autoFireOn`, already in all six dicts.)

**Edit** `README.md` feature bullet "Play in the browser" (line ~29): append an
auto-fire mention — e.g. "…remappable controls, and an auto-fire toggle (left Ctrl,
or the gamepad's X button)."

**Test:** the existing `app/app.test.ts` suite must stay green (it renders routes with
stand-in cores; `TOUCH_GAMES[entry.driver]` exists for every catalogue driver, and the
fakes lack `readMemory` only where `Core` is minimal — the gate's catch keeps the
frame loop alive; if an app.test fake lacks `readMemory` entirely, `look` throws
`CoreCapabilityError`, which the gate swallows — verify, don't assume).

Commit: `app: auto-fire toggle in play and stream, with indicator`.

## Task 9 — real-core e2e

**New file** `e2e/autofire.e2e.ts`, modelled on `e2e/play-alone.e2e.ts` (same
`PlayWindow` shape, same `test.skip` on missing core/ROM so CI stays green, same
`addInitScript` simulated pad for the gamepad test). It reads what the **game** saw
through the core's state dump (`_netplay_debug_state`), like play-alone — no
`devOverlay` dependency. Two helpers, parameterised by player port:

```ts
const portBits = (page: Page, player: 0 | 1, onlyDown: boolean): Promise<number[]>;
// regex `^F b=(\d+) p=${player} .*\\blast=(\d)` over the dump, as play-alone does for p=0
```

Test 1 — `raiden: left Ctrl toggles auto-fire` (keyboard, player 1):
1. `goto /#/game/raiden`; poll `emulatedSeconds > 1` (title screen).
2. Press+release ControlLeft (one edge → on). Wait 500 ms. Assert port 0 is `[]` —
   the gate suppresses on the title (the whole point of approach B).
3. Insert a coin (Digit5 press/release) and start (Digit1 press/release).
4. `expect.poll(() => portBits(page, 0, true)).toContain(0x0010)` — the ship fires on
   its own (20 s poll timeout covers the ship spawn).
5. Press+release ControlLeft again (off). `expect.poll(() => portBits(page, 0, true)).toEqual([])`.

Test 2 — `raiden: the gamepad's X toggles auto-fire` (player 2, simulated pad):
1. Same pad init script as play-alone (index 0, 17 buttons, mapping "standard"). The
   pad auto-assigns to slot 1 (P1 keeps the default keyboard).
2. Boot; set pad button 2 pressed, wait 200 ms, release (one rising edge → slot 1 on).
   Port 1 stays `[]` on the title (gate).
3. Player 2 joins with its own coin and start: set pad buttons 8 and 9 pressed,
   hold ~200 ms, release.
4. `expect.poll(() => portBits(page, 1, true)).toContain(0x0010)` — P2's ship fires
   while P1's port 0 stays `[]` (per-slot isolation, assert both).
5. Press+release pad button 2 again (off). `expect.poll(..., 1, true) → toEqual([])`.

If raiden's 2P join flow proves uncooperative (P2 never gets a ship), adapt with
evidence: the fallback is driving the same flow through the pad for a driver whose
solo start is simpler — do not weaken the assertions (suppression on the title and
per-slot isolation must stay covered by some driver).

Commit: `e2e: real-core auto-fire toggle (Ctrl and X)`.

## Task 10 — the gate

1. `pnpm --filter @wma/web typecheck && pnpm --filter @wma/web test`
2. `pnpm lint`
3. `pnpm --filter @wma/e2e typecheck`
4. `pnpm test` (whole repo unit, nothing else should move)
5. `pnpm --filter @wma/e2e test:e2e autofire.e2e.ts` (real core + ROM, local)
6. `pnpm --filter @wma/e2e test:e2e play-alone.e2e.ts` (all twelve drivers — its
   ControlLeft/AltLeft block (line ~126) asserts MAME's own fire keys do not play;
   with the toggle, CtrlLeft now turns auto-fire **on** but the title-screen gate
   must keep b1 off for every one of the twelve. If any driver reports a ship on its
   title screen, the gate's `acts` read is wrong for that driver — fix the map read,
   do not special-case the test.)
7. Fix whatever the evidence shows; rerun until clean. Final commit if there are
   follow-ups: `autofire: fixes from the real-core gate`.

---

## Notes for the implementer

- **Determinism (golden rule 1):** the only wire artifact is the per-frame mask. The
  rhythm counter advances per rAF sample tick, so the recorded tap cadence aliases
  with the display's refresh rate — accepted by the spec (a human tapping is no more
  regular, and T36's anti-cheat is advisory-only).
- **Netplay:** the `LocalInput` function must stay effectively pure (it can be
  re-evaluated in rollback/resync paths). The gate update inside it is keyed by frame
  number and is read-only; the return value is the sampled mask, unchanged.
- **Ordering in `sampleFrameInputs`:** compute every slot's mask (with b1 ORed and the
  pad edge sampled), *then* `sampleTick()` — so one sample's masks share one rhythm
  value.
- `look` catches non-capability errors and returns null; the gate treats null as
  "not yet readable" and keeps the prior gate. The initial managed gate is
  suppressed, so nothing fires before the first successful read.
- Touch mode (phone) is untouched: no `autofire` state is created there, so CtrlLeft
  and X are inert in finger play, and the touch double-tap auto-fire keeps working.
