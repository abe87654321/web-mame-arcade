import { describe, expect, it, vi } from "vitest";
import type { FrameInputs } from "../core/types";
import { createPacer } from "../netplay/pacer";
import { createSoloGame } from "./solo-game";

describe("createSoloGame", () => {
  const setup = (info: () => string, onFrame?: () => void) => {
    let time = 0;
    const step = vi.fn<(frame: number, inputs: FrameInputs) => void>();
    const core = { step, debugInfo: info, setSilent: vi.fn(), setMuted: vi.fn() };
    const game = createSoloGame({
      core,
      pacer: createPacer({ frameMs: 10, now: () => time, maxDebt: 2 }),
      ...(onFrame ? { onFrame } : {}),
    });
    const tick = (after: number, inputs: FrameInputs): void => {
      time += after;
      game.tick(inputs[0], inputs);
    };
    return { core, step, tick };
  };

  it("gives every frame the buttons of all the local players", () => {
    const { step, tick } = setup(() => "t=0.0");
    tick(0, [1, 0, 0, 0]);
    tick(10, [2, 16, 0, 0]);
    expect(step.mock.calls).toEqual([
      [0, [1, 0, 0, 0]],
      [1, [2, 16, 0, 0]],
    ]);
  });

  it("keeps the game's speed on a faster display and after a hidden tab", () => {
    const { step, tick } = setup(() => "t=0.0");
    tick(0, [0, 0, 0, 0]);
    tick(5, [0, 0, 0, 0]);
    expect(step).toHaveBeenCalledTimes(1);
    tick(5, [0, 0, 0, 0]);
    expect(step).toHaveBeenCalledTimes(2);
    tick(60_000, [0, 0, 0, 0]);
    expect(step).toHaveBeenCalledTimes(3);
  });

  it("loses no time on a display that is a little faster than the game", () => {
    const { step, tick } = setup(() => "t=0.0");
    for (let i = 0; i < 125; i += 1) tick(8, [0, 0, 0, 0]);
    expect(step.mock.calls.length).toBeGreaterThanOrEqual(99);
    expect(step.mock.calls.length).toBeLessThanOrEqual(101);
  });

  it("stops the core drawing twice, and keeps its sound", () => {
    const { core, tick } = setup(() => "t=0.0");
    tick(0, [0, 0, 0, 0]);
    tick(10, [0, 0, 0, 0]);
    expect(core.setSilent.mock.calls).toEqual([[true]]);
    expect(core.setMuted.mock.calls).toEqual([[false]]);
    expect(core.setMuted.mock.invocationCallOrder[0]).toBeGreaterThan(
      core.setSilent.mock.invocationCallOrder[0]!,
    );
  });

  it("fires onFrame once per stepped frame, before the step", () => {
    const onFrame = vi.fn();
    const { step, tick } = setup(() => "t=0.0", onFrame);
    tick(0, [0, 0, 0, 0]);
    tick(5, [0, 0, 0, 0]); // not due yet: no frame
    tick(10, [0, 0, 0, 0]);
    expect(step).toHaveBeenCalledTimes(2);
    expect(onFrame).toHaveBeenCalledTimes(2);
    expect(onFrame.mock.invocationCallOrder![0]).toBeLessThan(
      step.mock.invocationCallOrder![0]!,
    );
    expect(onFrame.mock.invocationCallOrder![1]).toBeLessThan(
      step.mock.invocationCallOrder![1]!,
    );
  });

  it("does not fire onFrame while MAME is still building", () => {
    const onFrame = vi.fn();
    let info = "no-machine";
    const { step, tick } = setup(() => info, onFrame);
    for (let i = 0; i < 5; i += 1) tick(10, [0, 0, 0, 0]);
    expect(onFrame).not.toHaveBeenCalled();
    expect(step).not.toHaveBeenCalled();
    info = "t=0.0";
    tick(10, [0, 0, 0, 0]);
    expect(onFrame).toHaveBeenCalledTimes(1);
    expect(step).toHaveBeenCalledTimes(1);
  });

  it("starts at frame 0 once MAME has built the game", () => {
    let info = "no-machine";
    const { step, tick } = setup(() => info);
    for (let i = 0; i < 300; i += 1) tick(10, [0, 0, 0, 0]);
    expect(step).not.toHaveBeenCalled();
    info = "t=0.0";
    tick(10, [0, 0, 0, 0]);
    expect(step.mock.calls).toEqual([[0, [0, 0, 0, 0]]]);
  });
});
