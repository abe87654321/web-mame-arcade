import { describe, expect, it } from "vitest";
import { createEncoderChoice } from "./encoder-choice";

/** Feed `count` seconds of 60 fps at a cost in ms per frame. */
function feeder(choice: ReturnType<typeof createEncoderChoice>) {
  let frames = 0;
  let seconds = 0;
  return (mimeType: string | null, ms: number, count: number) => {
    for (let i = 0; i < count; i++) {
      frames += 60;
      seconds += (60 * ms) / 1000;
      choice.sample({ mimeType, frames, seconds });
    }
  };
}

describe("createEncoderChoice (T66)", () => {
  it("does not switch over a difference that could be noise", () => {
    const choice = createEncoderChoice();
    const feed = feeder(choice);
    feed("video/VP8", 5, 4);
    expect(choice.codec()).toBe("video/H264");
    feed("video/H264", 4.8, 5);
    expect(choice.deciding()).toBe(false);
    expect(choice.codec()).toBeNull();
  });

  it("does not count the slow first frames of a new encoder", () => {
    const choice = createEncoderChoice();
    const feed = feeder(choice);
    feed("video/VP8", 5, 4);
    feed("video/H264", 40, 1);
    feed("video/H264", 2, 4);
    expect(choice.codec()).toBe("video/H264");
  });

  it("waits while no frames are sent", () => {
    const choice = createEncoderChoice();
    const totals = { mimeType: "video/VP8", frames: 10, seconds: 1 };
    for (let i = 0; i < 100; i++) choice.sample(totals);
    expect(choice.deciding()).toBe(true);
    expect(choice.codec()).toBeNull();
  });

  it("leaves a browser alone that already sends H.264 or ignores the switch", () => {
    const already = createEncoderChoice();
    feeder(already)("video/H264", 5, 2);
    expect(already.deciding()).toBe(false);

    const ignores = createEncoderChoice();
    feeder(ignores)("video/VP8", 5, 8);
    expect(ignores.deciding()).toBe(false);
    expect(ignores.codec()).toBeNull();
  });
});
