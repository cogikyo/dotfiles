import { expect, test } from "bun:test";
import { digest, type Bound } from "./item.ts";
import vectors from "./testdata/offers/digest.json";

test("the shared offer vectors give the frozen digests", () => {
  for (const { name, offer, digest: want } of vectors) expect(digest(offer as Bound), name).toBe(want);
});
