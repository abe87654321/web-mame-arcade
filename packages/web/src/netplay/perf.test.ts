import { describe, expect, it } from "vitest";
import { createPerfMeter } from "./perf";

describe("createPerfMeter", () => {
  it("records named parts and the tick total", () => {
    let clock = 0;
    const meter = createPerfMeter({ now: () => clock });

    meter.measure("tick", () => {
      clock += 2;
      meter.measure("step", () => {
        clock += 10;
      });
      clock += 2;
    });

    const snapshot = meter.snapshot();
    expect(snapshot.samples).toBe(1);
    expect(snapshot.tick.meanMs).toBe(14);
    expect(snapshot.parts.step).toBe(10);
    expect(snapshot.parts.save).toBe(0);
  });

  it("computes the residual as tick minus every named part", () => {
    let clock = 0;
    const meter = createPerfMeter({ now: () => clock });

    meter.measure("tick", () => {
      meter.measure("step", () => {
        clock += 10;
      });
      meter.measure("save", () => {
        clock += 2;
      });
      meter.measure("send", () => {
        clock += 1;
      });
      clock += 3;
    });

    expect(meter.snapshot().residualMs).toBe(3);
  });

  it("never reports a negative residual", () => {
    let clock = 0;
    const meter = createPerfMeter({ now: () => clock });

    meter.measure("tick", () => {
      clock += 1;
    });
    meter.measure("step", () => {
      clock += 5;
    });

    expect(meter.snapshot().residualMs).toBe(0);
  });

  it("reports the fraction of the tick outside core.step", () => {
    let clock = 0;
    const meter = createPerfMeter({ now: () => clock });

    meter.measure("tick", () => {
      meter.measure("step", () => {
        clock += 12;
      });
      meter.measure("save", () => {
        clock += 4;
      });
      clock += 4;
    });

    const snapshot = meter.snapshot();
    expect(snapshot.outsideCoreMs).toBe(8);
    expect(snapshot.outsideCorePct).toBe(40);
  });

  it("ignores the first rAF arrival for gap and measures gaps afterwards", () => {
    const meter = createPerfMeter({ now: () => 0 });

    meter.noteRaf(0);
    expect(meter.snapshot().raf.longestGapMs).toBe(0);

    meter.noteRaf(16);
    meter.noteRaf(50);
    meter.noteRaf(120);

    const raf = meter.snapshot().raf;
    expect(raf.arrivals).toBe(4);
    expect(raf.longestGapMs).toBe(70);
    expect(raf.gapsOver50).toBe(1);
  });

  it("computes fps over the rolling window", () => {
    const meter = createPerfMeter({ now: () => 1000, windowMs: 1000 });
    for (let at = 0; at <= 1000; at += 100) meter.noteRaf(at);

    expect(meter.snapshot().raf.fps).toBe(10);
  });

  it("separates active ticks (which stepped a frame) from waiting ticks", () => {
    let clock = 0;
    const meter = createPerfMeter({ now: () => clock });

    // Waiting tick: no core.step, only scheduling overhead.
    meter.measure("tick", () => {
      clock += 1;
    });
    // Active tick: one stepped frame.
    meter.measure("tick", () => {
      meter.measure("step", () => {
        clock += 12;
      });
      clock += 4;
    });

    const snapshot = meter.snapshot();
    expect(snapshot.samples).toBe(2);
    expect(snapshot.activeSamples).toBe(1);
    expect(snapshot.activeTick.meanMs).toBe(16);
    expect(snapshot.activeParts.step).toBe(12);
    expect(snapshot.activeOutsideCoreMs).toBe(4);
    expect(snapshot.activeOutsideCorePct).toBe(25);
  });

  it("returns a copy and clears on reset", () => {
    let clock = 0;
    const meter = createPerfMeter({ now: () => clock });

    meter.measure("tick", () => {
      clock += 10;
    });
    meter.noteRaf(0);
    meter.noteRaf(16);

    const snapshot = meter.snapshot();
    snapshot.parts.step = 999;
    snapshot.raf.arrivals = 999;

    expect(meter.snapshot().parts.step).toBe(0);
    expect(meter.snapshot().raf.arrivals).toBe(2);

    meter.reset();
    expect(meter.snapshot()).toMatchObject({
      samples: 0,
      residualMs: null,
      outsideCoreMs: null,
      outsideCorePct: null,
      raf: { arrivals: 0, fps: 0, longestGapMs: 0, gapsOver50: 0 },
      tick: { meanMs: 0, p95Ms: 0, maxMs: 0 },
    });
  });
});
