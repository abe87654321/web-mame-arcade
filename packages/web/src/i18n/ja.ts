import type { Dictionary, GameNames } from "./types";
import { en } from "./en";

// Placeholder until the Japanese (ja) translation is filled in.
export const ja: Dictionary = { ...en };

// Japanese original titles. Task 1 keeps only the drivers the core tests exercise.
export const jaGames: GameNames = {
  twinbee: { title: "兵蜂" },
};
