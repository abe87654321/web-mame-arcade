import { describe, expect, it } from "vitest";
import { BUTTON_BITS } from "./buttons";
import type { Point } from "./touch";
import { createActionControls, DOUBLE_TAP_MS } from "./touch-actions";

/** A ship that flies `step` pixels a frame wherever the stick points. */
function setup(step = 1) {
  let now = 1000;
  let ship: Point | null = { x: 100, y: 200 };
  const controls = createActionControls({
    reach: { left: 10, right: 214, top: 40, bottom: 248 },
    settings: () => ({ sensitivity: 1, speed: 1 }),
  });
  const run = (frames: number): number[] =>
    Array.from({ length: frames }, () => {
      now += 16;
      const mask = controls.steer(ship, now, undefined, step);
      if (ship) {
        const way = (more: number, less: number): number =>
          (mask & more ? step : 0) - (mask & less ? step : 0);
        ship = {
          x: ship.x + way(BUTTON_BITS.right, BUTTON_BITS.left),
          y: ship.y + way(BUTTON_BITS.down, BUTTON_BITS.up),
        };
      }
      return mask;
    });
  return {
    run,
    ship: () => ship,
    setShip: (at: Point | null) => (ship = at),
    down: (id: number, x: number, y: number) => controls.down(id, { x, y }, now),
    move: (id: number, x: number, y: number) => controls.move(id, { x, y }),
    up: (id: number, cancelled = false) => controls.up(id, now, cancelled),
    wait: (ms: number) => (now += ms),
    bomb: () => controls.takeBomb(),
    firing: () => controls.firing(),
    tap(ms = 70) {
      controls.down(1, { x: 50, y: 300 }, now);
      now += ms;
      controls.up(1, now);
    },
  };
}

describe("action controls", () => {
  it("moves the ship as far as the finger, and lets it arrive after the finger lifts", () => {
    const g = setup();
    g.down(1, 50, 300);
    g.run(5);
    expect(g.ship()).toEqual({ x: 100, y: 200 });
    g.move(1, 80, 280);
    g.run(10);
    g.up(1);
    g.run(60);
    expect(Math.abs(g.ship()!.x - 130)).toBeLessThanOrEqual(1);
    expect(Math.abs(g.ship()!.y - 180)).toBeLessThanOrEqual(1);
  });

  it("does not move the ship for a tap", () => {
    const g = setup();
    g.tap();
    expect(g.run(40).every((mask) => mask === 0)).toBe(true);
  });

  it("bombs as soon as a second finger lands, and flies on", () => {
    const g = setup();
    g.down(1, 50, 300);
    g.move(1, 100, 300);
    g.run(10);
    expect(g.bomb()).toBe(false);
    g.down(2, 200, 300);
    expect(g.bomb()).toBe(true);
    expect(g.bomb()).toBe(false);
    g.move(2, 100, 100);
    expect(g.run(10).every((mask) => mask === BUTTON_BITS.right)).toBe(true);
    g.up(2);
    g.down(2, 200, 300);
    expect(g.bomb()).toBe(true);
    g.run(40);
    expect(Math.abs(g.ship()!.x - 150)).toBeLessThanOrEqual(1);
    expect(g.ship()!.y).toBe(200);
  });

  it("does not let the second finger take over when the first one lifts", () => {
    const g = setup();
    g.down(1, 50, 300);
    g.down(2, 200, 300);
    g.up(1);
    g.move(2, 100, 100);
    expect(g.run(20).every((mask) => mask === 0)).toBe(true);
    // The next finger to land steers, and is not a bomb.
    g.bomb();
    g.down(3, 50, 300);
    g.move(3, 90, 300);
    expect(g.run(1)).toEqual([BUTTON_BITS.right]);
    expect(g.bomb()).toBe(false);
  });

  it("turns automatic fire off and on with a double tap", () => {
    const g = setup();
    expect(g.firing()).toBe(true);
    g.tap();
    g.wait(150);
    expect(g.firing()).toBe(true);
    g.tap();
    expect(g.firing()).toBe(false);
    // The third tap in a row is a first one again.
    g.wait(100);
    g.tap();
    expect(g.firing()).toBe(false);
    g.wait(100);
    g.tap();
    expect(g.firing()).toBe(true);
  });

  it("does not take other touches for a double tap", () => {
    const g = setup();
    const never = (second: () => void): void => {
      g.wait(1000);
      g.tap();
      g.wait(100);
      second();
      expect(g.firing()).toBe(true);
    };
    never(() => {
      g.wait(DOUBLE_TAP_MS);
      g.tap();
    });
    never(() => g.tap(400));
    never(() => g.tap(5));
    never(() => {
      // Out and back: a drag, although it ends where it began.
      g.down(1, 50, 300);
      g.move(1, 70, 300);
      g.move(1, 50, 300);
      g.wait(70);
      g.up(1);
    });
    never(() => {
      g.down(1, 50, 300);
      g.down(2, 200, 300);
      g.wait(70);
      g.up(2);
      g.up(1);
    });
    never(() => {
      g.down(1, 50, 300);
      g.wait(70);
      g.up(1, true);
    });
  });

  it("starts from the new ship when the old one was lost under the finger", () => {
    const g = setup();
    g.down(1, 50, 300);
    g.move(1, 90, 300);
    g.run(10);
    g.setShip(null);
    expect(g.run(5).every((mask) => mask === 0)).toBe(true);
    g.move(1, 60, 300);
    g.run(1);
    g.setShip({ x: 112, y: 171 });
    expect(g.run(20).every((mask) => mask === 0)).toBe(true);
    g.move(1, 80, 300);
    g.run(40);
    expect(Math.abs(g.ship()!.x - 132)).toBeLessThanOrEqual(1);
    expect(g.ship()!.y).toBe(171);
  });

  it("rests at the target at every speed", () => {
    for (const step of [1.25, 1.75, 3.25, 8]) {
      const g = setup(step);
      g.down(1, 50, 300);
      g.move(1, 87, 281);
      g.run(80);
      expect(g.run(20).every((mask) => mask === 0)).toBe(true);
      expect(Math.abs(g.ship()!.x - 137)).toBeLessThanOrEqual(Math.max(1, step / 2));
    }
  });
});

describe("a stick with four directions", () => {
  const { up, down, left, right } = BUTTON_BITS;
  const setup = (sensitivity = 1) => {
    const controls = createActionControls({
      reach: { left: 0, right: 288, top: 0, bottom: 224 },
      settings: () => ({ sensitivity, speed: 0.3 }),
      stick: 4,
    });
    return {
      controls,
      /** The first finger goes here; what the stick holds then. */
      to: (x: number, y: number): number => {
        controls.move(1, { x, y });
        return controls.steer(null, 0);
      },
      land: (x = 100, y = 300) => controls.down(1, { x, y }, 1000),
    };
  };

  it("holds one direction until the finger lifts, without a ship", () => {
    const g = setup();
    g.land();
    expect(g.to(104, 300)).toBe(0);
    expect(g.to(108, 303)).toBe(right);
    for (let i = 0; i < 30; i += 1) expect(g.controls.steer(null, i)).toBe(right);
    g.controls.up(1, 2000);
    expect(g.controls.steer(null, 0)).toBe(0);
  });

  it("knows all four, and never two at once", () => {
    for (const [x, y, wanted] of [[0, -9, up], [2, 9, down], [-9, 3, left], [9, 8, right]] as const) {
      const g = setup();
      g.land();
      expect(g.to(100 + x, 300 + y)).toBe(wanted);
    }
  });

  it("does not flutter on the diagonal", () => {
    const g = setup();
    g.land();
    expect(g.to(108, 300)).toBe(right);
    expect(g.to(107, 307.5)).toBe(right);
    expect(g.to(106, 308)).toBe(down);
    expect(g.to(107.5, 307)).toBe(down);
  });

  it("lets go near the middle, and does not flutter there either", () => {
    const g = setup();
    g.land();
    expect(g.to(106, 300)).toBe(right);
    expect(g.to(104, 300)).toBe(right);
    expect(g.to(102, 300)).toBe(0);
    expect(g.to(104, 300)).toBe(0);
  });

  it("follows a finger that goes far, so that it turns at once", () => {
    const g = setup();
    g.land();
    for (let x = 100; x <= 220; x += 4) g.to(x, 300);
    // The middle is 12 behind the finger, not 120.
    expect(g.to(220, 284)).toBe(up);
    expect(g.to(200, 284)).toBe(left);
  });

  it("needs less travel with a higher sensitivity", () => {
    const g = setup(2);
    g.land();
    expect(g.to(103, 300)).toBe(right);
  });

  it("drives on under a second finger, which does not take over", () => {
    const g = setup();
    g.land();
    expect(g.to(100, 290)).toBe(up);
    g.controls.down(2, { x: 200, y: 300 }, 1100);
    g.controls.move(2, { x: 150, y: 300 });
    expect(g.controls.steer(null, 0)).toBe(up);
    g.controls.up(1, 2000);
    g.controls.move(2, { x: 100, y: 300 });
    expect(g.controls.steer(null, 0)).toBe(0);
  });

  it("still turns the fire off with a double tap", () => {
    const { controls } = setup();
    for (const at of [1000, 1200]) {
      controls.down(1, { x: 50, y: 300 }, at);
      expect(controls.steer(null, at)).toBe(0);
      controls.up(1, at + 70);
    }
    expect(controls.firing()).toBe(false);
  });
});

describe("a stick with eight directions", () => {
  const { up, down, left, right } = BUTTON_BITS;
  const setup = () => {
    const controls = createActionControls({
      reach: { left: 0, right: 224, top: 0, bottom: 256 },
      settings: () => ({ sensitivity: 1, speed: 1 }),
      stick: 8,
    });
    controls.down(1, { x: 100, y: 300 }, 1000);
    /** The finger goes this way from where it landed, 10 pixels far. */
    const turn = (degrees: number): number => {
      const angle = (degrees * Math.PI) / 180;
      controls.move(1, { x: 100 + 10 * Math.cos(angle), y: 300 + 10 * Math.sin(angle) });
      return controls.steer(null, 0);
    };
    const to = (x: number, y: number): number => {
      controls.move(1, { x, y });
      return controls.steer(null, 0);
    };
    return { controls, turn, to };
  };

  it("knows all eight, all the way round and back", () => {
    const ways = [right, right | down, down, down | left, left, left | up, up, up | right];
    const g = setup();
    for (let i = 0; i <= 16; i += 1) expect(g.turn(i * 45)).toBe(ways[i % 8]);
    for (let i = 16; i >= 0; i -= 1) expect(g.turn(i * 45)).toBe(ways[i % 8]);
  });

  it("does not flutter between two of them", () => {
    const g = setup();
    expect(g.turn(-90)).toBe(up);
    expect(g.turn(-65)).toBe(up);
    expect(g.turn(-60)).toBe(up | right);
    expect(g.turn(-70)).toBe(up | right);
    expect(g.turn(-75)).toBe(up);
    // Also where the angle jumps from 180 to -180 degrees.
    expect(g.turn(180)).toBe(left);
    expect(g.turn(-160)).toBe(left);
    expect(g.turn(160)).toBe(left);
  });

  it("turns back soon after a finger that goes far", () => {
    const g = setup();
    for (let y = 300; y >= 200; y -= 4) g.to(100, y);
    expect(g.to(100, 200)).toBe(up);
    expect(g.to(100, 220)).toBe(down);
  });
});

describe("a tap that attacks", () => {
  const setup = (tapAttack: boolean) => {
    const controls = createActionControls({
      reach: { left: 0, right: 256, top: 0, bottom: 224 },
      settings: () => ({ sensitivity: 1, speed: 1 }),
      stick: 8,
      tapAttack,
    });
    const tap = (at: number, cancelled = false): boolean => {
      controls.down(1, { x: 50, y: 200 }, at);
      controls.up(1, at + 70, cancelled);
      return controls.takeAttack();
    };
    return { controls, tap };
  };

  it("does so only while automatic fire is off, and at once", () => {
    const { controls, tap } = setup(true);
    expect([tap(1000), tap(1200)]).toEqual([false, false]);
    expect(controls.firing()).toBe(false);
    expect(tap(2000)).toBe(true);
    expect(controls.takeAttack()).toBe(false);
    expect(tap(3000, true)).toBe(false);
    // The first tap of the two that turn the fire on again does attack.
    expect([tap(4000), tap(4200)]).toEqual([true, false]);
    expect(controls.firing()).toBe(true);
  });

  it("does not after a drag, or in another game", () => {
    const { controls, tap } = setup(true);
    tap(1000);
    tap(1200);
    controls.down(1, { x: 50, y: 200 }, 2000);
    controls.move(1, { x: 70, y: 200 });
    controls.up(1, 2100);
    expect(controls.takeAttack()).toBe(false);
    const other = setup(false);
    expect([other.tap(1000), other.tap(1200), other.tap(2000)]).toEqual([false, false, false]);
  });
});

describe("a second finger that aims", () => {
  const setup = (sensitivity = 1) => {
    const controls = createActionControls({
      reach: { left: 0, right: 224, top: 0, bottom: 299 },
      settings: () => ({ sensitivity, speed: 1 }),
      stick: 8,
      aims: true,
    });
    const run = (): number => controls.steer(null, 0);
    return { controls, run };
  };
  const { right, up } = BUTTON_BITS;

  it("lets the gun follow the first finger until the second one slides", () => {
    const { controls, run } = setup();
    expect(controls.aim()).toBeNull();
    controls.down(1, { x: 50, y: 200 }, 0);
    expect(controls.aim()).toBeNull();
    controls.move(1, { x: 62, y: 200 });
    expect([run(), controls.aim()]).toEqual([right, 2]);
    controls.down(2, { x: 150, y: 200 }, 100);
    expect([run(), controls.aim()]).toEqual([right, 2]);
    controls.move(2, { x: 150, y: 188 });
    expect([run(), controls.aim()]).toEqual([right, 0]);
    controls.move(2, { x: 138, y: 200 });
    expect([run(), controls.aim()]).toEqual([right, 6]);
    // It runs another way and still aims there, also when the second finger is back in its middle.
    controls.move(1, { x: 50, y: 180 });
    controls.move(2, { x: 149, y: 200 });
    expect(controls.aim()).toBe(6);
    expect(run() & up).toBe(up);
    controls.up(2, 900);
    expect(controls.aim()).not.toBe(6);
    expect(controls.takeBomb()).toBe(false);
  });

  it("uses button 2 when the second finger lifts without aiming", () => {
    const { controls } = setup();
    controls.down(1, { x: 50, y: 200 }, 0);
    controls.down(2, { x: 150, y: 200 }, 100);
    controls.move(2, { x: 152, y: 201 });
    expect(controls.takeBomb()).toBe(false);
    controls.up(2, 200);
    expect([controls.takeBomb(), controls.takeBomb()]).toEqual([true, false]);
    controls.down(2, { x: 150, y: 200 }, 300);
    controls.up(2, 400, true);
    expect(controls.takeBomb()).toBe(false);
    // Neither was a tap of the first finger.
    controls.up(1, 250);
    expect(controls.firing()).toBe(true);
  });

  it("does one or the other, whatever the sensitivity is", () => {
    for (const sensitivity of [0.5, 1, 3]) {
      for (let slide = 0; slide < 16; slide += 1) {
        const { controls } = setup(sensitivity);
        controls.down(1, { x: 50, y: 200 }, 0);
        controls.down(2, { x: 150, y: 200 }, 100);
        controls.move(2, { x: 150 + slide, y: 200 });
        const aimed = controls.aim() !== null;
        controls.up(2, 200);
        expect(controls.takeBomb()).toBe(!aimed);
      }
    }
  });

  it("goes on aiming when the first finger lifts, and does not run", () => {
    const { controls, run } = setup();
    controls.down(1, { x: 50, y: 200 }, 0);
    controls.move(1, { x: 70, y: 200 });
    controls.down(2, { x: 150, y: 200 }, 100);
    controls.move(2, { x: 150, y: 220 });
    controls.up(1, 200);
    expect([run(), controls.aim()]).toEqual([0, 4]);
  });
});
