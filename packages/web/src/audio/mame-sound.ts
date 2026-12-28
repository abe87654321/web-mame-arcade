/**
 * Plays MAME's sound in place of its own browser backend (`js_sound.js`). That
 * one keeps no reserve and fills the sound card from the page's main thread, so
 * whenever the game ran slightly slow the sound chopped on and off, for the host
 * and, through the stream, for every guest and watcher.
 *
 * MAME hands over its samples through a global function, so no core rebuild is
 * needed. Rollback replays frames that were already heard; those stay silent.
 */
import { createSoundBuffer } from "./sound-buffer";
import workletUrl from "./sound-worklet?worker&url";

/** MAME's `-samplerate` default, which every core runs with. */
const MAME_RATE = 48_000;
const RESUME_EVERY_MS = 1000;
/** What an audio thread asks for at a time. */
const PULL_FRAMES = 128;

/** Where MAME looks for its sound functions; `window` in the browser. */
export interface MameSoundScope {
  jsmame_stream_sink_update?: (pointer: number, frames: number) => void;
}

export interface SoundOutput {
  /** Interleaved stereo samples at 48 kHz. */
  play(samples: Float32Array): void;
}

export interface MameSound {
  /** Drop the sound of frames that are simulated again. */
  setSilent(on: boolean): void;
}

/** Route MAME's samples to `output`; null when this core has no such hook. */
export function takeOverMameSound(
  scope: MameSoundScope,
  module: { HEAPU8: Uint8Array },
  output: SoundOutput,
): MameSound | null {
  if (typeof scope.jsmame_stream_sink_update !== "function") return null;
  let silent = false;
  scope.jsmame_stream_sink_update = (pointer, frames) => {
    if (silent) return;
    // Read the heap every time: it moves when the emulator's memory grows.
    const pcm = new Int16Array(module.HEAPU8.buffer, pointer, frames * 2);
    const samples = new Float32Array(pcm.length);
    for (let i = 0; i < pcm.length; i++) samples[i] = pcm[i]! / 32768;
    output.play(samples);
  };
  return {
    setSilent(on) {
      silent = on;
    },
  };
}

/** The page's sound card; null when the browser has no Web Audio. */
export function createSoundOutput(win: Window & typeof globalThis): SoundOutput | null {
  if (typeof win.AudioContext !== "function") return null;
  const context = new win.AudioContext({ sampleRate: MAME_RATE, latencyHint: "interactive" });
  let send: ((samples: Float32Array) => void) | null = null;
  let resumedAt = Number.NEGATIVE_INFINITY;

  /** Without an audio thread (a page not served over HTTPS): the main thread. */
  function playOnMainThread(): void {
    const buffer = createSoundBuffer(MAME_RATE, context.sampleRate);
    const node = context.createScriptProcessor(1024, 0, 2);
    node.onaudioprocess = ({ outputBuffer }) => {
      const left = outputBuffer.getChannelData(0);
      const right = outputBuffer.getChannelData(1);
      // In the audio thread's small steps: the buffer stretches the sound once
      // per step, and a slowed game needs that more often than once per 1024.
      for (let at = 0; at < left.length; at += PULL_FRAMES) {
        buffer.pull(left.subarray(at, at + PULL_FRAMES), right.subarray(at, at + PULL_FRAMES));
      }
    };
    node.connect(context.destination);
    send = (samples) => buffer.push(samples);
  }

  async function playOnAudioThread(): Promise<void> {
    await context.audioWorklet.addModule(workletUrl);
    const node = new win.AudioWorkletNode(context, "mame-sound", {
      numberOfInputs: 0,
      outputChannelCount: [2],
      processorOptions: { inputRate: MAME_RATE },
    });
    node.connect(context.destination);
    send = (samples) => node.port.postMessage(samples, [samples.buffer]);
  }

  if (context.audioWorklet) {
    playOnAudioThread().catch((error: unknown) => {
      console.warn(`[sound] no audio thread: ${String(error)}`);
      playOnMainThread();
    });
  } else playOnMainThread();

  return {
    play(samples) {
      send?.(samples);
      // Blocked until a click, or stopped by the system (a call, a new headset).
      if (context.state === "running") return;
      const at = performance.now();
      if (at - resumedAt < RESUME_EVERY_MS) return;
      resumedAt = at;
      void context.resume().catch(() => {});
    },
  };
}
