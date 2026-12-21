import type { Plugin } from "@opencode/plugin/effect";
import type { Session } from "@opencode/schema/session";
import { Tool } from "@opencode/schema/tool";
import { DateTime, Effect } from "effect";
import { existsSync, lstatSync } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { expand, located, temp, within } from "../guard/paths.ts";
import { argv, enter, type Launch, launches, literalPath } from "../guard/shell.ts";
import { opened } from "../mail/store.ts";
import { frozen } from "../sessions/hold.ts";
import { api as workflow } from "../workflow/rpc.ts";
import { approved } from "./discard.ts";
import { dotfiles, lab, proofFile, type Rebase, Replays } from "./replay.ts";
import { forget, prepare, resources } from "./resources.ts";
import { members } from "./state.ts";
import {
  type Checkout,
  checkoutFiles,
  committed,
  destination,
  type Git,
  inspect,
  readCommits,
  revision,
  verifyFiles,
  verifyLanding,
} from "./worktree.ts";

const calls = `
  WITH parts(session, seq, ordinal, provider, item) AS (
    SELECT m.session_id, m.seq, p.ordinal, m.data ->> '$.model.providerID', p.data
    FROM session_part p JOIN session_message m ON m.id = p.message_id AND m.session_id = p.session_id
    WHERE p.session_id IN (SELECT value FROM json_each(?1)) AND p.type = 'tool' AND m.type = 'assistant'
    UNION ALL
    SELECT m.session_id, m.seq, p.key, m.data ->> '$.model.providerID', p.value FROM session_message m, json_each(m.data, '$.content') p
    WHERE m.session_id IN (SELECT value FROM json_each(?1)) AND m.type = 'assistant'
      AND json_extract(p.value, '$.type') = 'tool'
  )`;

const history = `${calls}
  SELECT session, seq, ordinal, item ->> '$.id' AS call, item ->> '$.name' AS tool,
    coalesce(item ->> '$.time.ran', item ->> '$.time.created') AS started,
    coalesce(item ->> '$.time.completed', item ->> '$.time.created') AS finished,
    (SELECT data ->> '$.previous.location.directory' FROM session_message
      WHERE session_id = session AND type = 'location-switched' AND seq > parts.seq ORDER BY seq LIMIT 1) AS previous,
    coalesce(f.value ->> '$.file', item ->> '$.state.input.path', item ->> '$.state.input.Path') AS file,
    item ->> '$.state.input.workdir' AS workdir,
    coalesce(item ->> '$.state.input.command', item ->> '$.state.input.CommandLine') AS command,
    item ->> '$.state.metadata.exit' AS exit,
    CASE WHEN item ->> '$.name' IN ('shell', 'run_command', 'cd') THEN item ->> '$.state.content[0].text' END AS output
  FROM parts LEFT JOIN json_each(item, '$.state.metadata.files') f
  WHERE item ->> '$.state.status' = 'completed'
    AND (session <> ?2 OR ?3 IS NULL OR item ->> '$.time.created' >= ?3)
    AND ((provider = 'agy' AND item ->> '$.executed' = 1 AND (item ->> '$.name' IN ('edit_file', 'write_file')
          OR (item ->> '$.name' = 'run_command' AND instr(item ->> '$.state.input.CommandLine', 'commit') > 0)))
      OR (coalesce(item ->> '$.executed', 0) = 0 AND (
        item ->> '$.name' IN ('edit', 'patch', 'write', 'cd')
        OR (item ->> '$.name' = 'execute' AND f.key IS NOT NULL)
        OR (item ->> '$.name' = 'shell' AND item ->> '$.state.metadata.status' = 'completed'
          AND ((item ->> '$.state.metadata.exit' = 0 AND instr(item ->> '$.state.input.command', 'commit') > 0)
            OR instr(item ->> '$.state.input.command', 'rebase') > 0)
          AND (instr(item ->> '$.state.content[0].text', '] ') > 0
            OR instr(item ->> '$.state.content[0].text', 'could not apply ') > 0)))))
  ORDER BY session, seq, tool = 'cd', ordinal, f.key`;

const held = `${calls}, decisions AS (
    SELECT m.seq, m.data ->> '$.metadata.callID' AS call, d.key AS step, d.value AS decision
    FROM session_message m, json_each(m.data, '$.metadata.decisions') d
    WHERE m.session_id = ?2 AND m.type = 'synthetic' AND m.data ->> '$.metadata.source' = 'publish'
      AND m.data ->> '$.metadata.state' = 'answered' AND (?3 IS NULL OR m.data ->> '$.time.created' >= ?3)
  ), effects AS (
    SELECT d.seq, d.call, d.decision, e.value ->> '$.type' AS kind, e.value ->> '$.target' AS target
    FROM decisions d JOIN parts p ON p.session = ?2 AND p.seq < d.seq AND p.item ->> '$.id' = d.call,
      json_each(p.item, '$.state.input.effects') e
    WHERE p.item ->> '$.name' = 'publish'
      AND p.item ->> '$.state.status' = 'completed' AND p.item ->> '$.state.metadata.handoff' = 'publish'
      AND e.key = d.step AND e.value ->> '$.type' IN ('push', 'deploy')
  )
  SELECT kind, call FROM effects e WHERE decision IN ('hold', 'changes')
    AND NOT EXISTS (SELECT 1 FROM effects later WHERE later.seq > e.seq AND later.decision = 'approved'
      AND later.kind = e.kind AND later.target = e.target)
  ORDER BY seq DESC LIMIT 1`;

type Observation = {
  session: string;
  seq: number;
  ordinal: number;
  call: string;
  tool: string;
  started: number;
  finished: number;
  previous: string | null;
  file: string | null;
  workdir: string | null;
  command: string | null;
  exit: number | null;
  output: string | null;
};
type Commit = { row: Observation } & NonNullable<ReturnType<typeof revision>>;
type Work = {
  dir: string;
  source: string;
  files: Map<string, Observation[]>;
  commits: Commit[];
  additional?: Commit[];
  receipt?: Checkout;
};
type Scope = {
  ctx: Plugin.Context;
  file: string;
  session: Session.Info;
  busy?: number;
  requestCleanup?: boolean;
  confirmed?: boolean;
};
export type Plan = {
  candidates: Checkout[];
  receipts: Checkout[];
  records: Observation[];
  retained: Checkout[];
  discards: NonNullable<Awaited<ReturnType<typeof approved>>>[];
  generated: Set<string>;
};

function invocation({ command: [bin, ...words], dir }: Launch) {
  if (path.basename(bin) !== "git") return;
  const args = argv(words);
  while (args[0]?.startsWith("-")) {
    const flag = args.shift()!;
    if (flag.startsWith("-C")) dir = literalPath(flag.slice(2) || args.shift() || "", dir);
    else if (flag === "-c" || flag === "--config-env") args.shift();
    else if (/^--(?:git-dir|work-tree|namespace)(?:=|$)/u.test(flag)) return;
  }
  if (dir && (args[0] === "commit" || args[0] === "rebase")) return { root: dir, args };
}

function commandOutput(row: Observation) {
  if (row.tool !== "run_command" || !row.output) return row.output;
  const text: unknown = row.output.startsWith('"') ? JSON.parse(row.output) : row.output;
  if (typeof text === "string" && text.startsWith("Command exited with code 0.")) return text;
}

function commit(row: Observation, cwd: string): (Commit & { root: string }) | undefined {
  const output = commandOutput(row);
  if (!row.command || !output) return;
  const call = launches(row.command, path.resolve(cwd, expand(row.workdir ?? ".")))
    .map(invocation)
    .find(Boolean);
  if (!call) return;
  const event = revision(call.args, output, row.exit);
  return event && { root: call.root, row, ...event };
}

function checkout(value: string) {
  let dir = value;
  while (dir !== path.dirname(dir)) {
    if (existsSync(path.join(dir, ".git"))) {
      const name = /^\.worktrees\/[^/]+/u.exec(path.relative(dir, value))?.[0];
      const source = name && path.join(dir, name);
      return { dir, source: source || dir };
    }
    dir = path.dirname(dir);
  }
}

function observation(row: Observation, cwd: string) {
  const wrote = row.file && located(path.resolve(cwd, expand(row.file)));
  const saved = commit(row, cwd);
  const place = saved ? located(saved.root) : wrote && path.dirname(wrote);
  if (!place || (within(place, temp) && !within(place, located(cwd)))) return;
  const repo = checkout(place);
  if (repo) return { repo, wrote, saved };
  if (saved) throw new Error(`Locate the repository for commit ${saved.prefix} in ${place}.`);
}

function additional(row: Observation, cwd: string, work: Map<string, Work>) {
  if (row.tool !== "shell" || !row.command || row.exit !== 0) return;
  const { source, dir } = enter(row.command, path.resolve(cwd, expand(row.workdir ?? ".")));
  if (source === row.command || path.dirname(dir) !== `${lab}/.worktrees`) return;
  const event = commit({ ...row, command: source, workdir: null }, dir);
  if (event?.root !== dir || event.kind !== "commit" || event.branch !== path.basename(dir)) return;
  const item: Work = work.get(dir) ?? { dir: lab, source: dir, files: new Map(), commits: [] };
  (item.additional ??= []).push({ ...event, row });
  work.set(dir, item);
}

function changes({ records, receipts }: Pick<Plan, "records" | "receipts">, tree: ReturnType<typeof members>) {
  const result = new Map<string, Work>();
  const roots = new Map(tree.map(({ id, directory }) => [id, directory]));
  for (const receipt of receipts) {
    const source = receipt.dir;
    const dir = existsSync(path.join(source, ".git")) ? source : receipt.main;
    result.set(source, { dir, source, receipt, files: new Map(), commits: [] });
  }
  let cd: Observation | undefined;
  for (const row of records) {
    if (row.tool === "cd") {
      cd = row;
      continue;
    }
    const cwd = cwdAt(row, cd, roots.get(row.session)!);
    const change = observation(row, cwd);
    if (!change) {
      additional(row, cwd, result);
      continue;
    }
    const { repo, wrote, saved } = change;
    const work: Work = result.get(repo.source) ?? { ...repo, files: new Map(), commits: [] };
    if (saved) work.commits.push(saved);
    if (wrote) {
      const file = path.relative(repo.source, wrote);
      const edits = work.files.get(file) ?? [];
      edits.push(row);
      work.files.set(file, edits);
    }
    result.set(repo.source, work);
  }
  return [...result.values()];
}

function cwdAt(row: Observation, cd: Observation | undefined, root: string) {
  if (!cd || cd.session !== row.session || cd.seq >= row.seq || cd.previous !== row.previous || !cd.file)
    return row.previous ?? root;
  const cwd = /^Working directory set to (\/.+) from the next step\./u.exec(cd.output ?? "")?.[1];
  if (!cwd) throw new Error(`Check the working directory after ${cd.call} before closing.`);
  return cwd;
}

function before(write: Observation, save: Observation) {
  if (write.session !== save.session || write.finished !== save.started) return write.finished < save.started;
  return write.seq < save.seq || (write.seq === save.seq && write.ordinal < save.ordinal);
}

type Revision = Awaited<ReturnType<typeof readCommits>>[number];
type Saved = Revision & { commit: Commit; prior?: Saved };

function continued(current: Saved, successor?: Saved) {
  if (!current.commit.next) return current.commit.branch;
  if (
    successor?.parents === current.hash &&
    successor.prior?.hash.startsWith(current.commit.next) &&
    successor.prior.parents === current.prior?.hash &&
    before(current.commit.row, successor.commit.row)
  )
    return successor.prior.commit.branch;
}

async function replaced(git: Git, main: string, current: Saved, successor?: Saved) {
  const { prior, commit: event } = current;
  if (!prior || !before(prior.commit.row, event.row)) return;
  if (!prior.commit.branch || prior.commit.branch !== continued(current, successor)) return;
  const missing = prior.files.difference(current.files);
  if (event.kind === "amend" && (prior.parents !== current.parents || missing.size)) return;
  if (missing.size) {
    const diff = await checkoutFiles(git, { main, base: prior.hash, tip: current.hash });
    if (diff.some((file) => missing.has(file))) return;
  }
  return prior.hash;
}

async function lineage(git: Git, main: string, work: Work, changesets: Revision[]) {
  const tips = new Set<string>();
  if (work.receipt && work.receipt.tip !== work.receipt.base) tips.add(work.receipt.tip);
  const saves: Saved[] = [];
  let stopped: Saved | undefined;
  for (const event of work.commits.toSorted((a, b) => a.row.finished - b.row.finished)) {
    const { kind, prefix, next } = event;
    if (kind === "conflict") {
      stopped = saves.findLast(({ hash }) => hash.startsWith(prefix));
      continue;
    }
    const saved = changesets.find(({ hash }) => hash.startsWith(prefix));
    if (!saved) throw new Error(`Verify commit ${prefix} in ${work.dir}.`);
    const prior = kind === "continue" ? stopped : kind === "amend" ? saves.at(-1) : undefined;
    stopped = next ? saves.findLast(({ hash }) => hash.startsWith(next)) : undefined;
    saves.push({ ...saved, commit: event, prior });
  }
  const rewritten = new Map<string, string>();
  let successor: Saved | undefined;
  await Array.fromAsync(saves.toReversed(), async (save) => {
    const prior = await replaced(git, main, save, successor);
    successor = prior ? save : undefined;
    if (prior) rewritten.set(prior, save.hash);
  });
  const bases = new Map<string, string>();
  for (const { hash, parents, prior } of saves) {
    if (prior && rewritten.get(prior.hash) === hash) tips.delete(prior.hash);
    tips.add(hash);
    const base = rewritten.has(parents) ? parents : bases.get(parents);
    if (base) bases.set(hash, base);
  }
  return { landing: { tips: [...tips], bases }, saves };
}

async function affected(git: Git, work: Work, changesets: Revision[]) {
  const files = new Set(work.files.keys());
  for (const change of changesets) for (const file of change.files) if (file.includes("plugins/")) files.add(file);
  const { receipt } = work;
  const observed = new Set<string>();
  if (receipt) {
    for (const file of await checkoutFiles(git, receipt)) {
      if (file.includes("plugins/")) files.add(file);
      if (!changesets.length) observed.add(file);
    }
  }
  return { plugins: [...files].filter((file) => file.includes("plugins/")), observed };
}

async function lingers(git: Git, list: string[], { main, dir }: Pick<Checkout, "main" | "dir">, branches: string[]) {
  if (lstatSync(dir, { throwIfNoEntry: false }) || list.includes(`worktree ${dir}`)) return true;
  for (const branch of new Set(branches)) if (await git(main, "branch", "--list", "--", branch)) return true;
  return false;
}

async function outstanding(git: Git, list: string[], receipt?: Checkout) {
  if (receipt && (await lingers(git, list, receipt, [receipt.branch]))) return receipt;
}

async function discarded(git: Git, { main, list }: { main: string; list: string[] }, work: Work, files: string[]) {
  if (!files.length) return;
  const { source, receipt } = work;
  const branches = [...new Set([path.basename(source), ...(receipt ? [receipt.branch] : [])])];
  if (await lingers(git, list, { main, dir: source }, branches))
    throw new Error(`Verify the landed revision for ${files[0]} in the removed checkout ${source}.`);
  return `Removed checkout ${source} left edits to ${files.join(", ")} with no recorded commit; no directory, worktree registration or local branch ${branches.join(" or ")} remains.`;
}

function resolution(previous: Commit, event: Commit, patches: Observation[]) {
  const from = previous.kind === "conflict" ? previous.prefix : previous.next;
  if (!from || event.kind !== "continue" || event.row.command !== "GIT_EDITOR=true git rebase --continue") return;
  const lines = previous.row.output!.split("\n");
  const conflicts = lines.filter((line) => line.startsWith("CONFLICT "));
  if (conflicts.length !== 1 || conflicts[0] !== `CONFLICT (content): Merge conflict in ${proofFile}`) return;
  const errors = lines.filter((line) => line.startsWith("error: could not apply "));
  if (errors.length !== 1 || !errors[0].startsWith(`error: could not apply ${from}... `)) return;
  const edits = patches.filter((row) => before(previous.row, row) && before(row, event.row));
  if (edits.length !== 1 || edits[0].session !== previous.row.session || edits[0].tool !== "patch") return;
  return { from, to: event.prefix };
}

function resolutions({ source, commits, files }: Work): Rebase | undefined {
  const index = commits.findIndex(({ kind }) => kind === "conflict");
  if (index < 1 || index > 16) return;
  const start = commits[index];
  const onto = /^git rebase --no-rebase-merges --onto ([0-9a-f]{40}) ([0-9a-f]{40})$/u.exec(start.row.command!);
  const branch = path.basename(source);
  if (!onto || !start.row.output!.startsWith(`Rebasing (1/${index})\r`)) return;
  if (commits.some(({ row }) => row.session !== start.row.session || row.workdir !== source || row.tool !== "shell"))
    return;
  const originals = commits.slice(0, index);
  for (const { row } of originals) {
    const saved = committed(row.command!, row.output!);
    if (!saved || saved.branch !== branch || !before(row, start.row)) return;
  }
  const stops: Rebase["stops"] = [];
  for (let i = index + 1; i < commits.length; i++) {
    const stop = resolution(commits[i - 1], commits[i], files.get(proofFile) ?? []);
    if (!stop) return;
    stops.push(stop);
  }
  if (commits.at(-1)!.branch !== branch) return;
  return { onto: onto[1], base: onto[2], commits: originals.map(({ prefix }) => prefix), stops };
}

function replayFor(git: Git, work: Work, target: Awaited<ReturnType<typeof destination>>, proofs: Replays) {
  const { main, refs, branch } = target;
  const { source, dir, receipt } = work;
  if (dir !== main || path.dirname(source) !== `${main}/.worktrees`) return;
  if ((branch !== "master" && branch !== "main") || !refs.includes(`refs/remotes/origin/${branch}`)) return;
  const rebase = main === dotfiles ? resolutions(work) : undefined;
  const branches = [path.basename(source), ...work.commits.flatMap((event) => event.branch ?? [])];
  if (receipt) branches.push(receipt.branch);
  const removed = async () => {
    const current = await destination(git, main);
    return (
      current.main === main &&
      current.branch === branch &&
      isDeepStrictEqual(current.refs, refs) &&
      !(await lingers(git, current.list, { main, dir: source }, branches))
    );
  };
  return { proofs, removed, rebase };
}

function singleTip(work: Work, { landing, saves }: Awaited<ReturnType<typeof lineage>>, root: string) {
  if (landing.tips.length !== 1 || saves.length !== 1 || work.commits.length !== 1 || work.additional) return;
  const {
    hash,
    parents,
    commit: { branch, prefix, row, kind },
  } = saves[0];
  if (kind !== "commit" || row.session !== root || row.tool !== "shell" || row.workdir !== work.source) return;
  if (!branch || !/^[A-Za-z0-9][\w.-]*$/u.test(branch) || !/^[0-9a-f]{40}$/u.test(parents)) return;
  if (work.source !== `${work.dir}/.worktrees/${branch}` || !/^\/[\w./-]+$/u.test(work.dir)) return;
  return { branch, prefix, hash, parents, row };
}

async function discard(
  scope: Scope & { signal: AbortSignal; git: Git },
  work: Work,
  revisions: Awaited<ReturnType<typeof lineage>>,
  target: Awaited<ReturnType<typeof destination>>,
) {
  const { git } = scope;
  const { main, refs, list, branch: targetBranch } = target;
  const { source, dir, receipt } = work;
  const tip = singleTip(work, revisions, scope.session.id);
  if (!tip || dir !== main) return;
  const { branch, hash, parents, row } = tip;
  if (receipt && (receipt.branch !== branch || receipt.tip !== hash || receipt.base !== parents)) return;
  if (lstatSync(source, { throwIfNoEntry: false }) || list.includes(`worktree ${source}`)) return;
  const proof = await approved(scope, row, { main, source, ...tip }, [
    ...new Set([`refs/heads/${targetBranch}`, ...refs]),
  ]);
  if (!proof) return;
  const current = await destination(git, main);
  const targets = await Promise.all(proof.refs.map((ref) => git(main, "rev-parse", "--verify", `${ref}^{commit}`)));
  if (
    !isDeepStrictEqual(
      [current.main, current.branch, current.list[1], current.refs],
      [main, targetBranch, list[1], refs],
    ) ||
    list.includes(`branch refs/heads/${branch}`) ||
    current.list.includes(`branch refs/heads/${branch}`) ||
    !isDeepStrictEqual(targets, proof.targets) ||
    (await lingers(git, current.list, { main, dir: source }, [branch]))
  )
    throw new Error(`Recheck the discarded checkout ${source} and integration refs before closing.`);
  return proof;
}

async function verifyCommits(
  scope: Scope & { signal: AbortSignal; git: Git; replay: ReturnType<typeof replayFor> },
  work: Work,
  revisions: Awaited<ReturnType<typeof lineage>>,
  target: Awaited<ReturnType<typeof destination>>,
) {
  const { landing, saves } = revisions;
  if (!landing.tips.length) return;
  const { signal } = scope;
  const { main, refs } = target;
  const recorded = landing.tips.every((tip) => saves.some(({ hash }) => hash === tip));
  const replay = recorded ? scope.replay : undefined;
  const results = await Promise.all(
    refs.map((ref) =>
      verifyLanding(signal, main, ref, { ...landing, replay }).catch((error: unknown) => {
        if (
          error instanceof Error &&
          error.message ===
            `Verify ${landing.tips[0]} landed on ${ref} in ${main}. Integrate or refresh the ref before retrying.`
        )
          return error;
        throw error;
      }),
    ),
  );
  const missing = results.find(Boolean);
  if (!missing) return;
  const proof = results.every(Boolean) && (await discard(scope, work, revisions, target));
  if (!proof) throw missing;
  return proof;
}

async function verify(signal: AbortSignal, work: Work, proofs: Replays, scope: Scope) {
  const git = inspect(signal);
  const { dir, source, files, receipt } = work;
  const target = await destination(git, receipt?.main ?? dir);
  const { main, refs, branch, list } = target;
  if (receipt && (receipt.main !== main || receipt.target !== branch))
    throw new Error(`Restore ${receipt.main} to ${receipt.target}.`);
  if (receipt && receipt.tip === receipt.base)
    await Promise.all(refs.map((ref) => verifyLanding(signal, main, ref, { tips: [receipt.base] })));
  const prefixes = new Set(work.commits.filter(({ kind }) => kind !== "conflict").map(({ prefix }) => prefix));
  const changesets = await readCommits(git, main, prefixes);
  const revisions = await lineage(git, main, work, changesets);
  const { saves } = revisions;
  const replay = replayFor(git, work, target, proofs);
  const discardedTip = await verifyCommits({ ...scope, signal, git, replay }, work, revisions, target);
  const verified = await Array.fromAsync(work.additional ?? [], async (event) => {
    const [change] = await readCommits(git, main, new Set([event.prefix]));
    if (!change?.hash.startsWith(event.prefix)) throw new Error(`Verify commit ${event.prefix} in ${main}.`);
    await Promise.all(refs.map((ref) => verifyLanding(signal, main, ref, { tips: [change.hash], replay })));
    if (!(await replay?.removed())) throw new Error(`Verify the removed checkout ${source} before closing.`);
    return { ...change, commit: event };
  });
  saves.push(...verified);
  const { plugins, observed } = await affected(git, work, changesets);
  const pending = new Map<string, boolean>();
  const unsaved: string[] = [];
  for (const [file, edits] of files) {
    const missing = edits.some((edit) => !saves.some((save) => save.files.has(file) && before(edit, save.commit.row)));
    if (source !== dir && missing && !observed.has(file)) unsaved.push(file);
    pending.set(file, missing);
  }
  const note = await discarded(git, { main, list }, work, unsaved);
  if (source === dir) await verifyFiles(signal, dir, refs, pending);
  const remaining = await outstanding(git, list, receipt);
  const local = refs.length === 1 && refs[0].startsWith("refs/heads/");
  return { paths: plugins.map((file) => path.join(main, file)), remaining, local, note, discardedTip };
}

const wait = (reason: string) => new Tool.Error({ message: `Done must wait. ${reason}` });
const problem = (error: unknown) =>
  wait(
    error instanceof Error && !("cmd" in error)
      ? error.message
      : "Check the affected Git branches, worktree state and upstream, then retry.",
  );

const inventory = Effect.fn("done.inventory")(function* (ctx: Plugin.Context, paths: string[]) {
  if (!paths.length) return;
  const { data } = yield* ctx.plugin
    .list()
    .pipe(Effect.mapError(() => wait("Check the local plugin inventory before retrying.")));
  for (const { source, state, id } of data) {
    if (source.type !== "local" || state.status !== "failed") continue;
    const dir = located(source.path);
    if (paths.some((file) => within(file, dir)))
      return yield* wait(
        `Local plugin ${id ?? dir} failed to load. Check the server log, repair it and verify the running plugin.`,
      );
  }
});

function changed(plan: Plan, previous: Plan, cleaned: boolean) {
  return (
    !isDeepStrictEqual(plan.discards, previous.discards ?? []) ||
    !isDeepStrictEqual(plan.retained, previous.retained) ||
    !isDeepStrictEqual(plan.candidates, cleaned ? [] : previous.candidates) ||
    plan.receipts.some((receipt) => !previous.receipts.some((old) => isDeepStrictEqual(receipt, old)))
  );
}

const decisions = Effect.fn("done.decisions")(function* ({ ctx, file, session }: Scope, since: number | null) {
  const sessionID = session.id;
  if (frozen(file, session))
    return yield* wait(
      "A resume:false park holds this session until Cullyn's input, Run this, or Drive this. Bring the next step to him first.",
    );
  const hold = opened(file, (db) =>
    db
      .query<{ kind: string; call: string }, [string, string, number | null]>(held)
      .get(JSON.stringify([sessionID]), sessionID, since),
  );
  if (hold)
    return yield* wait(
      `Publish ${hold.kind} ${hold.call} was held or needs changes. Respect the decision and review it before closing.`,
    );
  const { flow } = yield* ctx
    .rpc(workflow)
    .state({ sessionID })
    .pipe(Effect.mapError(() => wait("Check the workflow status before retrying.")));
  if (flow && Object.values(flow.marks).includes("failed"))
    return yield* wait("Review the failed workflow steps and resolve them first.");
});

const inspectWork = Effect.fn("done.inspectWork")(function* (
  scope: Scope,
  tree: ReturnType<typeof members>,
  evidence: Pick<Plan, "records" | "receipts" | "generated">,
  notes: string[],
) {
  const work = yield* Effect.try({ try: () => changes(evidence, tree), catch: problem });
  const proofs = new Replays((evidence.generated ??= new Set<string>()));
  const checked = yield* Effect.forEach(
    work,
    (item) => Effect.tryPromise({ try: (signal) => verify(signal, item, proofs, scope), catch: problem }),
    { concurrency: 2 },
  );
  yield* inventory(
    scope.ctx,
    checked.flatMap(({ paths }) => paths),
  );
  for (const [index, { receipt, commits, files }] of work.entries()) {
    const { local, remaining, paths } = checked[index];
    if (receipt && local && !remaining && !paths.length && !commits.length && !files.size)
      yield* forget(scope.ctx, scope.session.id, receipt);
  }
  for (const { note } of checked) if (note) notes.push(note);
  const discards = checked.flatMap(({ discardedTip }) => (discardedTip ? [discardedTip] : []));
  for (const { id, hash } of discards) notes.push(`Discarded ${hash} with Cullyn's approval (${id}); it did not land.`);
  return { pending: checked.flatMap(({ remaining }) => (remaining ? [remaining] : [])), discards };
});

export const delivery = Effect.fn("done.delivery")(function* (scope: Scope, previous?: Plan, cleaned = false) {
  const { ctx, file, session, busy } = scope;
  const root = session.id;
  const tree = members(file, root, busy);
  if (!tree.some((member) => member.id === root && (busy === undefined || member.busy === busy)))
    return yield* wait("The session execution changed. Check its state before retrying.");
  if (tree.some((member) => member.active))
    return yield* wait("Finish active jobs and lanes and handle pending input first.");
  const since = session.fork ? DateTime.toEpochMillis(session.time.created) : null;
  yield* decisions(scope, since);
  const found = yield* resources(ctx, root, tree);
  const { receipts, notes } = found;
  const records = opened(file, (db) =>
    db
      .query<Observation, [string, string, number | null]>(history)
      .all(JSON.stringify(tree.map(({ id }) => id)), root, since),
  );
  if (previous && !isDeepStrictEqual(records, previous.records))
    return yield* wait("The session's changes or checkouts changed. Review them and offer again.");
  if (session.location.workspaceID && records.length + receipts.length)
    return yield* wait("Verify these changes in their workspace before closing.");
  const evidence = previous ?? { records, receipts, generated: new Set<string>() };
  const { pending, discards } = yield* inspectWork(scope, tree, evidence, notes);
  const { candidates, retained, blocked } = yield* prepare(scope, found, pending);
  if (blocked && !scope.requestCleanup) return yield* wait(`${blocked} To request cleanup, recommend Cleanup.`);
  if (blocked) notes.push(`Closure is blocked. Request Cleanup only. ${blocked}`);
  const plan = { candidates, retained, receipts, records, discards, generated: evidence.generated };
  if (previous && changed(plan, previous, cleaned))
    return yield* wait("The session's changes or checkouts changed. Review them and offer again.");
  return { plan, tree, notes };
});
