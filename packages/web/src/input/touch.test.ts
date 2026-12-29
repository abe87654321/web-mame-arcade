import { describe, expect, it } from "vitest";
import { BUTTON_BITS } from "./buttons";
import { createTouchControls, type Point, type TouchSettings } from "./touch";

const FRAME = 1000 / 60;
const REACH = { left: 12, right: 212, top: 24, bottom: 240 };

/** A ship that moves like Raiden's, steered by the real controls. */
function game(settings: Partial<TouchSettings> = {}) {
  let time = 0;
  const ship: Point = { x: 112, y: 200 };
  const controls = createTouchControls({
    reach: REACH,
    picture: { left: 0, right: 224, top: 0, bottom: 256 },
    settings: () => ({ sensitivity: 1, speed: 1, ...settings }),
  });
  let bombs = 0;
  const frames = (count: number, alive = true): number => {
    let moved = 0;
    for (let i = 0; i < count; i += 1) {
      time += FRAME;
      const mask = controls.steer(alive ? { ...ship } : null, time);
      if (mask !== 0) moved += 1;
      if (mask & BUTTON_BITS.left) ship.x -= 1;
      if (mask & BUTTON_BITS.right) ship.x += 1;
      if (mask & BUTTON_BITS.up) ship.y -= 1.5;
      if (mask & BUTTON_BITS.down) ship.y += 1.5;
      if (controls.takeBomb()) bombs += 1;
    }
    return moved;
  };
  return {
    ship,
    frames,
    bombs: () => bombs,
    wait: (ms: number) => {
      time += ms;
    },
    down: (id: number, x: number, y: number) => controls.down(id, { x, y }, time),
    move: (id: number, x: number, y: number) => controls.move(id, { x, y }),
    up: (id: number, cancelled = false) => controls.up(id, time, cancelled),
  };
}

const near = (ship: Point, x: number, y: number): void => {
  expect(Math.abs(ship.x - x)).toBeLessThanOrEqual(1);
  expect(Math.abs(ship.y - y)).toBeLessThanOrEqual(1);
};

describe("touch controls", () => {
  it("flies smoothly to a tapped point and stops there", () => {
    const g = game();
    g.down(1, 60, 120);
    g.frames(5);
    g.up(1);
    g.frames(10);
    expect(g.ship.x).toBeGreaterThan(95);
    expect(g.ship.x).toBeLessThan(110);
    g.frames(100);
    near(g.ship, 60, 120);
    expect(g.frames(60)).toBe(0);
  });

  it("ignores a brush of the screen, a long press and a tap beside the picture", () => {
    const g = game();
    g.down(1, 60, 120);
    g.wait(10);
    g.up(1);
    expect(g.frames(30)).toBe(0);
    g.down(1, 60, 120);
    g.frames(40);
    g.up(1);
    expect(g.frames(30)).toBe(0);
    g.down(1, 60, 300);
    g.frames(5);
    g.up(1);
    expect(g.frames(30)).toBe(0);
  });

  it("follows a drag by the distance the finger moves, wherever it started", () => {
    const g = game();
    g.down(1, 30, 330);
    g.frames(5);
    for (let i = 1; i <= 40; i += 1) {
      g.move(1, 30 + i, 330 - i);
      g.frames(1);
    }
    g.frames(30);
    near(g.ship, 152, 160);
  });

  it("scales the drag by the sensitivity", () => {
    const g = game({ sensitivity: 2 });
    g.down(1, 30, 330);
    g.frames(5);
    g.move(1, 50, 330);
    g.frames(60);
    near(g.ship, 152, 200);
  });

  it("limits the ship to the chosen top speed", () => {
    const g = game({ speed: 0.5 });
    g.down(1, 30, 330);
    g.frames(5);
    g.move(1, 100, 330);
    g.frames(40);
    near(g.ship, 132, 200);
  });

  it("turns back at once after a drag past the edge", () => {
    const g = game();
    g.down(1, 30, 330);
    g.frames(5);
    g.move(1, 230, 330);
    g.frames(150);
    near(g.ship, 212, 200);
    g.move(1, 210, 330);
    g.frames(40);
    near(g.ship, 192, 200);
  });

  it("lifts the ship above a finger that grabs it", () => {
    const g = game();
    g.down(1, 112, 200);
    g.frames(5);
    g.move(1, 120, 200);
    g.frames(60);
    near(g.ship, 120, 160);
  });

  it("switches from a tap to a drag when the finger comes down again", () => {
    const g = game();
    g.down(1, 20, 40);
    g.frames(5);
    g.up(1);
    g.frames(10);
    g.down(2, 100, 330);
    g.frames(5);
    const held = { ...g.ship };
    expect(g.frames(20)).toBe(0);
    g.move(2, 120, 330);
    g.frames(60);
    near(g.ship, held.x + 20, held.y);
  });

  it("drops one bomb for two fingers landing together, without moving", () => {
    const g = game();
    g.down(1, 60, 120);
    g.wait(20);
    g.down(2, 160, 120);
    g.frames(30);
    g.up(1);
    g.frames(2);
    g.up(2);
    g.frames(30);
    expect(g.bombs()).toBe(1);
    near(g.ship, 112, 200);
  });

  it("does not take the first finger for a tap when it lifts before the second lands", () => {
    const g = game();
    g.down(1, 60, 120);
    g.wait(25);
    g.up(1);
    g.wait(10);
    g.down(2, 160, 120);
    g.wait(60);
    g.up(2);
    g.frames(30);
    expect(g.bombs()).toBe(1);
    near(g.ship, 112, 200);
  });

  it("drops a bomb during a drag, holds the ship, then follows the finger left", () => {
    const g = game();
    g.down(1, 30, 330);
    g.frames(5);
    g.move(1, 60, 330);
    g.frames(60);
    near(g.ship, 142, 200);
    const held = { ...g.ship };
    g.down(2, 200, 330);
    g.move(1, 20, 250);
    g.move(2, 100, 250);
    expect(g.frames(30)).toBe(0);
    g.up(1);
    expect(g.frames(30)).toBe(0);
    g.move(2, 90, 240);
    g.frames(30);
    near(g.ship, held.x - 10, held.y - 10);
    expect(g.bombs()).toBe(1);
  });

  it("goes on to a tapped point after a bomb on the way", () => {
    const g = game();
    g.down(1, 40, 120);
    g.frames(5);
    g.up(1);
    g.frames(10);
    g.down(1, 150, 300);
    g.down(2, 200, 300);
    expect(g.frames(20)).toBe(0);
    g.up(1);
    g.up(2);
    g.frames(120);
    near(g.ship, 40, 120);
    expect(g.bombs()).toBe(1);
  });

  it("starts afresh with a new ship, and never taps when the system takes the touch", () => {
    const g = game();
    g.down(1, 30, 330);
    g.frames(5);
    g.move(1, 100, 330);
    g.frames(5);
    g.frames(5, false);
    expect(g.frames(30)).toBe(0);
    g.up(1);
    g.down(2, 60, 120);
    g.frames(5);
    g.up(2, true);
    expect(g.frames(30)).toBe(0);
  });

  it("drives to a place on the ground, and only as long as the finger drags", () => {
    // Jackal: the jeep stops at 120, and from there the ground moves down.
    const controls = createTouchControls({
      reach: REACH,
      picture: { left: 0, right: 224, top: 0, bottom: 256 },
      settings: () => ({ sensitivity: 1, speed: 1 }),
    });
    let time = 0;
    let y = 140;
    let ground = 250;
    const run = (count: number): number => {
      const from = ground;
      for (let i = 0; i < count; i += 1) {
        time += FRAME;
        const mask = controls.steer({ x: 112, y }, time, { x: 0, y: ground & 0xff });
        if (!(mask & BUTTON_BITS.up)) continue;
        if (y > 120) y -= 1;
        else ground += 1;
      }
      return ground - from;
    };
    controls.down(1, { x: 112, y: 60 }, time);
    run(5);
    controls.up(1, time);
    // 80 pixels away: 20 to its limit, and 60 of ground, less the last pixel.
    expect(run(200)).toBe(59);
    controls.down(1, { x: 112, y: 230 }, time);
    run(5);
    controls.move(1, { x: 112, y: 150 });
    expect(run(200)).toBe(200);
    controls.up(1, time);
    expect(run(50)).toBe(0);
  });
});
