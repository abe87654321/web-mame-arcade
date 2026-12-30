import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parseScoreMap } from "./scoremap";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const scoremapDir = join(repoRoot, "core", "scoremap");

const games = JSON.parse(
  readFileSync(join(repoRoot, "packages", "web", "public", "games.json"), "utf8"),
) as { driver: string; maxPlayers: number }[];

/**
 * Guards the committed data files (not just the schema): every
 * `core/scoremap/*.json` must parse, and every game of the lobby must have a map
 * with each of its players. A malformed or missing file fails here before it can reach the
 * browser loader or the native verifier.
 */
describe("committed scoremaps (core/scoremap/*.json)", () => {
  const files = readdirSync(scoremapDir).filter((file) => file.endsWith(".json"));

  it("every committed file parses against the scoreMap schema", () => {
    for (const file of files) {
      const map = parseScoreMap(
        JSON.parse(readFileSync(join(scoremapDir, file), "utf8")),
      );
      expect(map.v).toBe(1);
      expect(map.players.length).toBeGreaterThan(0);
    }
  });

  it.each(games)("has every player of $driver", ({ driver, maxPlayers }) => {
    const map = parseScoreMap(
      JSON.parse(readFileSync(join(scoremapDir, `${driver}.json`), "utf8")),
    );
    expect(map.players.map((player) => player.slot)).toEqual(
      Array.from({ length: maxPlayers }, (_, slot) => slot),
    );
  });
});
