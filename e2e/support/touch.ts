import type { Page } from "@playwright/test";

interface PlayWindow {
  __WMA_CORE__: {
    readMemory(cpu: string, space: string, addr: number, len: number): Uint8Array;
  };
}

interface State {
  playing: boolean;
  ship: { x: number; y: number } | null;
  credits: number;
  /** In a game with a stick, in place of the ship. */
  drives?: boolean;
}

/**
 * Fingers for a page with a touch game (T76), and what its game is doing. In a
 * stream (T83) the game runs on `host`, and a guest's page shows its video.
 */
export async function touchGame(page: Page, driver: string, host: Page = page) {
  const cdp = await page.context().newCDPSession(page);
  const send = (type: "touchStart" | "touchMove" | "touchEnd", points: number[][]) =>
    cdp.send("Input.dispatchTouchEvent", {
      type,
      touchPoints: points.map(([x, y], id) => ({ x: x!, y: y!, id })),
    });
  /** Lifts this finger alone, by its place in the last list; the others stay. */
  const lift = (id: number, x: number, y: number) =>
    cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [{ x, y, id }] });
  const tap = async (x: number, y: number): Promise<void> => {
    await send("touchStart", [[x, y]]);
    await page.waitForTimeout(70);
    await send("touchEnd", []);
  };
  const state = (slot: number): Promise<State> => touchState(host, driver, slot);
  const read = (addr: number): Promise<number> =>
    host.evaluate(
      (at) =>
        (window as unknown as PlayWindow).__WMA_CORE__.readMemory(":maincpu", "program", at, 1)[0]!,
      addr,
    );
  const { picture: size, aspect = 3 / 4, doubleTap } = await page.evaluate(async (name) => {
    const path = "/src/app/touch-maps.ts";
    const { TOUCH_GAMES } = (await import(path)) as {
      TOUCH_GAMES: Record<
        string,
        { picture: { right: number; bottom: number }; aspect?: number; doubleTap?: boolean }
      >;
    };
    const { picture, aspect, doubleTap } = TOUCH_GAMES[name]!;
    return { picture, aspect, doubleTap };
  }, driver);
  const canvas =
    host === page
      ? (await page.locator("#canvas").boundingBox())!
      : await page.locator(".stream-video").evaluate((el) => {
          const video = el as HTMLVideoElement;
          const box = video.getBoundingClientRect();
          const scale = Math.min(box.width / video.videoWidth, box.height / video.videoHeight);
          const width = video.videoWidth * scale;
          return {
            x: box.x + (box.width - width) / 2,
            y: box.y,
            width,
            height: video.videoHeight * scale,
          };
        });
  // MAME centers the picture on the canvas.
  const width = Math.min(canvas.width, canvas.height * aspect);
  const height = width / aspect;
  const picture = {
    x: canvas.x + (canvas.width - width) / 2,
    y: canvas.y + (canvas.height - height) / 2,
    width,
    height,
  };
  /** Game pixels to screen pixels. */
  const px = (x: number, y: number): [number, number] => [
    (x * picture.width) / size.right,
    (y * picture.height) / size.bottom,
  ];
  /** Sends the ship of `slot` to a place: with a tap, or with a drag where taps do not move it. */
  const flyTo = async (at: readonly [number, number], slot: number): Promise<void> => {
    if (!doubleTap) {
      const [x, y] = px(...at);
      return tap(picture.x + x, picture.y + y);
    }
    const { ship } = await state(slot);
    if (!ship) return;
    const [dx, dy] = px(at[0] - ship.x, at[1] - ship.y);
    // Below the picture, so that the drag does not start on the ship.
    await send("touchStart", [[195, 610]]);
    await send("touchMove", [[195 + dx, 610 + dy]]);
    await page.waitForTimeout(100);
    await send("touchEnd", []);
  };
  return { send, lift, tap, flyTo, state, read, picture, px };
}

/** The game as player `slot` has it, on any page that runs it. */
export function touchState(page: Page, driver: string, slot: number): Promise<State> {
  return page.evaluate(
    async ([name, player]) => {
      const path = "/src/app/touch-maps.ts";
      const { TOUCH_GAMES } = (await import(path)) as {
        TOUCH_GAMES: Record<string, { read(core: unknown, slot: number): State }>;
      };
      return TOUCH_GAMES[name]!.read((window as unknown as PlayWindow).__WMA_CORE__, player);
    },
    [driver, slot] as const,
  );
}
