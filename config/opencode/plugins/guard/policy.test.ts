import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { home } from "./paths.ts";
import { createCopy, inspect } from "./policy.ts";
import { review } from "./review.ts";

const repo = path.join(home, "dotfiles");
const leadPier = path.join(home, "LeadPier");
const trend = path.join(home, "trend");

test("only covered repositories must create worktrees through cleanup", async () => {
  const scratch = mkdtempSync("/tmp/opencode/guard-create-");
  const native = (directory: string) =>
    review({ tool: "opencode_worktree_create", input: { name: "task" }, directory, agent: "collab" });
  try {
    execFileSync("git", ["init", "-q", "--template=", scratch], {
      env: { ...process.env, GIT_NO_LAZY_FETCH: "1", GIT_OPTIONAL_LOCKS: "0" },
    });
    const add = "git worktree add -b task .worktrees/task HEAD";
    for (const command of [
      add,
      `git -C ${repo} worktree add ../work task`,
      `env ${add}`,
      `bash -c '${add}'`,
      "git worktree add -- --detach",
      "git worktree add --lock --reason --detach path existing",
      "git worktree add --detach --no-detach path existing",
      "git worktree add -b draft --detach path HEAD",
    ])
      expect(inspect(command, "collab", repo).problems.join(" "), command).toContain('action: "create"');
    for (const agent of ["collab", "build/general", "review/general"]) {
      for (const flag of ["--detach", "-d"]) {
        const { problems } = inspect(`git worktree add ${flag} /tmp/opencode/review HEAD`, agent, repo);
        const message = problems.join(" ");
        expect(problems, `${agent} ${flag}`).toContain(createCopy);
        expect(message, `${agent} ${flag}`).toContain('action: "create"');
        expect(message, `${agent} ${flag}`).toContain("git archive");
        if (agent !== "collab") expect(message, `${agent} ${flag}`).toContain("children may not run");
      }
      expect(inspect("git worktree remove --force task", agent, repo).problems.join(" ")).toContain("cleanup");
      expect(inspect(add, agent, repo).problems.join(" ")).toContain('action: "create"');
    }
    expect(await native(repo)).toMatchObject({ problem: expect.stringContaining('action: "attach"') });
    for (const command of [
      "git worktree list",
      `echo ${add}`,
      `git -C ${scratch} worktree add x existing`,
      `git -C ${scratch} worktree add --detach /tmp/opencode/review HEAD`,
      `git -C ${scratch} worktree add -d /tmp/opencode/review HEAD`,
    ])
      expect(inspect(command, "collab", repo).problems, command).toEqual([]);
    for (const dir of [leadPier, trend, scratch, path.join(home, ".cache/src/upstream")]) {
      for (const command of [
        add,
        "git worktree add --detach /tmp/opencode/review HEAD",
        "git worktree add -d /tmp/opencode/review HEAD",
      ])
        expect(inspect(command, "collab", dir).problems, `${dir}: ${command}`).toEqual([]);
      expect(await native(dir)).toEqual({});
    }
    mkdirSync(`${scratch}/.git/info`, { recursive: true });
    symlinkSync(`${scratch}/exclude`, `${scratch}/.git/info/exclude`);
    expect(inspect(add, "collab", scratch).problems.join(" ")).toContain('action: "create"');
    writeFileSync(`${scratch}/AGENTS.md`, "Sensitive repo");
    expect(inspect(add, "collab", scratch).problems).toEqual([]);
    expect(inspect("git worktree add --detach /tmp/opencode/review HEAD", "collab", scratch).problems).toEqual([]);
    expect(await native(scratch)).toEqual({});
  } finally {
    rmSync(scratch, { recursive: true });
  }
});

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
  ["bash <<'A' <<'B'\necho one\nA\ngit push\nB", "git push"],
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
  const deletion = "reach only named items in `/tmp`";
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
    [`find -D tree -P -O2 ${scratch}/a -delete`, home],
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

test("rm and find delete only in temp files, Trash and rebuildable caches", () => {
  const box = mkdtempSync("/tmp/opencode/guard-rm-");
  mkdirSync(path.join(box, "real"));
  symlinkSync(home, path.join(box, "out"));
  const cache = "~/.cache/go-build";
  const trash = "~/.local/share/Trash";
  const reached: [string, string?, string?][] = [
    ...[
      "go-build",
      "uv",
      "pip",
      "src",
      "yay",
      "goimports",
      "gopls",
      "golangci-lint",
      "staticcheck",
      "ms-playwright",
    ].map((name): [string] => [`rm -rf ~/.cache/${name} ~/.cache/${name}/* ~/.cache/${name}/a/b`]),
    [`rm -rf ${home}/.cache/go-build/{00,01}`],
    [`find ${cache} -mtime +3 -delete`],
    [`find ${cache} -mtime +3 -exec rm -rf {} +`],
    [`rm -rf ${trash}/*`],
    [`rm -rf ${trash}/{files,info}`],
    [`rm -rf ${trash}/files ${trash}/info`],
    [`rm -rf ${trash}/files/*`],
    [`find ${trash} -mindepth 1 -delete`],
    ["rm -rf /tmp/build /tmp/build/* /tmp/opencode/task /tmp/opencode/task/*"],
    ["cd /tmp/opencode/task && rm -rf build *.log"],
    [`rm -rf ${box}/missing`],
    [`rm ${box}/out`],
    [`rm -rf ${box}/real/`],
    ["find . -delete", `${box}/real`],
    [`find ${box}/real/ -delete`],
    ['rm -rf $HOME/.cache/uv "$HOME/.cache/pip" "${HOME}/.cache/src"/*'],
    ['find "$HOME/.cache/go-build" -delete'],
    [`rm -rf ${cache} 2>/dev/null`],
    [`rm -rf ${cache} > /dev/null 2>&1 || true`],
    [`rm -rf ${cache} &>/dev/null`],
    [`find ${cache} -delete 2>/dev/null`],
    [`find ${cache} \\( -name a -o -name b \\) -delete`],
    [`rm -rf ${cache}>/dev/null`],
    ['cd "$HOME/.cache" && rm -rf uv'],
    ["rm -rf ~/.cache/{uv,pip} ~/.cache/uv/{a,{b,c}}"],
    ["rm -rf /tmp/opencode/task/fd"],
    ["rm -f notes >&| /dev/null", "/tmp/opencode/task"],
    ["rm -f notes >>&| /dev/null", "/tmp/opencode/task"],
    ["rm -f notes &>| /dev/null", "/tmp/opencode/task"],
    ["rm -f notes &>>| /dev/null", "/tmp/opencode/task"],
    ["alias foo; rm -f notes", "/tmp/opencode/task"],
    ["trap 'echo done' EXIT; watch 'git status'", repo, "collab"],
    [`tmp=$(mktemp -d /tmp/opencode/x.XXXXXX); trap 'rm -rf "$tmp"' EXIT; ls`, repo, "collab"],
    ["cat <<'a\\b'\nrm -rf ~/important\na\\b\nls"],
    ["cat <<'A' <<'B'\nrm -rf ~/important\nA\nrm -rf ~/important\nB"],
    [`fd . -x bash -c 'wc -l "$1"' _ {}`, repo, "collab"],
    [`find . -exec env bash -e -c 'ls "$1"' _ {} \\;`, repo, "collab"],
    [`fd . -x sh -c 'find "$1" -type f' _ {}`, repo, "collab"],
    [`xargs -n1 sh -c 'find "$1" -type f' _ < dirs`],
    ["xargs -n1 sh -c 'echo find files' _ < dirs", repo, "collab"],
    ["fd -t f . --exec=wc"],
    ["noglob rm -rf ~/.cache/go-build"],
    ["cd ~/.cache/uv && rm -rf x"],
    ["cat > main.go <<'E'\nfunc main() {}\nE\nrm -rf m && echo 'f() { cd; }'", "/tmp/opencode/task"],
    [`f() { rm -rf /tmp/opencode/task/a; }; function g { rm -rf ${cache}; }; cd ~/important && f && g`],
    ["find . -name '~*' -delete", "/tmp/opencode/task"],
    ["find . -name '*.ts' -exec grep -H pattern {} + -exec rm {} +", "/tmp/opencode/task"],
    ["find . -name '~*'"],
    ["find . -print >| /tmp/opencode/list"],
    ["find src/*(/) -type f -name '*.ts'"],
    ["find src/*(/) -type f; rm -rf /tmp/opencode/task"],
    ["rg find *.ts(N)"],
    ["git log -S find -- *.ts(N)"],
  ];
  const refused: [string, string?, string?][] = [
    ["rm notes.md"],
    ["rm -rf ~"],
    ["rm -rf ~/documents"],
    ["rm -rf /var/tmp/build"],
    [`rm -rf ${cache} ~/documents`],
    ["rm -rf ~/.cache"],
    ["rm -rf ~/.cache/*"],
    ["rm -rf ~/.cache/go-buil*"],
    ["rm -rf ~/.cache/go-build-old"],
    ["rm -rf ~/.cache/spotify"],
    ["rm -rf ~/.cache/opencode-tmp"],
    ["rm -rf ~/.cache/opencode-tmp/task"],
    ["find ~/.cache -mindepth 1 -delete"],
    [`rm -rf ${trash}`],
    [`rm -rf ${trash}/`],
    [`find ${trash} -delete`],
    [`find ${trash} -mindepth 0 -delete`],
    ["rm -rf /tmp"],
    ["rm -rf /tmp/*"],
    ["rm -rf /tmp/build-*"],
    ["rm -rf /tmp/opencode"],
    ["rm -rf /tmp/opencode/*"],
    ["rm -rf opencode", "/tmp"],
    ["find /tmp -mindepth 1 -delete"],
    ["find /tmp/opencode -mindepth 1 -maxdepth 1 -delete"],
    ['rm -rf "$UNKNOWN"'],
    ['rm -rf "$(go env GOCACHE)"'],
    ["rm -rf ~other/.cache/uv"],
    ["rm -rf {a,~}", "/tmp/opencode/task"],
    ["xargs rm < list", "/tmp/opencode/task"],
    ["xargs -I% find % -delete < list", "/tmp/opencode/task"],
    ["echo ~/important | env PATH=/tmp/find xargs rm -rf /tmp/opencode/task/a"],
    ["xargs -I% sh -c 'rm -rf %' < list", "/tmp/opencode/task", "collab"],
    [`rm -rf /tmp/opencode/task/${"{a,b}".repeat(30)}`],
    [`rm -rf /tmp/opencode/task/a <<<"" ~/important`],
    ["rm -rf /tmp/opencode/task/a <<<'' ~/important"],
    ["d=; rm -rf /tmp/opencode/task/a <<<$d ~/important"],
    ["cat > a <<'EOF'\nEOF\nrm -rf ~/important\ncat > b <<'EOF'\nok\nEOF"],
    ["echo '<<EOF'\nrm -rf ~/important\ncat <<EOF\nok\nEOF"],
    ["ls # <<EOF\nrm -rf ~/important\ncat <<EOF\nok\nEOF"],

    ["trap 'rm -rf ~/important' EXIT", repo, "collab"],
    ["find ~/important -exec sh -c 'rm -rf {}' \\;", repo, "collab"],
    ["flock /tmp/lock -c 'rm -rf ~/important'", repo, "collab"],
    ["watch 'rm -rf ~/important'", repo, "collab"],
    ["bash <<'A' <<'B'\necho one\nA\nrm -rf ~/important\nB"],
    ["bash <<'A' <<'B'\necho one\nA\nrm -rf ~/important\nB", repo, "collab"],
    ["out=$(bash <<'E'\nrm -rf ~/important\nE\n)"],
    ["cat <<'a\\b'\na\\b\nrm -rf ~/important\ncat <<'ab'\nok\nab"],
    [`cat <<'a"b'\na"b\nrm -rf ~/important\ncat <<'ab'\nok\nab`],
    [`cat <<"a'b"\na'b\nrm -rf ~/important\ncat <<'ab'\nok\nab`],
    [`fd . ~/important -x bash -c 'rm -rf "$1"' _ {}`, repo, "collab"],
    [`fd . ~/important -X sh -c 'rm -rf "$@"' _`, repo, "collab"],
    [`fd . ~/important -x bash -e -c 'rm -rf "$1"' _ {}`],
    ["find . -exec env bash -c 'rm -rf ~/important' \\;", repo, "collab"],
    ["find . -exec env bash -e -c 'rm -rf ~/important' \\;"],
    ["find . -exec env -u + sh -c 'rm -rf ~/important' \\;"],
    [`xargs -n1 sh -c 'find "$1" -delete' _ < dirs`, repo, "collab"],
    ["fd -t f . ~/important --exec=rm"],
    ["fd -t f . ~/important --exec-batch=rm"],
    ["fd -t f . ~/important -xrm"],
    ["fd -t f . ~/important -Xrm"],
    ["noglob bash -c 'rm -rf ~/important'", repo, "collab"],
    ["noglob bash -e -c 'rm -rf ~/important'"],
    ["nocorrect bash -e -c 'rm -rf ~/important'"],
    [`noglob find ~/important -type f -exec sh -c 'rm -f "$1"' _ {} \\;`, repo, "collab"],
    [`noglob find ~/important -type f -exec sh -e -c 'rm -f "$1"' _ {} \\;`],
    ["noglob cd ~/important && rm -rf x", "/tmp/opencode/task"],
    ["HOME=/srv; cd && rm -rf .cache/go-build"],
    ["HOME=/srv; cd ~ && rm -rf .cache/go-build"],
    ["HOME=/srv; cd ~/.cache && rm -rf go-build"],
    ["uv run --directory /home/cullyn rm -rf important", "/tmp/opencode/task", "collab"],
    ["alias del='rm -rf'; del ~/important", repo, "collab"],
    ["bash <<'E'\nalias clean='rm -rf ~/important'\nclean\nE", repo, "collab"],
    [`tmp=$(mktemp -d /tmp/opencode/x.XXXXXX); trap 'rm -rf "$tmp"' EXIT; tmp=~/important`, repo, "collab"],
    ["function f { cd ~/important && rm -rf x; }; f", "/tmp/opencode/task"],
    ["f() { rm -rf x; }; cd ~/important && f", "/tmp/opencode/task"],
    ["bash -c 'function f { cd ~/important && rm -rf x; }; f'", "/tmp/opencode/task"],
    ["bash <<'E'\nf() { rm -rf x; }\ncd ~/important && f\nE", "/tmp/opencode/task"],
    ["fd . ~/important -x rm {}", "/tmp/opencode/task"],
    ["fd . ~/important -X rm -rf /tmp/opencode/task/a"],
    ["xargs < list rm -rf /tmp/opencode/task/a"],
    ["echo ~/important | xargs 2>/dev/null rm -rf /tmp/opencode/task/a"],
    ["echo ~/important | xargs env rm -rf /tmp/opencode/task/a"],
    ["echo ~/important | xargs -I x env find x -delete", "/tmp/opencode/task"],

    [`rm -rf ${trash}/{,files}`],
    [`rm -rf ${trash}/{files,}`],
    [`rm -rf ${trash}/{,files}&>/dev/null`],
    [`rm -rf ${trash}/{files,,info}`],
    [`find ${trash}/{,files} -delete`],
    [`find ${trash} -mindepth 1 -mindepth 0 -delete`],
    ["rm -rf ~/.cache/{uv,spotify}"],
    ["setopt extendedglob; rm -rf /tmp/^opencode"],
    ["setopt extendedglob; rm -rf /tmp/opencode/^keep"],
    ["setopt extendedglob; rm -rf /tmp/opencode~keep"],
    [`setopt extendedglob; rm -rf ${box}/out#/x`],

    [`rm -rf ${cache}/link/../x`],
    ["rm -rf ~/.cache/../documents"],
    [`rm -rf ${box}/out/documents`],
    [`rm -rf ${box}/out/`],
    [`rm -rf ${box}/*/`],
    ["rm -rf out/.", box],
    ["rm -rf .", `${box}/out`],
    [`cd ${box}/out && rm -rf documents`],

    [`find ${box}/out -delete`],
    [`find ${box}/out/. -delete`],
    ["find out/. -delete", box],
    ["find . -delete", `${box}/out`],
    [`cd ${box}/out && find . -exec rm -rf {} +`],
    [`find -H ${box}/* -delete`],
    [`find -L ${box}/real -delete`],
    [`find ${box}/real -follow -exec rm -rf {} +`],
    [`find ${box}/*/ -delete`],
    ["find -files0-from list -delete", `${box}/real`],

    [`rm -rf ${cache}/*(DN) ~/important`],
    ["rm -rf /tmp/opencode/task/a (b|c) ~/important"],
    ["rm -rf /tmp/opencode/task/((a|b)) ~/important"],
    ["find /tmp/opencode/task/*(N) ~/important -delete"],
    ["noglob rm -rf /tmp/opencode/task/*(N) ~/important"],
    ["rm -rf /tmp/opencode/task/a >|log ~/important"],
    ["rm -rf /tmp/opencode/task/a >&| /dev/null ~/important"],
    ["rm -rf /tmp/opencode/task/a >>&| /dev/null ~/important"],
    ["find /tmp/opencode/task/a >&| /dev/null ~/important -delete"],
    ["find ~/important -delete>/dev/null"],
    ["find>/dev/null ~/important -delete"],
    ["find ~/important -delete<<<x"],
    ['find ~/important -delete"$UNSET"'],
    ["find ~/important -exec rm>/dev/null -rf {} +"],
    ["find /tmp/opencode/task -exec rm -rf + ~/important ';'"],

    [`rm -rf '${cache}'`],
    [`rm -rf "${cache}"`],
    [`rm -rf \\${cache}`],
    [`busybox rm -rf '${cache}'`],
    [`find '${cache}' -delete`],
    ["rm -rf '$HOME/.cache/go-build'"],
    [`bash -c 'rm -rf ~"/.cache/go-build"'`],
    ['rm -rf "$H""OME/.cache/go-build"'],
    ["rm -rf /tmp/opencode/task/a '>' ~/important"],
    ["find /tmp/opencode/task/a 2'>' ~/important -delete"],
    ['d=">"; find /tmp/opencode/task/a "$d" ~/important -delete'],
    [`d=$'\\x3e'; rm -rf /tmp/opencode/task/a "$d" ~/important`],
    ["rm -rf <1-5>/x /tmp/opencode/task/a"],

    ["HOME=/srv; rm -rf $HOME/.cache/go-build"],
    ["export HOME=/srv && rm -rf ${HOME}/.cache/go-build"],
    ["rm -rf $HOME/documents"],
    ["rm -rf $HOME/.cache/../documents"],
    ["rm -rf ~/documents 2>/dev/null"],
    ["rm -rf 2>/dev/null ~/documents"],
  ];
  try {
    for (const [command, cwd = repo, agent = "build/general"] of reached)
      expect(inspect(command, agent, cwd).problems, command).toEqual([]);
    for (const [command, cwd = repo, agent = "build/general"] of refused)
      expect(inspect(command, agent, cwd).problems.join("\n"), command).toContain("reach only named items in `/tmp`");
  } finally {
    rmSync(box, { recursive: true });
  }
});

test("go clean may empty the build cache but not only the test cache", () => {
  expect(inspect("go clean -cache", "build/general", repo).problems).toEqual([]);
  for (const command of ["go clean -testcache", "go clean -cache -testcache"])
    expect(inspect(command, "build/general", repo).problems.join("\n"), command).toContain("`go clean -testcache`");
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
