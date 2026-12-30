import { PLAYER_SLOTS, type Button } from "@wma/protocol";
import { type ViewNode } from "../ui/view";
import {
  ALL_BUTTONS,
  DEFAULT_GAMEPAD_BINDINGS,
  DEFAULT_KEYBOARD_BINDINGS,
  mergeBindings,
  resolveInputConfig,
  type Binding,
  type InputConfig,
  type InputDevice,
  type LocalInputConfig,
  type PlayerBindings,
} from "./bindings";
import { findConflicts, type Conflict } from "./devices";
import {
  rebind,
  resetSlot,
  saveLocalConfig,
  setDevice,
  setPlayerBindings,
  type StorageLike,
} from "./remap";
import { translate, type LocaleKey, type Translate, type TranslateVars } from "../i18n";

export { browserUiDocument, renderTree } from "../ui/view";
export type { UiDocument, UiElement, UiEvent, ViewNode } from "../ui/view";

/**
 * Remapping + device-assignment UI (T12). The controller owns this peer's local
 * overrides over the host/default config; the effective config is resolved on
 * demand. It is DOM-free (`view()` returns a plain tree, `renderTree` turns it
 * into elements through an injected UiDocument), so logic is unit-tested with a
 * fake DOM. Hot-plug events are handled here and surfaced as a status line.
 */

export function describeBinding(binding: Binding, t: Translate): string {
  if (binding.kind === "key") return t("remap.bindingKey", { code: binding.code });
  if (binding.kind === "gamepadButton")
    return t("remap.bindingPadButton", { index: binding.index });
  return t("remap.bindingPadAxis", { axis: binding.axis, dir: binding.dir });
}

export function describeDevice(device: InputDevice | null, t: Translate): string {
  if (device === null) return t("remap.deviceNone");
  if (device.kind === "keyboard") return t("remap.deviceKeyboard");
  return t("remap.deviceGamepad", { index: device.index });
}

export interface RemapUiOptions {
  /** Connected gamepad indices, for the assignment list. */
  gamepads?: readonly number[];
  /** Where this peer's local overrides are stored (per browser). */
  storage?: StorageLike;
  /** Called after every local change with the resolved config. */
  onChange?: (config: InputConfig) => void;
  /** Called after every local change; use to persist. */
  onSave?: (local: LocalInputConfig) => void;
  /**
   * The panel's translator, as a getter: the ui outlives one language, so the
   * page passes something that re-resolves the locale (`() => translate(locale.get())`).
   * Without it the panel stays English.
   */
  t?: () => Translate;
}

export interface CaptureTarget {
  slot: number;
  button: Button;
}

export interface RemapUi {
  /** Effective config: host/default layered with this peer's overrides. */
  config(): InputConfig;
  /** This peer's own overrides. */
  local(): LocalInputConfig;
  gamepads(): readonly number[];
  status(): string;
  conflicts(): Conflict[];
  capture(): CaptureTarget | null;
  beginCapture(slot: number, button: Button): void;
  cancelCapture(): void;
  captureBinding(binding: Binding): boolean;
  setDevice(slot: number, device: InputDevice | null): void;
  assignKeyboard(slot: number): void;
  resetSlot(slot: number): void;
  connectGamepad(index: number, preferredSlot?: number): void;
  disconnectGamepad(index: number): void;
  view(): ViewNode;
}

export function createRemapUi(
  hostDefault: InputConfig,
  local: LocalInputConfig,
  options: RemapUiOptions = {},
): RemapUi {
  let overrides = local;
  let pads = [...(options.gamepads ?? [])];
  // The status line is stored as key + vars, not a rendered sentence, so a
  // language switch repaints it in the new language.
  let status: { key: LocaleKey; vars?: TranslateVars } | null = null;
  let capture: CaptureTarget | null = null;

  const tr = (): Translate => options.t?.() ?? translate("en");
  const config = (): InputConfig => resolveInputConfig(hostDefault, overrides);

  // A slot's device and its button bindings must agree. The base config has
  // keyboard bindings on slot 0 and gamepad bindings on slots 1-3, so swapping
  // only the device would leave a pad feeding *keyboard* bindings (no input at
  // all). Assigning a device also selects that device kind's default bindings.
  // A gamepad slot keeps the keyboard bindings too, so keyboard and pad work
  // together (the sampler ORs both); see sample.ts.
  const bindingsFor = (device: InputDevice | null): PlayerBindings | undefined =>
    device === null
      ? undefined
      : device.kind === "keyboard"
        ? DEFAULT_KEYBOARD_BINDINGS
        : mergeBindings(DEFAULT_KEYBOARD_BINDINGS, DEFAULT_GAMEPAD_BINDINGS);
  const assignDevice = (slot: number, device: InputDevice | null): void => {
    // A physical pad belongs to exactly one slot: assigning it here takes it
    // from wherever it was (and that slot reverts to its default). This makes
    // "move gamepad 0 to P1" one click instead of clear-then-assign.
    if (device?.kind === "gamepad") {
      const resolved = config();
      for (let other = 0; other < PLAYER_SLOTS; other++) {
        if (other === slot) continue;
        const d = resolved.devices[other];
        if (d?.kind === "gamepad" && d.index === device.index) {
          overrides = resetSlot(overrides, other);
        }
      }
    }
    overrides = setDevice(overrides, slot, device);
    overrides = setPlayerBindings(overrides, slot, bindingsFor(device));
  };

  const commit = (): void => {
    if (options.storage) saveLocalConfig(options.storage, overrides);
    options.onSave?.(overrides);
    options.onChange?.(config());
  };

  const applyBinding = (binding: Binding): boolean => {
    if (!capture) return false;
    if (capture.slot < 0 || capture.slot >= PLAYER_SLOTS) {
      capture = null;
      return false;
    }
    const device = config().devices[capture.slot] ?? null;
    const kind =
      device === null ? "any" : device.kind === "keyboard" ? "keyboard" : "gamepad";
    const bindingKind = binding.kind === "key" ? "keyboard" : "gamepad";
    if (kind !== "any" && kind !== bindingKind) return false;
    overrides = rebind(
      hostDefault,
      overrides,
      capture.slot,
      capture.button,
      binding,
    );
    capture = null;
    commit();
    return true;
  };

  const players = (): ViewNode[] => {
    const t = tr();
    const resolved = config();
    return Array.from({ length: PLAYER_SLOTS }, (_, slot) => {
      const device = resolved.devices[slot] ?? null;
      const bindings = resolved.players[slot];
      const currentPad = device?.kind === "gamepad" ? device.index : null;
      // Every connected pad is listed for every slot: clicking one moves it
      // here (removing it from its previous slot), so a pad mistakenly placed on
      // P2 can be moved to P1 in one click.
      const controls: ViewNode[] = [
        {
          tag: "button",
          text: t("remap.useKeyboard"),
          onClick: () => ui.assignKeyboard(slot),
        },
        ...pads.map((index) => ({
          tag: "button",
          text:
            index === currentPad
              ? t("remap.gamepadCurrent", { index })
              : t("remap.assignGamepad", { index }),
          onClick: () => ui.setDevice(slot, { kind: "gamepad", index }),
        })),
        { tag: "button", text: t("remap.clear"), onClick: () => ui.setDevice(slot, null) },
        { tag: "button", text: t("remap.reset"), onClick: () => ui.resetSlot(slot) },
      ];
      const rows: ViewNode[] = ALL_BUTTONS.map((button) => {
        const list = bindings?.[button] ?? [];
        const text = list.length
          ? list.map((binding) => describeBinding(binding, t)).join(", ")
          : t("remap.unbound");
        return {
          tag: "div",
          className: "binding",
          children: [
            { tag: "span", text: `${button}: ${text}` },
            {
              tag: "button",
              text: t("remap.rebind"),
              onClick: () => ui.beginCapture(slot, button),
            },
          ],
        };
      });
      return {
        tag: "section",
        className: "player",
        children: [
          { tag: "h2", text: `P${slot + 1}` },
          { tag: "p", text: t("remap.device", { device: describeDevice(device, t) }) },
          { tag: "div", className: "assign", children: controls },
          ...rows,
        ],
      };
    });
  };

  const ui: RemapUi = {
    config,
    local: () => overrides,
    gamepads: () => pads,
    status: () => (status === null ? "" : tr()(status.key, status.vars)),
    conflicts: () => findConflicts(config()),
    capture: () => capture,
    beginCapture: (slot, button) => {
      if (slot < 0 || slot >= PLAYER_SLOTS) return;
      capture = { slot, button };
    },
    cancelCapture: () => {
      capture = null;
    },
    captureBinding: applyBinding,
    setDevice: (slot, device) => {
      assignDevice(slot, device);
      commit();
    },
    assignKeyboard: (slot) => {
      ui.setDevice(slot, { kind: "keyboard" });
    },
    resetSlot: (slot) => {
      overrides = resetSlot(overrides, slot);
      commit();
    },
    connectGamepad: (index, preferredSlot) => {
      if (pads.includes(index)) return;
      pads = [...pads, index];
      const resolved = config();
      const known = resolved.devices.some(
        (d) => d?.kind === "gamepad" && d.index === index,
      );
      if (!known) {
        // A caller-provided slot (e.g. P1 for a fresh joystick) wins unless it
        // already holds a different gamepad; otherwise fill the lowest free one.
        const preferredOk =
          preferredSlot !== undefined &&
          preferredSlot >= 0 &&
          preferredSlot < PLAYER_SLOTS &&
          resolved.devices[preferredSlot]?.kind !== "gamepad";
        const slot =
          preferredOk && preferredSlot !== undefined
            ? preferredSlot
            : resolved.devices.indexOf(null);
        if (slot !== -1) {
          assignDevice(slot, { kind: "gamepad", index });
        }
      }
      status = { key: "remap.connected", vars: { index } };
      commit();
    },
    disconnectGamepad: (index) => {
      if (!pads.includes(index)) return;
      pads = pads.filter((i) => i !== index);
      const resolved = config();
      resolved.devices.forEach((device, slot) => {
        if (device?.kind === "gamepad" && device.index === index) {
          assignDevice(slot, null);
        }
      });
      status = { key: "remap.disconnected", vars: { index } };
      if (capture && config().devices[capture.slot] === null) capture = null;
      commit();
    },
    view: () => {
      const t = tr();
      const conflicts = ui.conflicts();
      const conflictNodes: ViewNode[] =
        conflicts.length === 0
          ? []
          : [
              {
                tag: "ul",
                className: "conflicts",
                children: conflicts.map((conflict) => ({
                  tag: "li",
                  text:
                    conflict.kind === "device"
                      ? t("remap.conflictDevice", {
                          device: describeDevice(conflict.device, t),
                          slots: conflict.slots.join(", "),
                        })
                      : t("remap.conflictBinding", {
                          binding: describeBinding(conflict.binding, t),
                          buttons: conflict.buttons.join(", "),
                        }),
                })),
              },
            ];
      const captureNode: ViewNode[] = capture
        ? [
            {
              tag: "p",
              className: "capture",
              text: t("remap.capture", { button: capture.button, slot: capture.slot + 1 }),
            },
          ]
        : [];
      return {
        tag: "div",
        className: "remap",
        children: [
          { tag: "p", className: "help", text: t("remap.help") },
          { tag: "p", className: "status", text: ui.status() },
          ...captureNode,
          ...conflictNodes,
          ...players(),
        ],
      };
    },
  };

  return ui;
}
