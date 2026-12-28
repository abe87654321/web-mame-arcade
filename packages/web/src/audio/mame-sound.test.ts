import { describe, expect, it, vi } from "vitest";
import { takeOverMameSound, type MameSoundScope } from "./mame-sound";

function setup() {
  const module = { HEAPU8: new Uint8Array(64) };
  const original = vi.fn();
  const scope: MameSoundScope = { jsmame_stream_sink_update: original };
  const heard: number[][] = [];
  const sound = takeOverMameSound(scope, module, { play: (samples) => heard.push([...samples]) });
  return { module, original, scope, heard, sound };
}

describe("takeOverMameSound", () => {
  it("plays MAME's samples itself, from wherever the heap is now", () => {
    const { module, original, scope, heard } = setup();
    new Int16Array(module.HEAPU8.buffer).set([16384, -16384], 4);
    scope.jsmame_stream_sink_update!(8, 1);
    module.HEAPU8 = new Uint8Array(128);
    new Int16Array(module.HEAPU8.buffer).set([-32768, 0], 4);
    scope.jsmame_stream_sink_update!(8, 1);
    expect(heard).toEqual([[0.5, -0.5], [-1, 0]]);
    expect(original).not.toHaveBeenCalled();
  });

  it("does not play frames again while rollback replays them", () => {
    const { scope, heard, sound } = setup();
    sound!.setSilent(true);
    scope.jsmame_stream_sink_update!(0, 1);
    expect(heard).toHaveLength(0);
    sound!.setSilent(false);
    scope.jsmame_stream_sink_update!(0, 1);
    expect(heard).toHaveLength(1);
  });

  it("leaves a core without the hook alone", () => {
    expect(takeOverMameSound({}, { HEAPU8: new Uint8Array(0) }, { play: vi.fn() })).toBeNull();
  });
});
