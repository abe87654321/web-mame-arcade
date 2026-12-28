/** Plays the sound buffer on the browser's audio thread, which a busy page cannot delay. */
import { createSoundBuffer } from "./sound-buffer";

// TypeScript's DOM types do not cover the audio thread.
declare const sampleRate: number;
declare const registerProcessor: (name: string, processor: unknown) => void;
declare const AudioWorkletProcessor: new () => { readonly port: MessagePort };

class SoundProcessor extends AudioWorkletProcessor {
  private readonly buffer;

  constructor(options: { processorOptions: { inputRate: number } }) {
    super();
    this.buffer = createSoundBuffer(options.processorOptions.inputRate, sampleRate);
    this.port.onmessage = ({ data }: MessageEvent<Float32Array>) => this.buffer.push(data);
  }

  process(_inputs: Float32Array[][], [output]: Float32Array[][]): boolean {
    if (output?.[0] && output[1]) this.buffer.pull(output[0], output[1]);
    return true;
  }
}

registerProcessor("mame-sound", SoundProcessor);
