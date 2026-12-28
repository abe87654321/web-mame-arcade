/**
 * Which codec a stream host encodes a viewer's picture with. Browsers offer VP8
 * first, and VP8 is encoded on the CPU, which the game needs too. H.264 is what
 * graphics cards encode, but whether that is quicker depends on the machine, and
 * browsers do not say which chip they use. So time both on the live picture, and
 * keep H.264 only when it is clearly faster.
 */

/** Totals since the connection started, from WebRTC's `outbound-rtp` stats. */
export interface EncodeTotals {
  /** e.g. "video/H264"; null when the browser does not say. */
  mimeType: string | null;
  frames: number;
  seconds: number;
}

export interface EncoderChoice {
  /** The codec to encode with; null means the browser's own choice. */
  codec(): "video/H264" | null;
  /** False once decided: no more totals are needed. */
  deciding(): boolean;
  /** Feed the latest totals, about once a second. */
  sample(totals: EncodeTotals): void;
  /** The browser refused to switch: stay with its own choice. */
  giveUp(): void;
}

/** Skip the frames around a start or a switch: big first frames, new encoder. */
const SETTLE_FRAMES = 60;
/** Frames timed per codec: about two seconds. */
const TIMED_FRAMES = 120;
/** H.264 must take at most this share of the time, so noise does not decide. */
const WORTH_SWITCHING = 0.9;

export function createEncoderChoice(): EncoderChoice {
  let phase: "default" | "h264" | "decided" = "default";
  let codec: "video/H264" | null = null;
  let defaultCost = 0;
  let settleUntil: number | null = null;
  let from: EncodeTotals | null = null;

  function decide(choice: typeof codec): void {
    phase = "decided";
    codec = choice;
  }

  return {
    codec: () => codec,
    deciding: () => phase !== "decided",
    sample(totals) {
      if (phase === "decided") return;
      settleUntil ??= totals.frames + SETTLE_FRAMES;
      if (totals.frames < settleUntil) return;
      const isH264 = totals.mimeType?.toLowerCase() === "video/h264";
      // Already H.264, or the switch to it had no effect: nothing to compare.
      if (isH264 !== (phase === "h264")) {
        decide(null);
        return;
      }
      if (!from) {
        from = totals;
        return;
      }
      const frames = totals.frames - from.frames;
      if (frames < TIMED_FRAMES) return;
      const cost = (totals.seconds - from.seconds) / frames;
      if (phase === "h264") {
        decide(cost < defaultCost * WORTH_SWITCHING ? "video/H264" : null);
        return;
      }
      defaultCost = cost;
      phase = "h264";
      codec = "video/H264";
      settleUntil = null;
      from = null;
    },
    giveUp: () => decide(null),
  };
}
