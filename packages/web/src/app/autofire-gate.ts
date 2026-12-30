import type { Core } from "../core/types";
import type { AutofireState } from "../input/autofire";
import { canAct, look } from "./touch-game";
import type { TouchGameMap } from "./touch-maps";

/**
 * The per-frame game-state gate for auto-fire (approach B, T: autofire): once
 * per game frame, one read-only memory read of the local core per managed
 * slot, telling the auto-fire state whether the game wants b1 tapped, held,
 * or not at all (a name-entry screen, or nowhere to act). The read never
 * feeds `core.step`, so it cannot change machine state or desync peers.
 */
export function createAutofireGate(deps: {
  core: Pick<Core, "readMemory">;
  map: TouchGameMap;
  state: AutofireState;
}): {
  /** Update a slot's gate from the game's current state. Best effort: a
   *  failed read (core still loading, capability missing) keeps the prior
   *  gate and never throws into the frame loop. */
  update(localSlot: number, gameSlot: number): void;
} {
  const { core, map, state } = deps;
  return {
    update(localSlot, gameSlot) {
      try {
        const game = look(map, core, gameSlot);
        if (game === null) return;
        state.setGate(localSlot, {
          suppress: game.naming === true || !canAct(map, game),
          hold: game.holdFire === true,
        });
      } catch {
        // Not readable yet (or the core lacks readMemory): keep the prior
        // gate, which starts suppressed for a managed slot.
      }
    },
  };
}
