import { describe, expect, it } from "vitest";
import { selectInputDelay, selectRollbackDelay } from "./delay";

describe("selectInputDelay", () => {
  it("floors at the minimum with no peers or zero RTT", () => {
    expect(selectInputDelay([])).toBe(2);
    expect(selectInputDelay([0, 0])).toBe(2);
  });

  it("sizes the delay from the worst measured RTT", () => {
    // One way: ceil(45 / 16.67 + 1.5) = 5.
    expect(selectInputDelay([90, 40])).toBe(5);
    // ceil(20 / 16.67 + 1.5) = 3.
    expect(selectInputDelay([40])).toBe(3);
    // Clamped so the schedule lead still fits one redundant packet.
    expect(selectInputDelay([400])).toBe(7);
  });

  it("respects explicit bounds and frame duration", () => {
    expect(selectInputDelay([90], { min: 1, max: 3 })).toBe(3);
    // A 10 ms frame: ceil(20 / 10 + 1.5) = 4.
    expect(selectInputDelay([40], { frameMs: 10, max: 8 })).toBe(4);
  });

  it("gives rollback one frame less, never under the floor", () => {
    expect(selectRollbackDelay([])).toBe(2);
    expect(selectRollbackDelay([40])).toBe(2);
    expect(selectRollbackDelay([100])).toBe(4);
    expect(selectRollbackDelay([400])).toBe(7);
  });

  it("ignores non-finite and negative readings", () => {
    expect(selectInputDelay([Number.NaN, -5, Number.POSITIVE_INFINITY])).toBe(2);
  });
});
