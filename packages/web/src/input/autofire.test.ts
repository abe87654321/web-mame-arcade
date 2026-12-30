import { describe, expect, it } from "vitest";
import { BUTTON_BITS } from "./buttons";
import {
  createAutofireState,
  TOGGLE_KEY,
  type AutofireState,
} from "./autofire";

const { b1 } = BUTTON_BITS;

describe("createAutofireState", () => {
  it("never contributes b1 while off, whatever the gate or the tick", () => {
    const state = createAutofireState();
    state.setGate(0, { suppress: false, hold: true });
    for (let tick = 0; tick < 8; tick += 1) {
      for (const slot of [0, 1, 2, 3]) expect(state.b1(slot)).toBe(0);
      state.sampleTick();
    }
  });

  it("taps b1 on the shared rhythm while on with no gate", () => {
    const state = createAutofireState({ managed: [] });
    state.toggle(0);
    const pattern = [0, 1, 2, 3, 4, 5, 6, 7].map((tick) => {
      const on = state.b1(0) === b1;
      state.sampleTick();
      return on;
    });
    expect(pattern).toEqual([true, true, false, false, true, true, false, false]);
  });

  it("does not reset the rhythm phase when a slot turns on", () => {
    const state = createAutofireState({ managed: [] });
    state.sampleTick();
    state.sampleTick(); // tick 2: an "off" phase
    state.toggle(0);
    expect(state.b1(0)).toBe(0);
    state.sampleTick(); // tick 3: still "off"
    expect(state.b1(0)).toBe(0);
    state.sampleTick(); // tick 4: "on" again
    expect(state.b1(0)).toBe(b1);
  });

  it("is suppressed by the gate even on an on tick, and resumes when ungated", () => {
    const state = createAutofireState({ managed: [] });
    state.toggle(0);
    state.setGate(0, { suppress: true, hold: false });
    for (let tick = 0; tick < 4; tick += 1) {
      expect(state.b1(0)).toBe(0);
      state.sampleTick();
    }
    state.setGate(0, null);
    state.sampleTick(); // land on an on phase (tick 4)
    expect(state.b1(0)).toBe(b1);
  });

  it("holds b1 on every tick when the gate says hold", () => {
    const state = createAutofireState({ managed: [] });
    state.toggle(0);
    state.setGate(0, { suppress: false, hold: true });
    for (let tick = 0; tick < 8; tick += 1) {
      expect(state.b1(0)).toBe(b1);
      state.sampleTick();
    }
  });

  it("keeps every slot's state and gate to itself", () => {
    const state = createAutofireState({ managed: [] });
    state.toggle(1);
    state.setGate(1, { suppress: true, hold: false });
    expect(state.b1(1)).toBe(0);
    expect(state.isOn(0)).toBe(false);
    state.toggle(0);
    expect(state.b1(0)).toBe(b1); // slot 0 unaffected by slot 1's gate
    expect(state.isOn(1)).toBe(true);
    state.toggle(0);
    expect(state.b1(0)).toBe(0);
  });

  it("toggles the keyboard player on left Ctrl only", () => {
    const state = createAutofireState();
    expect(state.keyToggle("ControlRight")).toBe(false);
    expect(state.keyToggle("KeyZ")).toBe(false);
    expect(state.keyToggle(TOGGLE_KEY)).toBe(true);
    expect(state.isOn(0)).toBe(true);
    expect(state.keyToggle(TOGGLE_KEY)).toBe(true);
    expect(state.isOn(0)).toBe(false);
  });

  it("toggles a slot on the rising edge of its pad X, once", () => {
    const state = createAutofireState();
    state.padSample(1, true); // first sample, X already held: re-arms, no toggle
    expect(state.isOn(1)).toBe(false);
    state.padSample(1, false);
    state.padSample(1, true); // the rising edge
    expect(state.isOn(1)).toBe(true);
    state.padSample(1, true); // held: no further toggles
    state.padSample(1, true);
    expect(state.isOn(1)).toBe(true);
    state.padSample(1, false);
  });

  it("re-arms a slot without toggling when its live pad changes", () => {
    const state = createAutofireState();
    state.padSample(1, false);
    state.padSample(1, true);
    expect(state.isOn(1)).toBe(true);
    state.padSample(1, true); // X held while the pad is replaced
    state.padChanged(1);
    state.padSample(1, true); // new pad, X still held: no toggle
    expect(state.isOn(1)).toBe(true);
    state.padSample(1, false);
    state.padSample(1, true); // the new pad's own edge
    expect(state.isOn(1)).toBe(false);
  });

  it("starts managed slots suppressed and the rest plain", () => {
    const state = createAutofireState();
    state.toggle(0);
    state.toggle(2);
    expect(state.b1(0)).toBe(0); // suppressed until the first gate read
    expect(state.b1(2)).toBe(b1); // plain rhythm from the first tick
  });

  it("honours a custom managed set", () => {
    const onlyZero = createAutofireState({ managed: [0] });
    onlyZero.toggle(1);
    expect(onlyZero.b1(1)).toBe(b1);
    const none = createAutofireState({ managed: [] });
    none.toggle(0);
    expect(none.b1(0)).toBe(b1);
  });

  it("reports flips to onChange, from every path", () => {
    const seen: [number, boolean][] = [];
    const state = createAutofireState({
      managed: [],
      onChange: (slot, on) => seen.push([slot, on]),
    });
    state.toggle(0);
    state.keyToggle(TOGGLE_KEY);
    state.padSample(1, false);
    state.padSample(1, true);
    expect(seen).toEqual([
      [0, true],
      [0, false],
      [1, true],
    ]);
    state.setGate(0, { suppress: true, hold: false });
    state.sampleTick();
    expect(seen).toEqual([
      [0, true],
      [0, false],
      [1, true],
    ]); // gates and ticks do not report
  });

  it("exposes anyOn for skipping idle gate reads", () => {
    const state: AutofireState = createAutofireState();
    expect(state.anyOn()).toBe(false);
    state.toggle(1);
    expect(state.anyOn()).toBe(true);
    state.toggle(1);
    expect(state.anyOn()).toBe(false);
  });
});
