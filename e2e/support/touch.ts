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
  const { picture: size, aspect = 3 / 4 } = await page.evaluate(async (name) => {
    const path = "/src/app/touch-maps.ts";
    const { TOUCH_GAMES } = (await import(path)) as {
      TOUCH_GAMES: Record<string, { picture: { right: number; bottom: number }; aspect?: number }>;
    };
    return { picture: TOUCH_GAMES[name]!.picture, aspect: TOUCH_GAMES[name]!.aspect };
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
  return { send, tap, state, read, picture, px };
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
