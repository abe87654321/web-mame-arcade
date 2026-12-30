import type { Dictionary, GameNames } from "./types";
import { en } from "./en";

// Placeholder until the Chinese (zh) translation is filled in. Spreading `en`
// keeps this a valid, complete dictionary so every commit compiles; a missing
// key would still be a type error once this is written out by hand.
export const zh: Dictionary = { ...en };

// Era arcade-hall names. Task 1 keeps only the drivers the core tests exercise;
// the full 12-driver table lands with the zh translation.
export const zhGames: GameNames = {
  twinbee: { title: "兵蜂", genre: "纵版射击" },
};
