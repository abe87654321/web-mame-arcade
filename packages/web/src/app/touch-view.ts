import type { Bounds, Point, TouchSettings } from "../input/touch";
import type { StickWays } from "../input/touch-actions";
import type { TouchPhase } from "./touch-game";
import type { TouchSecond } from "./touch-maps";
import type { StorageLike } from "../input/remap";
import { VIDEO_SHORT_SIDE } from "../netplay/stream";
import type { LocaleKey, Translate } from "../i18n";

/**
 * What a phone player sees and touches (T76): an invisible layer over the whole
 * page that takes the fingers, a hint, and the Config menu with the coin, start
 * and settings. The strip below the picture belongs to the layer too, so a thumb
 * there steers the ship without covering it. Uses the real DOM, because
 * `UiElement` has no pointers.
 */

export interface TouchViewSettings extends TouchSettings {
  /** How fast everything but the player goes; 1 is the arcade machine's speed. */
  enemySpeed: number;
  /** Go on by itself when a game is lost. */
  autoContinue: boolean;
}

export interface TouchViewOptions {
  /** An online match: nobody can slow the enemies, and it starts out hidden. */
  online?: boolean;
  /** A stream's guest: the picture is the host's video. */
  guest?: boolean;
  picture: Bounds;
  /** Width by height of the picture, which MAME centers on the canvas; 3/4 if not given. */
  aspect?: number;
  /** What a second finger does, as a `touch.second.*` key; nothing if not given. */
  second?: TouchSecond;
  /** A double tap turns automatic fire off and on, and a tap does not move the ship. */
  doubleTap?: boolean;
  /** The finger is a stick: it holds a direction, and there is no speed to set. */
  stick?: StickWays;
  /** Button 1 is an attack, and a tap makes one while automatic fire is off. */
  tapAttack?: boolean;
  /** The gun follows the finger, or a second one that slides. */
  aims?: boolean;
  /** The game's enemies can be slower than its player. */
  slowEnemies?: boolean;
  onDown: (id: number, at: Point, time: number) => void;
  onMove: (id: number, at: Point) => void;
  onUp: (id: number, time: number, cancelled: boolean) => void;
  onCoin: () => void;
  onStart: () => void;
  onPause: (on: boolean) => void;
  /** Bound to the page's locale; the labels and hint read from it. */
  t: Translate;
}

export interface TouchView {
  /** This browser's settings; the menu changes them in place. */
  settings: TouchViewSettings;
  /** Also shows the controls, if they were hidden. */
  show: (phase: TouchPhase, credits: number, missing: number, firing?: boolean) => void;
  destroy: () => void;
}

export interface TouchScreen {
  /** Get the picture ready; call before the core boots. */
  prepare(): void;
  /** The same for a stream's host: the canvas is also what guests see, so it has the game's shape. */
  prepareStream(shape: "vertical" | "horizontal" | undefined): void;
  mount(options: TouchViewOptions): TouchView;
}

const KEY = "wma.touch";
const DEFAULTS: TouchViewSettings = {
  enemySpeed: 1,
  sensitivity: 1,
  speed: 1,
  autoContinue: true,
};
/** The setting's label key plus its allowed range. */
const RANGES: Record<"enemySpeed" | "sensitivity" | "speed", {
  key: LocaleKey;
  min: number;
  max: number;
  step: number;
}> = {
  enemySpeed: { key: "touch.enemySpeed", min: 0.5, max: 1, step: 0.05 },
  sensitivity: { key: "touch.sensitivity", min: 0.5, max: 3, step: 0.1 },
  speed: { key: "touch.topSpeed", min: 0.3, max: 1, step: 0.1 },
};
const SLIDERS = ["enemySpeed", "sensitivity", "speed"] as const;

/** This browser's settings; anything missing or out of range is the default. */
export function loadTouchSettings(storage?: Pick<StorageLike, "getItem">): TouchViewSettings {
  let saved: Partial<Record<keyof TouchViewSettings, unknown>> = {};
  try {
    saved = (JSON.parse(storage?.getItem(KEY) ?? "{}") as typeof saved | null) ?? {};
  } catch {
    // Not ours, or damaged.
  }
  const settings = { ...DEFAULTS };
  for (const name of SLIDERS) {
    const value = saved[name];
    const { min, max } = RANGES[name];
    if (typeof value === "number" && value >= min && value <= max) settings[name] = value;
  }
  if (typeof saved.autoContinue === "boolean") settings.autoContinue = saved.autoContinue;
  return settings;
}

export function createTouchScreen(
  container: HTMLElement,
  screen: HTMLElement,
  storage?: StorageLike,
): TouchScreen {
  const doc = container.ownerDocument;
  const settings = loadTouchSettings(storage);
  const save = (): void => storage?.setItem(KEY, JSON.stringify(settings));
  const prepare = (): void => {
    screen.className = "touch-canvas";
    // MAME takes the mouse pointer while it boots, and then every touch reports
    // the position 0, 0. The page is new after a game, so this ends with it.
    Object.defineProperty(screen, "requestPointerLock", { value: undefined });
  };
  const prepareStream: TouchScreen["prepareStream"] = (shape) => {
    prepare();
    if (shape === "horizontal") screen.className = "touch-canvas wide";
    // MAME draws as many pixels as the phone's screen has, and all of them are copied
    // for the video, which is far smaller. Too many slow the whole game down (T91).
    const win = doc.defaultView;
    const sharpest = win?.devicePixelRatio ?? 1;
    if (!win || sharpest <= 1) return;
    Object.defineProperty(win, "devicePixelRatio", {
      configurable: true,
      get: () => {
        const side = Math.min(screen.clientWidth, screen.clientHeight);
        return side > 0 ? Math.min(sharpest, Math.max(1, VIDEO_SHORT_SIDE / side)) : 1;
      },
    });
  };
  const mount: TouchScreen["mount"] = (options) => {
    const { picture, onDown, onMove, onUp, onCoin, onStart, onPause, t } = options;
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
    if (options.guest) container.classList.add("touch-guest");
    root.hidden = options.online === true;
    const layer = add(root, "div", "touch-layer");
    const hint = add(root, "div", "touch-hint");
    const title = add(hint, "strong", "");
    add(
      hint,
      "span",
      "",
      (options.stick
        ? t(options.stick === 4 ? "touch.dragDrive" : "touch.dragRun") +
          (options.aims ? t("touch.aim") : "") +
          "."
        : t(options.doubleTap ? "touch.dragMove" : "touch.dragOrTapMove") + ".") +
        (options.second
          ? t("touch.secondFinger", { second: t(`touch.second.${options.second}`) })
          : "") +
        (options.aims ? t("touch.slideAim") : "") +
        (options.doubleTap
          ? t("touch.doubleTapFire", {
              fire: t(options.tapAttack ? "touch.wordAttack" : "touch.wordFire"),
            })
          : "") +
        (options.tapAttack ? t("touch.tapAttack") : ""),
    );
    const fire = options.doubleTap ? add(root, "div", "touch-fire") : null;
    const printFire = (on: boolean): void => {
      const text = t(
        options.tapAttack
          ? on
            ? "touch.autoAttackOn"
            : "touch.autoAttackOff"
          : on
            ? "touch.autoFireOn"
            : "touch.autoFireOff",
      );
      if (!fire || fire.textContent === text) return;
      // A new element starts its flash again.
      const label = doc.createElement("span");
      label.textContent = text;
      label.className = on ? "" : "off";
      fire.replaceChildren(label);
    };
    printFire(true);
    const toggle = add(root, "button", "lobby-menu touch-config", t("touch.config"));
    const panel = add(root, "div", "touch-panel");
    panel.hidden = true;
    const setPanel = (open: boolean): void => {
      panel.hidden = !open;
      toggle.textContent = open ? t("touch.close") : t("touch.config");
      onPause(open);
    };
    toggle.addEventListener("click", () => setPanel(panel.hidden));

    const buttons = add(panel, "div", "touch-buttons");
    const coin = add(buttons, "button", "", t("touch.coin"));
    const start = add(buttons, "button", "", t("touch.start"));
    const paid = add(buttons, "span", "");
    coin.addEventListener("click", onCoin);
    start.addEventListener("click", () => {
      onStart();
      setPanel(false);
    });

    for (const name of SLIDERS) {
      if (name === "enemySpeed" && (options.online || !options.slowEnemies)) continue;
      if (name === "speed" && options.stick) continue;
      const { key, min, max, step } = RANGES[name];
      const row = add(panel, "label", "");
      add(row, "span", "", t(key));
      const value = add(row, "span", "");
      const input = add(row, "input", "");
      input.type = "range";
      input.min = String(min * 100);
      input.max = String(max * 100);
      input.step = String(step * 100);
      input.value = String(settings[name] * 100);
      const print = (): void => {
        value.textContent = `${input.value}%`;
      };
      print();
      input.addEventListener("input", () => {
        settings[name] = Number(input.value) / 100;
        print();
        save();
      });
    }
    const row = add(panel, "label", "");
    add(row, "span", "", t("touch.autoContinue"));
    const auto = add(row, "input", "");
    auto.type = "checkbox";
    auto.checked = settings.autoContinue;
    auto.addEventListener("change", () => {
      settings.autoContinue = auto.checked;
      save();
    });

    const print = (phase: TouchPhase, credits: number, missing: number): void => {
      paid.textContent = t("touch.credits", { count: credits });
      start.disabled =
        phase !== "asked" && (phase === "starting" || phase === "playing" || missing > 0);
      title.textContent =
        phase === "starting"
          ? t("touch.starting")
          : phase === "continuing"
            ? t("touch.continuing")
          : phase === "asked"
            ? t("touch.asked")
          : missing > 0
            ? t(missing > 1 ? "touch.openCoinTwice" : "touch.openCoin")
            : t("touch.openStart");
      root.classList.toggle("playing", phase === "playing");
    };
    print("ready", 0, 1);
    const show: TouchView["show"] = (phase, credits, missing, firing) => {
      root.hidden = false;
      if (firing !== undefined) printFire(firing);
      print(phase, credits, missing);
    };

    /** Where MAME's canvas is on this page; a guest sees the host's inside its video. */
    const pictureBox = (): Pick<DOMRect, "left" | "top" | "width" | "height"> => {
      const video = options.guest
        ? container.querySelector<HTMLVideoElement>(".stream-video")
        : null;
      const box = (video ?? screen).getBoundingClientRect();
      const painted = container.querySelector<HTMLCanvasElement>(".stream-picture");
      const sent = painted ?? { width: video?.videoWidth ?? 0, height: video?.videoHeight ?? 0 };
      if (!video || !sent.width || !sent.height) return box;
      const scale = Math.min(box.width / sent.width, box.height / sent.height);
      const width = sent.width * scale;
      const height = sent.height * scale;
      return {
        left: box.left + (box.width - width) / 2,
        // `object-position: top` in index.html.
        top: box.top,
        width,
        height,
      };
    };
    const at = (event: PointerEvent): Point => {
      const box = pictureBox();
      const { aspect = 3 / 4 } = options;
      const width = Math.min(box.width, box.height * aspect);
      const height = width / aspect;
      const x = event.clientX - box.left - (box.width - width) / 2;
      const y = event.clientY - box.top - (box.height - height) / 2;
      return {
        x: (x / width) * (picture.right - picture.left),
        y: (y / height) * (picture.bottom - picture.top),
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
    // No zooming, scrolling, text selection or long-press menu during a game.
    layer.addEventListener("touchstart", (event) => event.preventDefault(), { passive: false });
    layer.addEventListener("contextmenu", (event) => event.preventDefault());

    const destroy = (): void => {
      root.remove();
      container.classList.remove("touch-guest");
    };
    return { settings, show, destroy };
  };
  return { prepare, prepareStream, mount };
}
