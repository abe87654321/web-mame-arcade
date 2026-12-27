import { describe, expect, it, vi } from "vitest";
import { createFullscreen, withoutOwnFullscreen, type FullscreenDeps } from "./fullscreen";

function harness() {
  const target = new EventTarget();
  const doc = {
    fullscreenElement: null as unknown,
    documentElement: {
      requestFullscreen: vi.fn(async () => void (doc.fullscreenElement = doc.documentElement)),
    },
    exitFullscreen: vi.fn(async () => void (doc.fullscreenElement = null)),
  };
  const fullscreen = createFullscreen({ target, doc } as unknown as FullscreenDeps);
  const press = (code: string, type = "keydown", repeat = false): Event => {
    const event = Object.assign(new Event(type, { cancelable: true }), { code, repeat });
    target.dispatchEvent(event);
    return event;
  };
  return { target, doc, fullscreen, press, isFull: () => doc.fullscreenElement !== null };
}

describe("createFullscreen (T58)", () => {
  it("enters and leaves with F11, also after Escape", () => {
    const h = harness();
    for (let i = 0; i < 3; i++) {
      h.press("F11");
      expect(h.isFull()).toBe(true);
      h.press("F11");
      expect(h.isFull()).toBe(false);
    }
    h.press("F11");
    h.doc.fullscreenElement = null; // the browser handles Escape
    h.press("F11");
    expect(h.isFull()).toBe(true);
  });

  it("keeps F11 from the browser and the game, and ignores a held key", () => {
    const h = harness();
    const game = vi.fn();
    h.target.addEventListener("keydown", game);
    h.target.addEventListener("keyup", game);
    expect(h.press("F11").defaultPrevented).toBe(true);
    h.press("F11", "keydown", true);
    h.press("F11", "keyup");
    expect(h.isFull()).toBe(true);
    expect(game).not.toHaveBeenCalled();
    h.press("KeyZ");
    expect(game).toHaveBeenCalledOnce();
  });

  it("enters once on the first key or click after a game was booted", () => {
    const h = harness();
    h.press("KeyZ");
    expect(h.isFull()).toBe(false);
    h.fullscreen.enterOnGesture();
    h.press("Escape");
    expect(h.isFull()).toBe(false);
    h.press("KeyZ");
    expect(h.isFull()).toBe(true);
    h.doc.fullscreenElement = null;
    h.press("KeyZ");
    h.press("", "pointerup");
    expect(h.isFull()).toBe(false);
  });

  it("survives a refusal, and stops when destroyed", async () => {
    const h = harness();
    h.doc.documentElement.requestFullscreen.mockRejectedValueOnce(new Error("denied"));
    h.press("F11");
    await Promise.resolve();
    expect(h.isFull()).toBe(false);
    h.fullscreen.enterOnGesture();
    h.fullscreen.destroy();
    h.press("F11");
    h.press("KeyZ");
    expect(h.isFull()).toBe(false);
  });

  it("takes the request away from the canvas", () => {
    const canvas = withoutOwnFullscreen({ requestFullscreen: () => {} });
    expect(canvas.requestFullscreen).toBeUndefined();
  });
});
