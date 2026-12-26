import { Effect } from "effect";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { home } from "../guard/paths.ts";
import { aim, type Due, type Prepared, type Result, send, tip } from "../guard/push.ts";
import { contains, type Range, uneven } from "../guard/release.ts";
import { type Attempt, attempt, files, git, reason, replay, restarts, short, turn } from "./replay.ts";

const common = path.join(home, "cogikyo/.git");
export const cogikyo = aim(common, "origin", "master");
const paths = ["--no-renames", "--no-ext-diff", "--no-textconv", "--ignore-submodules=none"];
const modes = new Set(["000000", "100644", "100755"]);
const lock = "vagarios/flake.lock";
const hashes = "vagarios/vendor-hashes.json";
const kiln = "kiln <kiln@costello>";
const subject = /^adjust\(vagarios(?:\/[\w-]+)?\): pin \S+ to [a-f0-9]{7}(?:, pin \S+ to [a-f0-9]{7})*$/u;
const lockKeys = new Set(["rev", "lastModified", "narHash", "revCount", "ref"]);

const text = async (signal: AbortSignal, push: Prepared, ...args: string[]) =>
  (await git(signal, push, args)).toString().replace(/\n$/u, "");

async function changes(signal: AbortSignal, push: Prepared, base: string) {
  const flags = ["--format=", "--no-notes", "--no-show-signature", "--diff-merges=separate", ...paths];
  const touched = await files(signal, push, "log", ...flags, `${base}..${push.commit}`);
  const pins = !touched.some((file) => /^(?:vagarios|cmds\/internal\/kiln)\//u.test(file));
  return { base, pins, touched: new Set(touched) };
}

async function mergeBase(signal: AbortSignal, push: Prepared) {
  try {
    const master = await text(signal, push, "rev-parse", "--verify", "--quiet", "refs/remotes/origin/master");
    return await text(signal, push, "merge-base", "--all", push.commit, master);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === 1) return;
    throw error;
  }
}

export async function scope(signal: AbortSignal, push: Prepared, saved?: string) {
  const base = saved ?? (await mergeBase(signal, push));
  if (!base || base === push.commit || !/^[a-f0-9]{40}$/u.test(base)) return;
  if (await uneven(signal, { base, tip: push.commit }, push.dir)) return;
  return changes(signal, push, base);
}

const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

function at(value: unknown, ...keys: string[]) {
  for (const key of keys) {
    if (!object(value) || !Object.hasOwn(value, key)) return;
    value = value[key];
  }
  return value;
}

function changed(was: unknown, now: unknown): string[][] | undefined {
  if (isDeepStrictEqual(was, now)) return [];
  if (typeof was === typeof now && (typeof now === "string" || typeof now === "number")) return [[]];
  if (!object(was) || !object(now) || !isDeepStrictEqual(Object.keys(was), Object.keys(now))) return;
  const found: string[][] = [];
  for (const key of Object.keys(was)) {
    const edits = changed(was[key], now[key]);
    if (!edits) return;
    for (const edit of edits) found.push([key, ...edit]);
  }
  return found;
}

function moved(was: unknown, now: unknown) {
  const edits = changed(was, now);
  if (!edits?.length) return;
  const inputs = new Map<string, string>();
  for (const [nodes, input, locked, key, ...rest] of edits) {
    if (nodes !== "nodes" || locked !== "locked" || rest.length || !lockKeys.has(key)) return;
    if (at(was, nodes, input, "flake") !== false || at(now, nodes, input, "flake") !== false) return;
    const rev = at(now, nodes, input, locked, "rev");
    if (typeof rev !== "string") return;
    inputs.set(input, rev);
  }
  return inputs;
}

async function pin(signal: AbortSignal, push: Prepared, id: string, touched: string[]) {
  if (!touched.includes(lock) || touched.some((file) => file !== lock && file !== hashes)) return false;
  const format = "--format=%an <%ae>|%cn <%ce>%x00%s";
  const info = await text(signal, push, "show", "-s", "--no-notes", "--no-show-signature", format, id);
  const [by, title] = info.split("\0");
  if (by !== `${kiln}|${kiln}` || !subject.test(title)) return false;
  const pair = (file: string): Promise<unknown[]> =>
    Promise.all(
      [`${id}^`, id].map(async (rev) => {
        const raw = await git(signal, push, ["cat-file", "blob", `${rev}:${file}`]);
        const value: unknown = JSON.parse(raw.toString());
        if (!raw.equals(Buffer.from(JSON.stringify(value, null, 2) + "\n")))
          throw new Error(`${short(id)} isn't a clean site pin. ${file} doesn't match Kiln's JSON format.`);
        return value;
      }),
    );
  const [was, now] = await pair(lock);
  const inputs = moved(was, now);
  if (!inputs) return false;
  if (!touched.includes(hashes)) return true;
  const [old, next] = await pair(hashes);
  const vendors = changed(old, next);
  return (
    !!vendors?.length &&
    vendors.every(
      ([input, key, ...rest]) =>
        !rest.length &&
        (key === "rev" || key === "hash") &&
        inputs.has(input) &&
        at(next, input, "rev") === inputs.get(input),
    )
  );
}

async function entries(signal: AbortSignal, push: Prepared, id: string) {
  const raw = await git(signal, push, ["diff-tree", "-r", "--no-commit-id", "--raw", "-z", ...paths, id]);
  const fields = raw.toString().split("\0");
  if (fields.pop() !== "" || fields.length % 2) throw new Error(`Cannot read the changes in ${short(id)}.`);
  const names: string[] = [];
  for (let i = 0; i < fields.length; i += 2) {
    const file = fields[i + 1];
    const [before, after] = fields[i].slice(1).split(" ", 2);
    const allowed =
      file === lock || file === hashes
        ? before === "100644" && after === "100644"
        : modes.has(before) && modes.has(after);
    if (!allowed) throw new Error(`${short(id)} on master has an unexpected file mode for ${file}.`);
    names.push(file);
  }
  return names;
}

async function between(signal: AbortSignal, push: Prepared, onto: string, approved: Range) {
  const odd = await uneven(signal, approved, push.dir);
  if (odd) throw new Error(odd);
  const ours = await changes(signal, push, approved.base);
  const rows = await text(signal, push, "rev-list", "--reverse", "--parents", `${approved.base}..${onto}`);
  for (const row of rows.split("\n")) {
    const [id, parent, other] = row.split(" ");
    if (!parent || other) throw new Error(`${short(id)} on master doesn't have exactly one parent.`);
    const touched = await entries(signal, push, id);
    const shared = touched.find((file) => ours.touched.has(file));
    if (shared) throw new Error(`${short(id)} on master also changes ${shared}.`);
    if (touched.length && touched.every((file) => /^(?:docs|skills)\//u.test(file))) continue;
    if (ours.pins && (await pin(signal, push, id, touched))) continue;
    const allowed = ours.pins ? "docs, skills or a site pin" : "docs or skills";
    throw new Error(`${short(id)} on master isn't limited to ${allowed}.`);
  }
}

async function read(signal: AbortSignal, push: Prepared, approved: Range) {
  const onto = await tip(push);
  if (!onto) throw new Error(`${push.endpoint} has no ${push.ref}.`);
  if (onto === approved.base) return { onto, exact: true };
  const flags = [
    "--no-write-fetch-head",
    "--no-tags",
    "--no-prune",
    "--no-recurse-submodules",
    "--no-auto-maintenance",
    "--refmap=",
  ];
  await git(signal, push, ["fetch", ...flags, "--", push.endpoint, onto]);
  if (!(await contains(signal, onto, approved.base, push.dir)))
    throw new Error(`master was rewritten and no longer has ${short(approved.base)}.`);
  const base = await text(signal, push, "merge-base", "--all", approved.tip, onto);
  if (base === onto) return { onto, exact: true };
  if (base !== approved.base) throw new Error(`master no longer shares the approved base ${short(approved.base)}.`);
  await between(signal, push, onto, approved);
  return { onto, exact: false };
}

export const due = (push: Prepared, commit: string): Due =>
  !push.base || commit === push.commit ? push : { ...push, commit, replays: { base: push.base, tip: push.commit } };

const failed = (why: string): Result => ({ state: "failed", note: `Not pushed. ${why}` });

export const follow = Effect.fn("publish.follow")(
  function* (push: Prepared & { base: string }, save: (attempt: Attempt) => Effect.Effect<void, unknown>) {
    const approved = { base: push.base, tip: push.commit };
    for (let tries = 0; tries <= restarts; tries++) {
      const { onto, exact } = yield* attempt((signal) => read(signal, push, approved));
      let next = approved.tip;
      if (!exact) {
        const result = yield* turn(replay(approved, onto, path.join(common, "objects")));
        if (result.remark) return failed(result.remark);
        next = result.next;
      }
      yield* save({ tip: next });
      const result = yield* attempt(() => send(due(push, next), onto));
      if (result) return result;
    }
    return failed(`master moved again each time, ${restarts + 1} tries in a row.`);
  },
  Effect.catch((error) => Effect.succeed(failed(error instanceof Error ? reason(error) : String(error)))),
);
