import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseCatalogue } from "../catalogue";
import { pixelArt } from "./pixel-art";

describe("pixel art (T59)", () => {
  it("has a picture for every game in the catalogue", () => {
    const url = new URL("../../public/games.json", import.meta.url);
    const fallback = pixelArt(undefined);
    for (const game of parseCatalogue(JSON.parse(readFileSync(url, "utf8")))) {
      expect(game.genre, game.driver).toBeTruthy();
      expect(pixelArt(game.art), game.driver).not.toBe(fallback);
    }
  });
});
