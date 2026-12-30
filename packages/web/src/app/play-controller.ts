import type { Core, FrameInputs } from "../core/types";
import type { GameEntry } from "../catalogue";
import {
  DEFAULT_INPUT_CONFIG,
  emptyFrameInputs,
  type Binding,
  type InputConfig,
} from "../input/bindings";
import type { GamepadsProvider } from "../input/gamepad";
import {
  attachKeyboard,
  createKeyState,
  type KeyState,
  type KeyboardTarget,
} from "../input/keyboard";
import type { AutofireState } from "../input/autofire";
import { createSampleState, sampleFrameInputs } from "../input/sample";
import type { UiDocument, UiElement } from "../ui/view";

/**
 * Play-page controller (T13/T24). Boots the core, mounts its canvas and runs
 * one input-sampling tick per animation frame. The injected `lockstep` owns the
 * frame clock: each tick hands it the sampled buttons and it calls `core.step`.
 * Online that waits for every player's inputs; alone it is `createSoloGame`.
 * Sampling is stateless beyond axis hysteresis, and nothing here reads the
 * clock or randomness.
 */

export interface FrameScheduler {
  request(callback: () => void): number;
  cancel(handle: number): void;
}

/** requestAnimationFrame/cancelAnimationFrame adapter. */
export function browserScheduler(): FrameScheduler {
  return {
    request: (callback) => globalThis.requestAnimationFrame(() => callback()),
    cancel: (handle) => globalThis.cancelAnimationFrame(handle),
  };
}

export interface PlayDeps {
  /** Only booted and torn down here; a stream guest has none (T56). */
  core: Pick<Core, "load" | "destroy">;
  entry: GameEntry;
  document: UiDocument;
  scheduler: FrameScheduler;
  keyboard: KeyboardTarget;
  gamepads: GamepadsProvider;
  /**
   * Effective input config, or a getter for live re-assignment (device
   * hot-plug / the Controls panel); defaults to the built-in keyboard P1 config.
   */
  inputConfig?: InputConfig | (() => InputConfig);
  /** Called every frame with the sampled buttons per player slot. */
  onInputs?: (inputs: FrameInputs) => void;
  /**
   * The loop that drives `core.step` (T24), online or alone (T78). `inputs` has
   * the buttons of every local player, for a game shared on one computer.
   */
  lockstep?: { tick(localMask: number, inputs: FrameInputs): void };
  /**
   * The canvas the core already rendered into (mounted before boot). When
   * absent (tests), the controller creates one.
   */
  screen?: UiElement;
  /**
   * The page's auto-fire state (left Ctrl / the pad's X). Absent in touch
   * mode, where the finger controls own auto-fire.
   */
  autofire?: AutofireState;
  /** Status line sink (boot/errors). */
  onStatus?: (text: string) => void;
}

export interface PlayController {
  /** The canvas element to mount; MAME renders into it. */
  screen: UiElement;
  /** Latest sampled mask per player slot. */
  inputs(): FrameInputs;
  destroy(): void;
}

/** Key codes whose browser default (scrolling, shortcuts) must be suppressed. */
function boundKeyCodes(config: InputConfig): Set<string> {
  const codes = new Set<string>();
  for (const player of config.players) {
    for (const bindings of Object.values(player)) {
      for (const binding of bindings as Binding[]) {
        if (binding.kind === "key") codes.add(binding.code);
      }
    }
  }
  return codes;
}

export function createPlayController(deps: PlayDeps): PlayController {
  const getConfig = (): InputConfig =>
    typeof deps.inputConfig === "function"
      ? deps.inputConfig()
      : deps.inputConfig ?? DEFAULT_INPUT_CONFIG;
  const config = getConfig();
  const screen = deps.screen ?? deps.document.createElement("canvas");
  screen.className = "screen";

  const keys: KeyState = createKeyState();
  const autofire = deps.autofire;
  const detachKeys = attachKeyboard(deps.keyboard, keys, {
    preventDefaultFor: boundKeyCodes(config),
    // Left Ctrl toggles the keyboard player's auto-fire; the key is never
    // preventDefault'd, so the browser's Ctrl shortcuts keep working.
    ...(autofire
      ? { onKeyEdge: (code: string) => autofire.keyToggle(code) }
      : {}),
  });
  const sampleState = createSampleState();

  let current: FrameInputs = emptyFrameInputs();
  let handle: number | null = null;
  let running = true;

  const tick = (): void => {
    if (!running) return;
    current = sampleFrameInputs(getConfig(), keys, deps.gamepads.getGamepads(), sampleState, undefined, autofire);
    deps.onInputs?.(current);
    // Netplay: this browser's own controls come from the local slot-0 config;
    // the lockstep attributes them to our room slot.
    deps.lockstep?.tick(current[0] ?? 0, current);
    handle = deps.scheduler.request(tick);
  };

  void Promise.resolve(deps.core.load()).catch((error: unknown) => {
    deps.onStatus?.(`core error: ${String(error)}`);
  });
  deps.onStatus?.(`running ${deps.entry.title}`);
  handle = deps.scheduler.request(tick);

  return {
    screen,
    inputs: () => current,
    destroy: () => {
      running = false;
      if (handle !== null) deps.scheduler.cancel(handle);
      detachKeys();
      // The controller owns the booted core; stop MAME/Emscripten with it so a
      // route change cannot leave a background emulator running.
      deps.core.destroy();
    },
  };
}
