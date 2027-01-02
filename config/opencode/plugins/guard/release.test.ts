import { expect, test } from "bun:test";
import { Effect } from "effect";
import { execFileSync } from "node:child_process";
import { mkdtempDisposableSync } from "node:fs";
import { inspect } from "./policy.ts";
import { candidates, guard } from "./release.ts";

test("guard keeps every cherry-pick operand and identifies shared ref updates", () => {
  const parse = (command: string) => inspect(`git ${command}`, "collab", "/tmp/opencode").merges;
  const picks = parse("cherry-pick -s -m 1 -X theirs base other..tip");
  expect(picks).toContainEqual({ dir: "/tmp/opencode", tip: "base", publish: false, kind: "cherry-pick" });
  expect(picks).toContainEqual({ dir: "/tmp/opencode", tip: "other..tip", publish: false, kind: "cherry-pick" });
  expect(parse("cherry-pick --skip")).toHaveLength(0);
  expect(parse("update-ref --stdin")[0]).toMatchObject({ kind: "update-ref", shared: true, stdin: true, tip: "" });
  expect(parse("update-ref -m note master next")[0]).toMatchObject({ kind: "update-ref", shared: true, tip: "next" });
  expect(parse("update-ref HEAD next")[0]).toMatchObject({ kind: "update-ref", shared: false, tip: "next" });
  expect(parse("update-ref --delete refs/heads/master")).toHaveLength(0);
});

test("a same-named branch in another repo is independent unless it resolves to the approved commit", async () => {
  using repo = mkdtempDisposableSync("/tmp/opencode/publish-guard-");
  const dir = repo.path;
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", dir, "-c", "user.name=Guard", "-c", "user.email=test@example.org", ...args], {
      env: { PATH: "/usr/bin", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
      encoding: "utf8",
    }).trim();
  git("init", "-q", "--template=", "-b", "topic");
  git("commit", "-qm", "approved", "--allow-empty");
  const original = git("rev-parse", "HEAD");
  const id = crypto.randomUUID();
  candidates.set(id, { branch: "topic", tip: original, base: "a".repeat(40), index: 0 });
  try {
    git("commit", "-qm", "rebased", "--allow-empty", "--amend");
    const current = git("rev-parse", "HEAD");
    expect(current).not.toBe(original);
    git("branch", "alias");
    git("branch", "approved", original);
    const blocked = (tip: string) => Effect.runPromise(guard(id, [{ dir, tip, publish: false }]));
    expect(await blocked(original)).toContain("Publish");
    expect(await blocked("approved")).toContain("Publish");
    const other = ["topic", "refs/heads/topic", current, current.slice(0, 12), "alias"];
    expect(await Promise.all(other.map(blocked))).toEqual(other.map(() => undefined));
    for (const command of [
      `git cherry-pick ${original}`,
      `git update-ref refs/heads/master ${original}`,
      "git update-ref --stdin",
    ]) {
      const { merges } = inspect(command, "collab", dir);
      expect(merges.length).toBeGreaterThan(0);
      expect(await Effect.runPromise(guard(id, merges))).toBeUndefined();
    }
  } finally {
    candidates.delete(id);
  }
  expect(await Effect.runPromise(guard(id, [{ dir, tip: "topic", publish: false }]))).toBeUndefined();
});
