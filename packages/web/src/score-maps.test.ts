import { expect, it } from "vitest";
import { parseScoreMap } from "@wma/protocol";
import games from "../public/games.json";
import { scoreMaps } from "../vite.config";

it("builds the score map of every game into the site", () => {
  const files = new Map<string, string>();
  const build = scoreMaps().generateBundle as unknown as (this: {
    emitFile(file: { fileName: string; source: Uint8Array }): void;
  }) => void;
  build.call({
    emitFile: ({ fileName, source }) => files.set(fileName, new TextDecoder().decode(source)),
  });
  for (const { driver } of games) {
    const map = files.get(`static/scoremap/${driver}.json`);
    expect(parseScoreMap(JSON.parse(map ?? "null")).players).not.toHaveLength(0);
  }
});
