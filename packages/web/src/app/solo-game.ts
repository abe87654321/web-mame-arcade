import type { Core, FrameInputs } from "../core/types";
import type { Pacer } from "../netplay/pacer";

/**
 * Plays a game alone with the page's own controls (T78). MAME left to run by
 * itself reads its own default keys and no gamepad, so the page runs the core a
 * frame at a time, as it does online, and gives each frame the sampled buttons.
 */
export function createSoloGame(deps: {
  core: Pick<Core, "step" | "debugInfo" | "setSilent" | "setMuted">;
  pacer: Pacer;
  /**
   * Called at the boundary of every frame that will actually be stepped,
   * before `core.step`. Not called while MAME is still building, and not on
   * a display refresh the pacer skips. Host-local work (e.g. reading the
   * game's state for the auto-fire gate) belongs here.
   */
  onFrame?: () => void;
}): { tick(localMask: number, inputs: FrameInputs): void } {
  const { core, pacer } = deps;
  let frame = 0;
  let built = false;

  return {
    tick(_localMask, inputs) {
      // The core refuses frames far ahead of its own, so none may pass before
      // MAME has built the game.
      built ||= core.debugInfo?.() !== "no-machine";
      if (!built) {
        pacer.reset();
        return;
      }
      if (frame === 0) {
        // Every frame draws itself as it runs. The core would draw it again on
        // each display refresh, which a slow computer cannot afford; silent
        // stops that, and the sound with it, so turn the sound back on.
        core.setSilent?.(true);
        core.setMuted?.(false);
      }
      // At most one frame per display refresh: every frame draws, and drawing a
      // second one that nobody sees slows a computer that is already behind.
      if (pacer.due() === 0) return;
      deps.onFrame?.();
      core.step(frame, inputs);
      frame += 1;
      pacer.consume(1);
    },
  };
}
