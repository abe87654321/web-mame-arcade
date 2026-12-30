import { describe, expect, it } from "vitest";
import { BUTTON_BITS, PLAYER_SLOTS } from "@wma/protocol";
import {
  DEFAULT_GAMEPAD_BINDINGS,
  DEFAULT_KEYBOARD_BINDINGS,
  mergeBindings,
  playerBindings,
  type InputConfig,
} from "./bindings";
import { createAutofireState } from "./autofire";
import { createKeyState } from "./keyboard";
import { createSampleState, sampleFrameInputs } from "./sample";
import type { GamepadLike } from "./gamepad";

// P1 is assigned a gamepad but keeps the keyboard bindings, so both devices
// drive slot 0 (keyboard + pad together).
const config: InputConfig = {
  version: 1,
  devices: [{ kind: "gamepad", index: 0 }, null, null, null],
  players: [
    mergeBindings(DEFAULT_KEYBOARD_BINDINGS, DEFAULT_GAMEPAD_BINDINGS),
    ...Array.from({ length: PLAYER_SLOTS - 1 }, () => playerBindings({})),
  ],
};

function pad(overrides: Partial<GamepadLike> = {}): GamepadLike {
  return {
    index: 0,
    mapping: "standard",
    connected: true,
    axes: [0, 0, 0, 0],
    buttons: Array.from({ length: 16 }, () => ({ pressed: false, value: 0 })),
    ...overrides,
  };
}

describe("sampleFrameInputs on a gamepad slot", () => {
  it("reads the gamepad's button", () => {
    const buttons = pad().buttons.map((b, i) =>
      i === 0 ? { pressed: true, value: 1 } : b,
    );
    const mask = sampleFrameInputs(config, createKeyState(), [{ ...pad(), buttons }], createSampleState());
    expect(mask[0]).toBe(BUTTON_BITS.b1);
  });

  it("also reads the keyboard when a pad is assigned", () => {
    const keys = createKeyState();
    keys.press("ArrowRight");
    const mask = sampleFrameInputs(config, keys, [], createSampleState());
    expect(mask[0]).toBe(BUTTON_BITS.right);
  });

  it("ORs keyboard and gamepad together", () => {
    const keys = createKeyState();
    keys.press("ArrowRight");
    const buttons = pad().buttons.map((b, i) =>
      i === 0 ? { pressed: true, value: 1 } : b,
    );
    const mask = sampleFrameInputs(config, keys, [{ ...pad(), buttons }], createSampleState());
    expect(mask[0]).toBe(BUTTON_BITS.right | BUTTON_BITS.b1);
  });
});

describe("sampleFrameInputs with auto-fire", () => {
  /** A slot-1 pad, X pressed. */
  function padWithX(index: number, x: boolean): GamepadLike {
    return {
      ...pad(),
      index,
      buttons: pad().buttons.map((b, i) =>
        i === 2 ? { pressed: x, value: x ? 1 : 0 } : b,
      ),
    };
  }
  const padSlot = (index: number): InputConfig => ({
    version: 1,
    devices: [null, { kind: "gamepad", index }, null, null],
    players: Array.from({ length: PLAYER_SLOTS }, () => playerBindings({})),
  });

  it("taps b1 into the slot's mask on the rhythm while on, plain-gated", () => {
    const autofire = createAutofireState({ managed: [] });
    autofire.toggle(0);
    const state = createSampleState();
    const masks = [0, 1, 2, 3, 4, 5].map(
      () => sampleFrameInputs(config, createKeyState(), [], state, undefined, autofire)[0] ?? 0,
    );
    expect(masks).toEqual([
      BUTTON_BITS.b1,
      BUTTON_BITS.b1,
      0,
      0,
      BUTTON_BITS.b1,
      BUTTON_BITS.b1,
    ]);
  });

  it("adds nothing while every slot is off", () => {
    const autofire = createAutofireState();
    const state = createSampleState();
    for (let tick = 0; tick < 4; tick += 1) {
      const mask = sampleFrameInputs(config, createKeyState(), [], state, undefined, autofire);
      expect([...mask]).toEqual([0, 0, 0, 0]);
    }
  });

  it("keeps a suppressed slot quiet until its gate opens", () => {
    const autofire = createAutofireState();
    autofire.toggle(1);
    const state = createSampleState();
    for (let tick = 0; tick < 4; tick += 1) {
      expect(sampleFrameInputs(config, createKeyState(), [], state, undefined, autofire)[1]).toBe(0);
    }
    autofire.setGate(1, null);
    const seen = [0, 1, 2, 3].map(
      () => sampleFrameInputs(config, createKeyState(), [], state, undefined, autofire)[1] ?? 0,
    );
    expect(seen.some((mask) => mask === BUTTON_BITS.b1)).toBe(true);
  });

  it("toggles a slot on the rising edge of its live pad's X", () => {
    const autofire = createAutofireState({ managed: [] });
    const state = createSampleState();
    const cfg = padSlot(0);
    // The pad's first sample already holds X: it arms, it does not toggle.
    sampleFrameInputs(cfg, createKeyState(), [padWithX(0, true)], state, undefined, autofire);
    expect(autofire.isOn(1)).toBe(false);
    sampleFrameInputs(cfg, createKeyState(), [padWithX(0, false)], state, undefined, autofire);
    sampleFrameInputs(cfg, createKeyState(), [padWithX(0, true)], state, undefined, autofire);
    expect(autofire.isOn(1)).toBe(true);
    // Held: no further toggles, and b1 appears on the rhythm.
    sampleFrameInputs(cfg, createKeyState(), [padWithX(0, true)], state, undefined, autofire);
    expect(autofire.isOn(1)).toBe(true);
    const seen = [0, 1, 2, 3].map(
      () => sampleFrameInputs(cfg, createKeyState(), [padWithX(0, true)], state, undefined, autofire)[1] ?? 0,
    );
    expect(seen.some((mask) => mask === BUTTON_BITS.b1)).toBe(true);
  });

  it("re-arms without toggling when the slot's pad is replaced", () => {
    const autofire = createAutofireState({ managed: [] });
    const state = createSampleState();
    let cfg = padSlot(0);
    sampleFrameInputs(cfg, createKeyState(), [padWithX(0, true)], state, undefined, autofire);
    // The pad goes away and a different one (new index) is assigned to the slot.
    sampleFrameInputs(cfg, createKeyState(), [null], state, undefined, autofire);
    cfg = padSlot(1);
    sampleFrameInputs(cfg, createKeyState(), [padWithX(1, true)], state, undefined, autofire);
    expect(autofire.isOn(1)).toBe(false);
    // The new pad's own edge can toggle.
    sampleFrameInputs(cfg, createKeyState(), [padWithX(1, false)], state, undefined, autofire);
    sampleFrameInputs(cfg, createKeyState(), [padWithX(1, true)], state, undefined, autofire);
    expect(autofire.isOn(1)).toBe(true);
  });
});
