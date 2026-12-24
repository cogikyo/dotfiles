import { execFile, type ExecFileException } from "node:child_process";
import { realpath } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type { Push } from "../publish/offer.ts";
import { expand } from "./paths.ts";
import { plain } from "./policy.ts";
import { env, exec } from "./release.ts";

export type Prepared = {
  readonly target: string;
  readonly dir: string;
  readonly remote: string;
  readonly endpoint: string;
  readonly ref: string;
  readonly commit: string;
  readonly old?: string;
};
export type Result = { readonly state: "done" | "failed" | "unknown"; readonly note: string };

const run = promisify(execFile);
const patience = 30 * 60 * 1000;

async function read(signal: AbortSignal, dir: string, ...args: string[]) {
  try {
    return (await exec(signal, "-C", dir, ...args)).stdout.trimEnd();
  } catch (error) {
    const { code, killed, message, stderr } = error as ExecFileException & { stderr?: string };
    if (code === 1) return "";
    const reason = killed ? "it took over 3 seconds" : stderr?.trim() || message;
    throw new Error(`\`git ${args.join(" ")}\` failed in ${dir}: ${reason}`, { cause: error });
  }
}

export async function locate({ repo, remote, branch }: Pick<Push, "repo" | "remote" | "branch">, signal: AbortSignal) {
  const from = await realpath(expand(repo));
  const place = await read(signal, from, "rev-parse", "--is-inside-work-tree", "--absolute-git-dir");
  const [inside, gitdir] = place.split("\n");
  const dir = await realpath(inside === "true" ? await read(signal, from, "rev-parse", "--show-toplevel") : gitdir);
  const common = await realpath(path.resolve(dir, await read(signal, dir, "rev-parse", "--git-common-dir")));
  for (const [label, value, safe] of [
    ["repo path", dir, plain.path],
    ["remote", remote, plain.name],
    ["branch", branch, plain.name],
  ] as const)
    if (!safe.test(value))
      throw new Error(
        `The ${label} ${JSON.stringify(value)} cannot go into a shell command. Use only letters, digits and _ . / @ + -${label === "repo path" ? "" : ", starting with a letter, digit or _"}.`,
      );
  if (!(await read(signal, dir, "remote")).split("\n").includes(remote))
    throw new Error(`${dir} has no remote named ${remote}. Name one that \`git remote\` lists.`);
  if (branch.startsWith("refs/")) throw new Error(`Give the branch ${branch} without refs/heads/.`);
  if (!(await read(signal, dir, "check-ref-format", "--branch", branch)))
    throw new Error(`${branch} is not a valid branch name.`);
  const ref = `refs/heads/${branch}`;
  const urls = (await read(signal, dir, "remote", "get-url", "--push", "--all", remote)).split("\n");
  if (urls.length !== 1) throw new Error(`${remote} pushes to ${urls.length} places. Name a remote with one push URL.`);
  if (urls[0].startsWith("-")) throw new Error(`${remote} pushes to ${urls[0]}, which Git would read as an option.`);
  return { target: `${common} ${remote} ${branch}`, dir, remote, endpoint: urls[0], ref };
}

export async function prepare({ commit, force, ...named }: Push, signal: AbortSignal): Promise<Prepared> {
  const place = await locate(named, signal);
  const { dir, remote, ref } = place;
  const { branch } = named;
  if (!(await read(signal, dir, "rev-parse", "--verify", "--quiet", `${commit}^{commit}`)))
    throw new Error(`${dir} has no commit ${commit}.`);
  const prepared = { ...place, commit };
  if (!force) return prepared;
  const tracking = `refs/remotes/${remote}/${branch}`;
  const old = await read(signal, dir, "rev-parse", "--verify", "--quiet", tracking);
  if (!old)
    throw new Error(
      `${dir} has no ${tracking}, so this force push cannot name the commit it replaces. Run \`git -C ${dir} fetch ${remote} +${ref}:${tracking}\`, then offer it again.`,
    );
  return { ...prepared, old };
}

async function tip({ dir, endpoint, ref }: Prepared) {
  const { stdout } = await run("git", ["-C", dir, "ls-remote", "--", endpoint, ref], { env, timeout: 60_000 });
  return stdout.split("\t")[0].trim();
}

export async function landed(push: Prepared): Promise<Result | undefined> {
  const now = await tip(push).catch(() => undefined);
  if (now === undefined)
    return { state: "unknown", note: `Could not read ${push.ref} on ${push.endpoint}. Check it before another push.` };
  if (now === push.commit) return { state: "done", note: `${push.ref} is at ${push.commit}` };
}

const aimed = ({ remote, endpoint }: Prepared) => [
  "-c",
  `remote.${remote}.pushurl=`,
  "-c",
  `remote.${remote}.pushurl=${endpoint}`,
];

async function moved(push: Prepared) {
  const { dir, remote, endpoint } = push;
  const find = ["remote", "get-url", "--push", "--all", remote];
  const signal = AbortSignal.timeout(9000);
  const found = await Promise.all([read(signal, dir, ...find), read(signal, dir, ...aimed(push), ...find)]);
  return found.some((address) => address !== endpoint);
}

export async function send(push: Prepared): Promise<Result> {
  const { dir, remote, endpoint, ref, commit, old } = push;
  if (await moved(push).catch(() => true))
    return { state: "failed", note: `Not pushed. ${remote} no longer pushes to ${endpoint}.` };
  const force = old ? [`--force-with-lease=${ref}:${old}`] : [];
  const flags = ["--no-follow-tags", "--recurse-submodules=no", ...force];
  const args = ["-C", dir, ...aimed(push), "push", ...flags, "--", remote, `${commit}:${ref}`];
  const reason = await run("git", args, { env, timeout: patience, maxBuffer: 16 * 1024 * 1024 }).then(
    () => undefined,
    ({ killed, stderr, message }: ExecFileException & { stderr?: string }) =>
      killed ? "it took over 30 minutes" : (stderr?.trim() || message).slice(-600),
  );
  const seen = await landed(push);
  if (seen) return seen;
  return reason
    ? { state: "failed", note: reason }
    : { state: "unknown", note: `Git reported success, but ${ref} on ${endpoint} is not at ${commit}.` };
}
