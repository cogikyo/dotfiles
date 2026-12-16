import { describe, expect, test } from "bun:test";
import path from "node:path";
import { home } from "./paths.ts";
import { inspect } from "./policy.ts";

const repo = path.join(home, "dotfiles");
const leadPier = path.join(home, "LeadPier");
const trend = path.join(home, "trend");

const allowed = [
  "git push origin main",
  "git push -u origin feat",
  "git push --set-upstream origin feat",
  "git push origin HEAD:refs/heads/main",
  "git push origin --tags",
  "git push --tags origin",
  "git push --ta origin",
  "git push --no-tags --tags origin",
  "git push --repo=origin --tags",
  "git push --repo origin --tags",
  "git push --rep=origin --tags",
  "git push --repo=origin origin main",
  "git push -o ci.skip origin main",
  "git push -oci.skip origin main",
  "git push -uo ci.skip origin main",
  "git push --push-option ci.skip origin main",
  "git push --push-option=ci.skip origin main",
  "git push --signed origin main",
  "git push --signed=if-asked origin main",
  "git push --recurse-submodules=check origin main",
  "git push --recurse-submodules check origin main",
  "git push --recur check origin main",
  "git push --no-recurse-submodules origin main",
  "git push --no-verify origin main",
  "git push -- origin main",
  "git push --end-of-options origin main",
  `git -C ${repo} push origin main`,
  `git -C ${path.join(home, "trend-personal")} push origin main`,
  "git send-pack origin main",
  "git send-pack --end-of-options https://example/repo.git main",
  "git send-pack --remote origin https://example/repo.git main",
  "git send-pack --rem origin https://example/repo.git main",
  "git status && git push origin main",
  "echo hi>/dev/null && git push origin main",
  "git push origin main>/tmp/opencode/push.log",
  "env -u FOO git push origin main",
];

const missing: [string, string][] = [
  ["git push", "git push"],
  ["git push origin", "git push"],
  ["git push -u origin", "git push"],
  ["git push --tags", "git push"],
  ["git push --tags --no-tags origin", "git push"],
  ["git push --tags --no-ta origin", "git push"],
  ["git push --repo=origin", "git push"],
  ["git push --repo origin", "git push"],
  ["git push --repo=origin main", "git push"],
  ["git push --repo origin main", "git push"],
  ["git push --rep=origin main", "git push"],
  ["git push --repo= main", "git push"],
  ["git push --repo= --tags", "git push"],
  ["git push --repo=origin --no-repo --tags", "git push"],
  ["git push --repo=origin --no-rep --tags", "git push"],
  ["git push --recurse-submodules check origin", "git push"],
  ["git push --recurse-submodules=check origin", "git push"],
  ["git push --recur check origin", "git push"],
  ["git push --no-recurse-submodules origin", "git push"],
  ["git push -o ci.skip origin", "git push"],
  ["git push -o --repo=origin --tags", "git push"],
  ["git push --push-option ci.skip origin", "git push"],
  ["git push --push-option --repo=origin --tags", "git push"],
  ["git push -- origin", "git push"],
  ["git push --end-of-options origin", "git push"],
  ["git push -- --tags", "git push"],
  ["git push --all origin", "git push"],
  ["git push --force-with-lease origin", "git push"],
  ["git push '' main", "git push"],
  ["git push origin ''", "git push"],
  ["git push '' --tags", "git push"],
  ["git push --repo=origin '' --tags", "git push"],
  ["/usr/lib/git-core/git-push origin", "git push"],
  ["git send-pack origin", "git send-pack"],
  ["git send-pack --remote origin https://example/repo.git", "git send-pack"],
  ["git send-pack --remote=origin https://example/repo.git", "git send-pack"],
  ["git send-pack --rem origin https://example/repo.git", "git send-pack"],
  ["git send-pack --stdin origin", "git send-pack"],
];

const invalidOptions: [string, string][] = [
  ["git push --rec check origin", "ambiguous option `--rec`"],
  ["git push --fo origin main", "ambiguous option `--fo`"],
  ["git push --unknown origin main", "unrecognized or ambiguous option `--unknown`"],
  ["git push --tags=1 origin", "unrecognized or ambiguous option `--tags=1`"],
  ["git push --no-ipv4 origin main", "unrecognized or ambiguous option `--no-ipv4`"],
  ["git push -z origin main", "unrecognized option `-z`"],
  ["git push --repo", "requires a value"],
  ["git push -o", "requires a value"],
  ["git send-pack origin --tags", "unrecognized or ambiguous option `--tags`"],
  ["git send-pack --repo=origin main", "unrecognized or ambiguous option `--repo=origin`"],
  ["git send-pack -o ci.skip origin main", "unrecognized option `-o`"],
];

const multi = [
  "git push origin main && git push origin dev",
  `git -C ${repo} push origin main && git -C ${path.join(home, "cogikyo")} push origin main`,
  "git push origin main; git send-pack origin dev",
  "git push origin main && git>/dev/null push origin dev",
  "sh -c 'git push origin main && git push origin dev'",
];

const held: [string, string, string][] = [
  ["git push --delete origin old-branch", repo, "rewrites or deletes"],
  ["git push -d origin old-branch", repo, "rewrites or deletes"],
  ["git push --force origin main", repo, "rewrites or deletes"],
  ["git push -f origin main", repo, "rewrites or deletes"],
  ["git push --force-with-lease origin main", repo, "rewrites or deletes"],
  ["git push --force-with-lease=main origin main", repo, "rewrites or deletes"],
  ["git push origin HEAD:main --force-with-lea", repo, "rewrites or deletes"],
  ["git push origin +HEAD:main", repo, "rewrites or deletes"],
  ["git push --end-of-options origin +HEAD:main", repo, "rewrites or deletes"],
  ["git push origin :old-branch", repo, "rewrites or deletes"],
  ["git send-pack --force origin main", repo, "rewrites or deletes"],
  ["git push origin main", leadPier, `under ${leadPier}`],
  ["git push origin main", path.join(trend, "offer-engine/api"), `under ${trend}`],
  ["git push origin main", path.join(trend, "pfm/api"), `under ${trend}`],
  ["git send-pack origin main", path.join(trend, "future-project"), `under ${trend}`],
  [`git -C ${path.join(trend, "offer-engine/api")} push origin main`, repo, `under ${trend}`],
  [`git -C ${path.join(trend, "pfm/api")} send-pack origin main`, repo, `under ${trend}`],
  ["git -c user.name=test push origin main", repo, "`-c` or `--config-env`"],
  ["git >/dev/null push origin main", repo, "behind a wrapper, redirect, or helper path"],
  ["/usr/lib/git-core/git-push origin main", repo, "behind a wrapper, redirect, or helper path"],
];

const benign = [
  "echo git push",
  "echo git push origin",
  "echo git push && echo git push",
  "printf '%s\\n' git push origin",
];

const linear = [
  "git merge --ff-only 6f79377a1e6efa19d725fa4e71e998ae8eb6182f",
  "git merge -q --ff-only feat",
  "git merge --ff-only --verify-signatures --no-stat --no-progress --no-edit feat",
  `git -C ${repo} merge --ff-only feat`,
  "git merge --ff-only git-merge",
  "git merge --abort",
  "git merge --quit",
  "git merge-base HEAD main",
  "git merge-tree --write-tree main feat",
  "git rebase main",
  "git rebase --no-rebase-merges main",
  "git rebase --onto main old feat",
  "git rebase -Xours main",
  "git fetch origin",
  "git fetch origin git-pull",
  "git log origin/git-merge",
  "git add scripts/git-merge",
  "man git-merge",
];

const labels = ["git merge", "git pull", "git rebase -r"];

const merges: [string, string][] = [
  ["git diff --cached --quiet && git merge --no-ff --no-commit 6f79377a1e6efa19d725fa4e71e998ae8eb6182f", "git merge"],
  ["git merge feat", "git merge"],
  ["git merge --ff feat", "git merge"],
  ["git merge --ff-only", "git merge"],
  ["git merge --ff-only main feat", "git merge"],
  ["git merge --ff-only --no-ff feat", "git merge"],
  ["git merge --ff-only -m note feat", "git merge"],
  ["git merge --squash feat", "git merge"],
  ["git merge -m --abort feat", "git merge"],
  ["git merge --continue", "git merge"],
  ["sh -c 'git merge feat'", "git merge"],
  ["env git merge topic", "git merge"],
  ["command git merge topic", "git merge"],
  ["/usr/lib/git-core/git-merge feat", "git merge"],
  ["git pull", "git pull"],
  ["git pull --rebase origin main", "git pull"],
  ["git pull --ff-only", "git pull"],
  ["git rebase -r main", "git rebase -r"],
  ["git rebase --rebase-merges=rebase-cousins main", "git rebase -r"],
];

describe("linear history policy", () => {
  test("allows fast-forward landing, recovery, rebase, and innocent mentions", () => {
    for (const command of linear) expect(inspect(command, "collab", repo).problems, command).toEqual([]);
  });

  test("ignores git-merge and git-pull words outside command position for every agent", () => {
    for (const agent of ["collab", "build/general"]) {
      for (const command of linear) {
        const { problems } = inspect(command, agent, repo);
        expect(
          problems.filter((problem) => labels.some((label) => problem.startsWith(`\`${label}\``))),
          `${agent}: ${command}`,
        ).toEqual([]);
      }
    }
  });

  test("denies merge-producing commands and pull for every agent", () => {
    for (const agent of ["collab", "build/general"]) {
      for (const [command, label] of merges) {
        const { problems } = inspect(command, agent, repo);
        expect(
          problems.some((problem) => problem.startsWith(`\`${label}\``)),
          `${agent}: ${command}`,
        ).toBe(true);
      }
    }
  });
});

describe("git push policy", () => {
  test("allows single explicit pushes for collab", () => {
    for (const command of allowed) {
      const result = inspect(command, "collab", repo);
      expect(result.problems, command).toEqual([]);
      expect(result.push, command).toBeUndefined();
    }
  });

  test("denies missing remote or branch/refspec in problems", () => {
    for (const [command, sub] of missing) {
      const result = inspect(command, "collab", repo);
      expect(result.problems, command).toContain(`specify both remote and branch/refspec on \`${sub}\``);
    }
  });

  test("fails closed on unrecognized, ambiguous, or incomplete push options", () => {
    for (const [command, pattern] of invalidOptions) {
      const result = inspect(command, "collab", repo);
      expect(
        result.problems.some((problem) => problem.includes(pattern)),
        `${command} -> ${JSON.stringify(result.problems)}`,
      ).toBe(true);
    }
  });

  test("denies multiple pushes in a single command", () => {
    for (const command of multi) {
      const result = inspect(command, "collab", repo);
      expect(result.problems, command).toContain("push one repository per command");
    }
  });

  test("preserves push ask holds when remote and branch are explicit", () => {
    for (const [command, dir, pattern] of held) {
      const result = inspect(command, "collab", dir);
      expect(result.problems, command).toEqual([]);
      expect(result.push, command).toContain(pattern);
    }
  });

  test("does not false-deny non-head git push mentions", () => {
    for (const command of benign) {
      const result = inspect(command, "collab", repo);
      expect(result.problems, command).toEqual([]);
      expect(result.push, command).toBeUndefined();
    }
  });

  test("still denies child agents on explicit push and enforces structural checks", () => {
    const explicit = inspect("git push origin main", "build/general", repo);
    expect(explicit.problems.some((problem) => problem.includes("children may not run"))).toBe(true);

    const bare = inspect("git push", "build/general", repo);
    expect(bare.problems).toContain("specify both remote and branch/refspec on `git push`");

    const both = inspect("git push origin main && git push origin dev", "build/general", repo);
    expect(both.problems).toContain("push one repository per command");
  });
});

describe("opencode api policy", () => {
  test("denies every server API call, including the role RPC, and points at the session tools", () => {
    for (const command of [
      "opencode api get /api/info",
      "opencode api post /api/rpc/sessions/setRole --data '{}'",
      "opencode-v2 api POST /api/rpc/sessions/setRole?x=1",
    ]) {
      for (const agent of ["collab", "build/general"]) {
        const denial = inspect(command, agent, repo).problems.find((problem) =>
          problem.includes("OpenCode server API"),
        );
        expect(denial, `${agent}: ${command}`).toContain("tools.opencode.session_role");
        expect(denial, `${agent}: ${command}`).toContain("tools.opencode.session_create");
      }
    }
  });
});
