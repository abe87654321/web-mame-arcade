/**
 * Small original pictures for the lobby's game cards (T59). The repository has
 * no artwork of the games themselves. Each row is the left half of the picture;
 * the right half mirrors it.
 */

const COLOURS: Record<string, string> = {
  w: "#fffaf0",
  k: "#5b6472",
  r: "#e8512a",
  o: "#f2a93b",
  y: "#ffd35c",
  g: "#58b368",
  b: "#5aa9e6",
  s: "#f0c096",
};

const PICTURES: Record<string, readonly string[]> = {
  jet: [
    ".....w", ".....w", "....ww", "....wb", "....wb", "..r.wb",
    "..rwww", ".rwwww", "rwwwkw", "rr..ww", "...rww", "....oo",
  ],
  helicopter: [
    "k....g", ".k...g", "..k.gg", "...kgb", "....kb", "...kgg",
    "..k.gg", ".k..gg", "k....g", ".....g", ".....g", "...ggg",
  ],
  bee: [
    "..k...", "...k..", "....yy", "...yyk", ".ww.yy", "wwwwkk",
    "wwwwyy", ".wwwkk", "..w.yy", "....kk", ".....y", ".....k",
  ],
  soldier: [
    "...ggg", "..gggg", "..rrrr", "...sss", "...sks", "....ss",
    "..gggg", ".ggggg", ".sgggg", ".s.kkk", "...gg.", "..kkk.",
  ],
  jeep: [
    "......", "...ggg", "..gbbb", "..gbbb", ".ggggg", "gggggg",
    "gyygkk", "gyygkk", "gggggg", ".kk...", ".kk...", "......",
  ],
  shield: [
    "....rr", "..rryy", ".ryyyy", ".ryrrr", "ryyrww", "ryrwwo",
    "ryrwwo", "ryyrww", ".ryrrr", ".ryyyy", "..rryy", "....rr",
  ],
  tank: [
    ".....y", ".....y", ".....y", "kk.ggy", "kkggyy", "kkgyyy",
    "kkgyyy", "kkgyyy", "kkggyy", "kkgggg", "kk.ggg", "kk....",
  ],
  critter: [
    "b.....", ".b..bb", "..bbbb", ".bbbbb", ".bwwbb", ".bwkbb",
    ".bbbbb", "..bbrr", "..bbbb", ".b.bbb", "b..b.b", "..bb..",
  ],
  joystick: [
    "....rr", "...rrr", "...rrr", "....rr", ".....k", ".....k",
    ".....k", ".....k", "..oooo", ".ooooo", ".ooooo", "......",
  ],
};

// The same ship in other colours, for the other shooters.
const recolour = (name: string, from: string, to: string): readonly string[] =>
  PICTURES[name]!.map((row) =>
    [...row].map((cell) => (from.includes(cell) ? to[from.indexOf(cell)]! : cell)).join(""),
  );
PICTURES["jet-blue"] = recolour("jet", "rb", "bo");
PICTURES["jet-green"] = recolour("jet", "rb", "gy");
PICTURES["helicopter-blue"] = recolour("helicopter", "gb", "by");

/** The picture as an image address. */
export function pixelArt(name: string | undefined): string {
  const rows = PICTURES[name ?? ""] ?? PICTURES.joystick!;
  const cells = rows.flatMap((half, y) =>
    [...half, ...[...half].reverse()].map((cell, x) => {
      const colour = COLOURS[cell];
      return colour ? `<path fill="${colour}" d="M${x} ${y}h1v1h-1z"/>` : "";
    }),
  );
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 12 12" shape-rendering="crispEdges">${cells.join("")}</svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}
