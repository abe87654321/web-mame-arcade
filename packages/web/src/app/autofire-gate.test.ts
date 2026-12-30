import { describe, expect, it } from "vitest";
import { CoreCapabilityError } from "../core/errors";
import type { AutofireGate, AutofireState } from "../input/autofire";
import { createAutofireGate } from "./autofire-gate";
import type { TouchGameMap, TouchGameState } from "./touch-maps";

/** An AutofireState that records the gates it is given. */
function recordingState() {
  const gates = new Map<number, AutofireGate | null>();
  const state: AutofireState = {
    toggle: () => {},
    keyToggle: () => false,
    padSample: () => {},
    padChanged: () => {},
    b1: () => 0,
    setGate: (slot, gate) => {
      gates.set(slot, gate);
    },
    sampleTick: () => {},
    isOn: () => false,
    anyOn: () => false,
  };
  return { state, gates };
}

function mapReturning(state: TouchGameState | null | (() => TouchGameState)): TouchGameMap {
  return {
    read: (_core: unknown, _slot: number) => {
      if (state === null) throw new Error("no machine yet");
      return typeof state === "function" ? state() : state;
    },
  } as unknown as TouchGameMap;
}

function mapThrowing(error: unknown): TouchGameMap {
  return {
    read: (_core: unknown, _slot: number) => {
      throw error;
    },
  } as unknown as TouchGameMap;
}

/** `look` hands this map to `read`; the core is never actually read here. */
const core = { readMemory: () => new Uint8Array() };

describe("createAutofireGate", () => {
  it("reports a controllable ship as unsuppressed and unheld", () => {
    const { state, gates } = recordingState();
    const gate = createAutofireGate({
      core,
      map: mapReturning({ playing: true, ship: { x: 10, y: 20 }, credits: 1 }),
      state,
    });
    gate.update(0, 0);
    expect(gates.get(0)).toEqual({ suppress: false, hold: false });
  });

  it("suppresses on the name-entry screen even when a ship is there", () => {
    const { state, gates } = recordingState();
    const gate = createAutofireGate({
      core,
      map: mapReturning({
        playing: false,
        ship: { x: 10, y: 20 },
        credits: 0,
        naming: true,
      }),
      state,
    });
    gate.update(0, 0);
    expect(gates.get(0)).toEqual({ suppress: true, hold: false });
  });

  it("suppresses where there is nothing to act with", () => {
    const { state, gates } = recordingState();
    const gate = createAutofireGate({
      core,
      map: mapReturning({ playing: false, ship: null, credits: 0 }),
      state,
    });
    gate.update(0, 0);
    expect(gates.get(0)).toEqual({ suppress: true, hold: false });
  });

  it("uses drives, not ship, for a stick game", () => {
    // A stick map: canAct looks at `drives`, and `ship` stays null.
    let driving = false;
    const map: TouchGameMap = {
      stick: 4,
      read: (_core: unknown, _slot: number) => ({
        playing: true,
        ship: null,
        credits: 1,
        drives: driving,
      }),
    } as unknown as TouchGameMap;
    const { state, gates } = recordingState();
    const gate = createAutofireGate({ core, map, state });
    gate.update(0, 0);
    expect(gates.get(0)).toEqual({ suppress: true, hold: false });

    driving = true;
    gate.update(0, 0);
    expect(gates.get(0)).toEqual({ suppress: false, hold: false });
  });

  it("holds b1 when the game says holdFire", () => {
    const { state, gates } = recordingState();
    const gate = createAutofireGate({
      core,
      map: mapReturning({
        playing: true,
        ship: { x: 10, y: 20 },
        credits: 1,
        holdFire: true,
      }),
      state,
    });
    gate.update(0, 0);
    expect(gates.get(0)).toEqual({ suppress: false, hold: true });
  });

  it("keeps the prior gate when the game is not readable yet", () => {
    const { state, gates } = recordingState();
    const gate = createAutofireGate({ core, map: mapReturning(null), state });
    expect(() => gate.update(0, 0)).not.toThrow();
    expect(gates.has(0)).toBe(false);
  });

  it("keeps the prior gate when the core lacks the capability", () => {
    const { state, gates } = recordingState();
    const gate = createAutofireGate({
      core,
      map: mapThrowing(new CoreCapabilityError("readMemory", "T32")),
      state,
    });
    expect(() => gate.update(0, 0)).not.toThrow();
    expect(gates.has(0)).toBe(false);
  });

  it("only touches the slot it is told to", () => {
    const { state, gates } = recordingState();
    const gate = createAutofireGate({
      core,
      map: mapReturning({ playing: true, ship: { x: 1, y: 2 }, credits: 1 }),
      state,
    });
    gate.update(1, 1);
    expect(gates.get(1)).toEqual({ suppress: false, hold: false });
    expect(gates.has(0)).toBe(false);
  });
});
