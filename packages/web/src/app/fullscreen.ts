/**
 * Full screen (T58). SDL asks for full screen once, for the canvas alone and on
 * the first key or click, and never again after the player leaves it. So the app
 * does it instead, with the whole page: the lobby and the netplay panel stay
 * visible beside the game, and F11 enters and leaves as often as wanted.
 */

export interface FullscreenDeps {
  target: Pick<Window, "addEventListener" | "removeEventListener">;
  doc: Pick<Document, "fullscreenElement" | "exitFullscreen"> & {
    documentElement: Pick<Element, "requestFullscreen">;
  };
}

export interface Fullscreen {
  /** A game was booted: its first key or click also enters full screen. */
  enterOnGesture(): void;
  destroy(): void;
}

export function createFullscreen({ target, doc }: FullscreenDeps): Fullscreen {
  // A refusal (no permission, no user gesture) leaves the page as it is.
  const enter = (): void => {
    disarm();
    void doc.documentElement.requestFullscreen?.()?.catch(() => {});
  };
  const onGesture = (event: Event): void => {
    if ((event as KeyboardEvent).code !== "Escape") enter();
  };
  const disarm = (): void => {
    target.removeEventListener("pointerup", onGesture);
    target.removeEventListener("keydown", onGesture);
  };
  // Capturing, and going no further: the browser would toggle it once more, and
  // MAME has a use of its own for F11.
  const onKey = (event: Event): void => {
    const { code, repeat } = event as KeyboardEvent;
    if (code !== "F11") return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (repeat || event.type === "keyup") return;
    if (doc.fullscreenElement) void doc.exitFullscreen().catch(() => {});
    else enter();
  };
  target.addEventListener("keydown", onKey, { capture: true });
  target.addEventListener("keyup", onKey, { capture: true });
  return {
    enterOnGesture: () => {
      if (doc.fullscreenElement) return;
      target.addEventListener("pointerup", onGesture);
      target.addEventListener("keydown", onGesture);
    },
    destroy: () => {
      disarm();
      target.removeEventListener("keydown", onKey, { capture: true });
      target.removeEventListener("keyup", onKey, { capture: true });
    },
  };
}

/** Make SDL's own full-screen request fail at once, instead of being queued. */
export function withoutOwnFullscreen<T extends object>(canvas: T): T {
  for (const name of ["requestFullscreen", "webkitRequestFullscreen"]) {
    Object.defineProperty(canvas, name, { value: undefined });
  }
  return canvas;
}
