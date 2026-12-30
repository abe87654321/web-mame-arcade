import { PLAYER_SLOTS } from "@wma/protocol";
import type { FrameInputs } from "../core/types";
import { TOGGLE_PAD_BUTTON, type AutofireState } from "./autofire";
import { toWireMask } from "./buttons";
import type { InputDevice, InputConfig } from "./bindings";
import { sameDevice } from "./devices";
import {
  createAxisState,
  playerMaskFromPad,
  type AxisOptions,
  type AxisState,
  type GamepadLike,
} from "./gamepad";
import { playerMaskFromKeys, type KeyState } from "./keyboard";

/**
 * Assemble one FrameInputs tuple per animation frame from the local devices
 * (T12). Each slot's assigned device contributes its own mask; slots with no
 * device are zero. Axis hysteresis state is kept per slot and reset whenever a
 * slot's device changes, so a freshly assigned pad cannot inherit stale
 * directions from the device it replaced.
 */

export interface SampleState {
  axes: AxisState[];
  devices: (InputDevice | null)[];
  /** Index of the live gamepad sampled in each slot last frame, or null. */
  live: (number | null)[];
}

export function createSampleState(): SampleState {
  return {
    axes: Array.from({ length: PLAYER_SLOTS }, createAxisState),
    devices: Array.from({ length: PLAYER_SLOTS }, () => null),
    live: Array.from({ length: PLAYER_SLOTS }, () => null),
  };
}

function sameSlotDevice(
  a: InputDevice | null,
  b: InputDevice | null,
): boolean {
  if (a === null || b === null) return a === b;
  return sameDevice(a, b);
}

function findGamepad(
  gamepads: readonly (GamepadLike | null)[],
  index: number,
): GamepadLike | null {
  for (const gamepad of gamepads) {
    if (gamepad && gamepad.index === index) return gamepad;
  }
  return null;
}

export function sampleFrameInputs(
  room: InputConfig,
  keys: KeyState,
  gamepads: readonly (GamepadLike | null)[],
  state: SampleState,
  options?: AxisOptions,
  autofire?: AutofireState,
): FrameInputs {
  const pressed = keys.pressed();
  const masks = Array.from({ length: PLAYER_SLOTS }, (_, slot) => {
    const device = room.devices[slot] ?? null;
    const bindings = room.players[slot];
    if (!sameSlotDevice(state.devices[slot] ?? null, device)) {
      state.devices[slot] = device;
      state.axes[slot] = createAxisState();
      state.live[slot] = null;
      autofire?.padChanged(slot);
    }
    if (!bindings) return autofire?.b1(slot) ?? 0;
    // The keyboard is always live from its key bindings, so a player can use
    // the keyboard AND an assigned gamepad at the same time; an assigned pad
    // adds its own bits on top.
    let mask = playerMaskFromKeys(bindings, pressed);
    if (device?.kind === "gamepad") {
      const gamepad = findGamepad(gamepads, device.index);
      // `navigator.getGamepads()` already returns only connected pads (null for
      // empty slots); some Gamepad objects lack a usable `connected` flag, so
      // do not gate on it.
      const live = gamepad ?? null;
      const liveId = live ? live.index : null;
      // Reset when the live pad appears/disappears or is replaced, so a
      // reconnect at the same index cannot inherit stale axis directions.
      if ((state.live[slot] ?? null) !== liveId) {
        state.live[slot] = liveId;
        state.axes[slot] = createAxisState();
        autofire?.padChanged(slot);
      }
      if (live) {
        const axisState = state.axes[slot] ?? createAxisState();
        state.axes[slot] = axisState;
        // The pad's X toggles this slot's auto-fire on its rising edge.
        autofire?.padSample(slot, live.buttons[TOGGLE_PAD_BUTTON]?.pressed ?? false);
        mask |= playerMaskFromPad(bindings, live, axisState, options);
      }
    }
    // Auto-fire taps b1 into the slot's own mask (host-local; the mask is all
    // that reaches the wire).
    mask |= autofire?.b1(slot) ?? 0;
    return mask;
  });
  autofire?.sampleTick();
  return [
    toWireMask(masks[0] ?? 0),
    toWireMask(masks[1] ?? 0),
    toWireMask(masks[2] ?? 0),
    toWireMask(masks[3] ?? 0),
  ];
}
