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
  "git push origin HEAD:refs/heads/main",
  "git push --tags origin",
  "git push --ta origin",
  "git push --no-tags --tags origin",
  "git push --repo=origin --tags",
  "git push --repo origin --tags",
  "git push -o ci.skip origin main",
  "git push -uo ci.skip origin main",
  "git push --signed=if-asked origin main",
  "git push --recurse-submodules check origin main",
  "git push --end-of-options origin main",
  "git send-pack --remote origin https://example/repo.git main",
  "git status && git push origin main",
  "git push origin main>/tmp/opencode/push.log",
  "env -u FOO git push origin main",
];

const missing: [string, string][] = [
  ["git push", "git push"],
  ["git push origin", "git push"],
  ["git push --tags", "git push"],
  ["git push --tags --no-tags origin", "git push"],
  ["git push --repo=origin", "git push"],
  ["git push --repo origin main", "git push"],
  ["git push --repo= main", "git push"],
  ["git push --repo= --tags", "git push"],
  ["git push --repo=origin --no-repo --tags", "git push"],
  ["git push --recurse-submodules check origin", "git push"],
  ["git push -o --repo=origin --tags", "git push"],
  ["git push --end-of-options origin", "git push"],
  ["git push -- --tags", "git push"],
  ["git push --all origin", "git push"],
  ["git push '' main", "git push"],
  ["git push origin ''", "git push"],
  ["/usr/lib/git-core/git-push origin", "git push"],
  ["git send-pack --remote origin https://example/repo.git", "git send-pack"],
  ["git send-pack --stdin origin", "git send-pack"],
];

const invalidOptions: [string, string][] = [
  ["git push --rec check origin", "ambiguous option `--rec`"],
  ["git push --unknown origin main", "unrecognized or ambiguous option `--unknown`"],
  ["git push --tags=1 origin", "unrecognized or ambiguous option `--tags=1`"],
  ["git push -z origin main", "unrecognized option `-z`"],
  ["git push --repo", "requires a value"],
  ["git push -o", "requires a value"],
  ["git send-pack origin --tags", "unrecognized or ambiguous option `--tags`"],
];

const multi = [
  "git push origin main && git push origin dev",
  "git push origin main; git send-pack origin dev",
  "git push origin main && git>/dev/null push origin dev",
  "sh -c 'git push origin main && git push origin dev'",
];

const held: [string, string, string][] = [
  ["git push --delete origin old-branch", repo, "rewrites or deletes"],
  ["git push -d origin old-branch", repo, "rewrites or deletes"],
  ["git push --force origin main", repo, "rewrites or deletes"],
  ["git push -f origin main", repo, "rewrites or deletes"],
  ["git push --force-with-lease=main origin main", repo, "rewrites or deletes"],
  ["git push origin HEAD:main --force-with-lea", repo, "rewrites or deletes"],
  ["git push --end-of-options origin +HEAD:main", repo, "rewrites or deletes"],
  ["git push origin :old-branch", repo, "rewrites or deletes"],
  ["git send-pack --force origin main", repo, "rewrites or deletes"],
];

const returned: [string, string, string][] = [
  [`cd ${repo}; git push origin main`, home, "with `workdir` set to the repo"],
  ["git -c user.name=test push origin main", repo, "`-c` or `--config-env`"],
  ["git >/dev/null push origin main", repo, "behind a wrapper, redirect, or helper path"],
  ["/usr/lib/git-core/git-push origin main", repo, "behind a wrapper, redirect, or helper path"],
  [`git -C ${path.join(home, "trend-personal")} push origin main`, repo, "no folder at"],
  ["git push origin main", leadPier, "approval on a card"],
  ["git push origin main", path.join(trend, "offer-engine/api"), "approval on a card"],
  [`git -C ${path.join(trend, "pfm/api")} send-pack origin main`, repo, "approval on a card"],
];

const benign = ["echo git push origin", "printf '%s\\n' git push origin"];

const linear = [
  "git merge --ff-only 6f79377a1e6efa19d725fa4e71e998ae8eb6182f",
  "git merge -q --ff-only feat",
  `git -C ${repo} merge --ff-only feat`,
  "git merge --ff-only git-merge",
  "git merge --abort",
  "git merge-base HEAD main",
  "git rebase main",
  "git rebase --no-rebase-merges main",
  "git fetch origin git-pull",
  "git add scripts/git-merge",
];

const labels = ["git merge", "git pull", "git rebase -r"];

const merges: [string, string][] = [
  ["git diff --cached --quiet && git merge --no-ff --no-commit 6f79377a1e6efa19d725fa4e71e998ae8eb6182f", "git merge"],
  ["git merge feat", "git merge"],
  ["git merge --ff-only", "git merge"],
  ["git merge --ff-only main feat", "git merge"],
  ["git merge --ff-only --no-ff feat", "git merge"],
  ["git merge --squash feat", "git merge"],
  ["git merge -m --abort feat", "git merge"],
  ["git merge --continue", "git merge"],
  ["sh -c 'git merge feat'", "git merge"],
  ["env git merge topic", "git merge"],
  ["command git merge topic", "git merge"],
  ["/usr/lib/git-core/git-merge feat", "git merge"],
  ["git pull --ff-only", "git pull"],
  ["git rebase -r main", "git rebase -r"],
  ["git rebase --rebase-merges=rebase-cousins main", "git rebase -r"],
];

describe("linear history policy", () => {
  test("allows fast-forward landing, recovery, rebase, and innocent mentions for every agent", () => {
    for (const command of linear) expect(inspect(command, "collab", repo).problems, command).toEqual([]);
    for (const command of linear) {
      const { problems } = inspect(command, "build/general", repo);
      expect(
        problems.filter((problem) => labels.some((label) => problem.startsWith(`\`${label}\``))),
        `build/general: ${command}`,
      ).toEqual([]);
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

  test("returns unreadable and card-only pushes to collab instead of asking", () => {
    for (const [command, dir, pattern] of returned) {
      const result = inspect(command, "collab", dir);
      expect(result.problems.join("\n"), command).toContain(pattern);
      expect(result.push, command).toBeUndefined();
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

test("find checks deletion and depth against every starting path after options", () => {
  const scratch = "/tmp/opencode/task";
  const deletion = "take only paths inside /tmp/opencode/";
  const depth = "requires `-maxdepth 2`";
  for (const [command, cwd, refusal] of [
    ["find -- /home/user/x -delete", scratch, deletion],
    ["find -D tree -D stat -L /home/user/x -delete", scratch, deletion],
    ["find -O$LEVEL /home/user/x -delete", scratch, deletion],
    ["find 2>/dev/null -- /home/user/x -delete", scratch, deletion],
    ["find '>' /home/user/x -delete", scratch, deletion],
    ["find -${OPT:-L} /home/user/x -delete", scratch, deletion],
    ["find '!x' /home/user/x -delete", scratch, deletion],
    ["find -- /home/user/x -exec rm {} +", scratch, deletion],
    ["find . -exec find -- /home/user/x -delete ';'", scratch, deletion],
    [`find -- ${scratch}/a -delete`, home],
    [`find -H -D tree -P -O2 ${scratch}/a -delete`, home],
    ["find -delete", scratch],
    ["find -delete", home, deletion],
    ["find -- / -name x", home, depth],
    ["find -- / -maxdepth 2", home],
    ["find '(x' / -name x", home, depth],
    ["find -${OPT:-L} / -name x", home, depth],
  ] as const) {
    const { problems } = inspect(command, "build/general", cwd);
    if (refusal) expect(problems.join("\n"), command).toContain(refusal);
    else expect(problems, command).toEqual([]);
  }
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
