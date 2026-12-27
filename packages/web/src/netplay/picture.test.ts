import { expect, it } from "vitest";
import { pictureSize } from "./picture";

it("keeps arcade-sized pictures and shrinks larger ones by whole numbers", () => {
  expect(pictureSize(320, 224)).toEqual({ width: 320, height: 224 });
  expect(pictureSize(640, 480)).toEqual({ width: 320, height: 240 });
  expect(pictureSize(1920, 1080)).toEqual({ width: 384, height: 216 });
});
