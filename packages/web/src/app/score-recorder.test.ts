import { describe, expect, it, vi } from "vitest";
import { BUTTON_BITS } from "../input/buttons";
import { createScoreRecorder } from "./score-recorder";

function setup(options: { active?: () => boolean; playing?: () => boolean } = {}) {
  let score: number | null = 0;
  const save = vi.fn();
  const recorder = createScoreRecorder({
    readScore: () => {
      if (score === null) throw new Error("no scoremap");
      return score;
    },
    active: options.active ?? (() => true),
    ...(options.playing ? { playing: options.playing } : {}),
    save,
    saveEvery: 3,
  });
  const play = (...values: (number | null)[]) => {
    for (const value of values) {
      score = value;
      recorder.sample();
    }
  };
  return { recorder, save, play };
}

describe("score recorder (T59)", () => {
  it("ignores everything before Start, such as the demo's score", () => {
    const { recorder, save, play } = setup();
    play(9000, 9000);
    recorder.buttons(BUTTON_BITS.b1);
    recorder.finish();
    expect(save).not.toHaveBeenCalled();
  });

  it("keeps the best score across a game over and a new game", () => {
    const { recorder, save, play } = setup();
    recorder.buttons(BUTTON_BITS.start);
    play(0, 100, 800, 800, 0, 50);
    recorder.finish();
    expect(save.mock.calls[0]).toEqual([null]);
    expect(save.mock.calls.at(-1)).toEqual([800]);
  });

  it("drops a value seen only once", () => {
    const { recorder, save, play } = setup();
    recorder.buttons(BUTTON_BITS.start);
    play(100, 99_999_999, 120, 120);
    recorder.finish();
    expect(save.mock.calls.at(-1)).toEqual([120]);
  });

  it("records the play without a score when the score cannot be read", () => {
    const { recorder, save, play } = setup();
    recorder.buttons(BUTTON_BITS.start);
    play(null, null, null, null);
    recorder.finish();
    expect(save.mock.calls).toEqual([[null]]);
  });

  it("does not count Start pressed in the room before the match", () => {
    let running = false;
    const { recorder, save } = setup({ active: () => running });
    recorder.buttons(BUTTON_BITS.start);
    expect(save).not.toHaveBeenCalled();
    running = true;
    recorder.buttons(BUTTON_BITS.start);
    expect(save).toHaveBeenCalledOnce();
  });

  it("counts the last points after a game over, and not the demo that follows", () => {
    let playing = false;
    const { recorder, save, play } = setup({ playing: () => playing });
    recorder.buttons(BUTTON_BITS.start);
    play(25_000, 25_000);
    playing = true;
    play(0, 0, 300);
    playing = false;
    play(500, 500, 500, 18_000, 18_000, 18_000);
    recorder.finish();
    expect(save.mock.calls.at(-1)).toEqual([500]);
  });
});
