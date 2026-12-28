import type { Bounds, Point, TouchSettings } from "../input/touch";
import type { TouchPhase } from "./touch-game";
import type { StorageLike } from "../input/remap";

/**
 * What a phone player sees and touches (T76): an invisible layer over the whole
 * page that takes the fingers, a bomb button, a hint and the settings. The strip
 * below the picture belongs to the layer too, so a thumb there steers the ship
 * without covering it. Uses the real DOM, because `UiElement` has no pointers.
 */

export interface TouchViewOptions {
  picture: Bounds;
  onDown: (id: number, at: Point, time: number) => void;
  onMove: (id: number, at: Point) => void;
  onUp: (id: number, time: number, cancelled: boolean) => void;
  onBomb: () => void;
  onPause: (on: boolean) => void;
}

export interface TouchView {
  /** This browser's settings; the panel changes them in place. */
  settings: TouchSettings;
  show: (phase: TouchPhase) => void;
  destroy: () => void;
}

export interface TouchScreen {
  /** Get the picture ready; call before the core boots. */
  prepare(): void;
  mount(options: TouchViewOptions): TouchView;
}

const KEY = "wma.touch";
const DEFAULTS: TouchSettings = { sensitivity: 1, speed: 1 };
const RANGES = {
  sensitivity: { label: "Finger sensitivity", min: 0.5, max: 3 },
  speed: { label: "Top speed of the ship", min: 0.3, max: 1 },
} as const;

/** This browser's settings; anything missing or out of range is the default. */
export function loadTouchSettings(storage?: Pick<StorageLike, "getItem">): TouchSettings {
  let saved: Partial<Record<keyof TouchSettings, unknown>> = {};
  try {
    saved = (JSON.parse(storage?.getItem(KEY) ?? "{}") as typeof saved | null) ?? {};
  } catch {
    // Not ours, or damaged.
  }
  const pick = (name: keyof TouchSettings): number => {
    const value = saved[name];
    const { min, max } = RANGES[name];
    return typeof value === "number" && value >= min && value <= max ? value : DEFAULTS[name];
  };
  return { sensitivity: pick("sensitivity"), speed: pick("speed") };
}

const HINTS: Record<TouchPhase, string> = {
  ready: "Tap to start",
  starting: "Starting…",
  playing: "",
};

export function createTouchScreen(
  container: HTMLElement,
  screen: HTMLElement,
  storage?: StorageLike,
): TouchScreen {
  const doc = container.ownerDocument;
  const settings = loadTouchSettings(storage);
  const prepare = (): void => {
    screen.className = "touch-canvas";
    // MAME takes the mouse pointer while it boots, and then every touch reports
    // the position 0, 0. The page is new after a game, so this ends with it.
    Object.defineProperty(screen, "requestPointerLock", { value: undefined });
  };
  const mount: TouchScreen["mount"] = (options) => {
    const { picture, onDown, onMove, onUp, onBomb, onPause } = options;
    const add = <K extends keyof HTMLElementTagNameMap>(
      parent: HTMLElement,
      tag: K,
      className: string,
      text = "",
    ): HTMLElementTagNameMap[K] => {
      const el = doc.createElement(tag);
      el.className = className;
      el.textContent = text;
      parent.append(el);
      return el;
    };
    const root = add(container, "div", "touch-game");
    const layer = add(root, "div", "touch-layer");
    const hint = add(root, "div", "touch-hint");
    const title = add(hint, "strong", "", HINTS.ready);
    add(hint, "span", "", "Drag or tap to move. Press with a second finger for a bomb.");
    const bomb = add(root, "button", "touch-bomb", "Bomb");
    const gear = add(root, "button", "lobby-menu touch-gear", "Settings");
    const panel = add(root, "div", "touch-settings");
    panel.hidden = true;
    let played = false;

    for (const name of ["sensitivity", "speed"] as const) {
      const { label, min, max } = RANGES[name];
      const row = add(panel, "label", "");
      add(row, "span", "", label);
      const value = add(row, "output", "");
      const input = add(row, "input", "");
      input.type = "range";
      input.min = String(min * 100);
      input.max = String(max * 100);
      input.step = "10";
      input.value = String(settings[name] * 100);
      const print = (): void => {
        value.textContent = `${input.value}%`;
      };
      print();
      input.addEventListener("input", () => {
        settings[name] = Number(input.value) / 100;
        print();
        storage?.setItem(KEY, JSON.stringify(settings));
      });
    }
    const setPanel = (open: boolean): void => {
      panel.hidden = !open;
      gear.textContent = open ? "Continue" : "Settings";
      onPause(open);
    };
    gear.addEventListener("click", () => setPanel(panel.hidden));

    const at = (event: PointerEvent): Point => {
      const box = screen.getBoundingClientRect();
      return {
        x: ((event.clientX - box.left) / box.width) * (picture.right - picture.left),
        y: ((event.clientY - box.top) / box.height) * (picture.bottom - picture.top),
      };
    };
    layer.addEventListener("pointerdown", (event) => {
      if (!panel.hidden) {
        setPanel(false);
        return;
      }
      onDown(event.pointerId, at(event), event.timeStamp);
    });
    layer.addEventListener("pointermove", (event) => onMove(event.pointerId, at(event)));
    layer.addEventListener("pointerup", (event) => {
      onMove(event.pointerId, at(event));
      onUp(event.pointerId, event.timeStamp, false);
    });
    layer.addEventListener("pointercancel", (event) =>
      onUp(event.pointerId, event.timeStamp, true),
    );
    // On press, not on click: with another finger down there is no click.
    bomb.addEventListener("pointerdown", onBomb);
    // No zooming, scrolling, text selection or long-press menu during a game.
    for (const el of [layer, bomb]) {
      el.addEventListener("touchstart", (event) => event.preventDefault(), { passive: false });
      el.addEventListener("contextmenu", (event) => event.preventDefault());
    }

    return {
      settings,
      show: (phase) => {
        title.textContent = HINTS[phase];
        if (phase === "playing") played = true;
        else if (phase === "ready" && played) title.textContent = "Tap to play again";
        root.classList.toggle("playing", phase === "playing");
      },
      destroy: () => root.remove(),
    };
  };
  return { prepare, mount };
}
