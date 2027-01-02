import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import rules from "./rules.json";

test("a change to Commons visibility requires a rules review", () => {
  const files = {
    sessions: ["query", "inventory", "tags", "park", "park-detail", "roles"],
    guard: ["policy", "paths"],
    mail: ["field"],
    commons: [
      "policy",
      "snapshot",
      "topics",
      "extras",
      "controls",
      "counts",
      "timeline",
      "events",
      "store",
      "job",
      "activity",
      "records",
    ],
  };
  const hash = new Bun.CryptoHasher("sha256");
  for (const [dir, names] of Object.entries(files)) {
    for (const name of names) {
      const file = `${dir}/${name}.ts`;
      hash
        .update(file)
        .update("\0")
        .update(readFileSync(`${import.meta.dir}/../${file}`))
        .update("\0");
    }
  }
  expect(Number.isSafeInteger(rules.version) && rules.version >= 1).toBe(true);
  expect(
    rules.hash,
    "Review the hiding rules and update commons/rules.json. If this can hide more, raise version even on rollback. Tell GANGLIA BRIDGE, install the bundle on costello and check Lab before landing in dotfiles.",
  ).toBe(hash.digest("hex"));
});
