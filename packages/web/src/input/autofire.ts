import { BUTTON_BITS, PLAYER_SLOTS } from "@wma/protocol";

/**
 * The page's auto-fire switch (left Ctrl / the gamepad's X). One state per
 * player slot: a press toggles it, and while on the slot's b1 bit is tapped on
 * a fixed rhythm, like the phone's double-tap auto-fire, except where the
 * per-frame game gate says to hold b1 or to keep quiet (a name-entry screen,
 * or nothing to act with).
 *
 * This is host-local state: the toggle, the rhythm and the gate never cross
 * the wire, only the resulting per-frame mask does, so it cannot desync
 * peers. Nothing here reads a clock; the rhythm advances once per sample tick.
 */

/** Per-frame game-state gate for one slot. */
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

export function createAutofireState(options?: AutofireOptions): AutofireState {
  const managed = options?.managed ?? [0, 1];
  const on: boolean[] = Array.from({ length: PLAYER_SLOTS }, () => false);
  const gate: (AutofireGate | null)[] = Array.from(
    { length: PLAYER_SLOTS },
    (_, slot) => (managed.includes(slot) ? { suppress: true, hold: false } : null),
  );
  /** How far into the tap rhythm the next sample is. */
  let tick = 0;
  /** The last X reading per slot; null until the pad's first sample. */
  const prevX: (boolean | null)[] = Array.from({ length: PLAYER_SLOTS }, () => null);

  const toggle = (slot: number): void => {
    on[slot] = !on[slot];
    options?.onChange?.(slot, on[slot]);
  };

  return {
    toggle,
    keyToggle: (code) => {
      if (code !== TOGGLE_KEY) return false;
      toggle(0);
      return true;
    },
    padSample: (slot, xPressed) => {
      if (prevX[slot] === null) {
        // The pad's first sample (a fresh connection may already hold X):
        // re-arm instead of toggling.
        prevX[slot] = xPressed;
        return;
      }
      if (xPressed && !prevX[slot]) toggle(slot);
      prevX[slot] = xPressed;
    },
    padChanged: (slot) => {
      prevX[slot] = null;
    },
    b1: (slot) => {
      if (!on[slot]) return 0;
      const g = gate[slot];
      if (g) {
        if (g.suppress) return 0;
        if (g.hold) return BUTTON_BITS.b1;
      }
      // These games fire once per press, so automatic fire is quick tapping.
      return tick % 4 < 2 ? BUTTON_BITS.b1 : 0;
    },
    setGate: (slot, value) => {
      gate[slot] = value;
    },
    sampleTick: () => {
      tick += 1;
    },
    isOn: (slot) => on[slot] === true,
    anyOn: () => on.some((isOn) => isOn),
  };
}
