import type { Plugin } from "@opencode/plugin/effect";
import { Tool } from "@opencode/schema/tool";
import { DateTime, Effect, Record, Schema } from "effect";
import path from "node:path";
import { Worker } from "node:worker_threads";
import { asSent, type confirmed, ineligible } from "../done/state.ts";
import { home, within } from "../guard/paths.ts";
import { frozen } from "../sessions/hold.ts";
import { active, maintainer } from "../sessions/roles.ts";
import { key, vault } from "./archive.ts";
import { check, exists, git, identity, oid, ref, repository, type Target } from "./git.ts";
import { authorizeRegistered, register, releaseError, report, verifyRegistered } from "./legacy.ts";
import {
  closed,
  conflicts,
  type Copy,
  copies,
  evidence,
  fingerprint,
  type Left,
  live,
  locked,
  marker,
  matches,
  occupants,
  pending,
  recorded,
  roster,
  type Save,
  signoff,
  version,
  visitors,
} from "./owners.ts";
import { approved, available, eligible, leave, reconcile, remove } from "./remove.ts";
import { snapshot, type Snapshot } from "./snapshot.ts";

const shape = {
  list: [],
  create: ["repo", "branch", "base", "checkout"],
  attach: ["repo", "branch", "base", "checkout"],
  register: ["repo", "branch", "checkout", "creation", "handoff", "what"],
  leave: ["checkout"],
  inspect: ["id"],
  keep: ["id", "what"],
  handoff: ["id", "to"],
  cancel: ["id"],
  accept: ["id"],
  release: ["id", "snapshot", "decision", "reason", "to", "branch"],
  resolve: ["id"],
  apply: ["id"],
};

const optional = Schema.optionalKey(Schema.NonEmptyString);
const Input = Schema.Struct({
  action: Schema.Literals(Record.keys(shape)),
  repo: optional,
  branch: optional,
  base: Schema.optionalKey(Schema.String.check(Schema.isPattern(oid))),
  checkout: optional,
  creation: optional,
  handoff: optional,
  id: Schema.optionalKey(Schema.String.check(Schema.isPattern(key))),
  what: Schema.optionalKey(Schema.Literals(["branch", "checkout", "both"])),
  to: optional,
  snapshot: optional,
  decision: optional,
  reason: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[^\p{Cc}]{8,360}$/u))),
});
export type Input = typeof Input.Type;
export type Call = {
  file: string;
  owner: string;
  message: string;
  turn: () => void;
  selected: () => Promise<ReturnType<typeof confirmed>>;
  signoff: (left: Left) => Promise<void>;
};

async function prior(
  { file, owner }: Call,
  { repo, base, action }: Input,
  { items, list, save }: { items: Copy[]; list: string[]; save: Save },
) {
  if (!items.length) return;
  const refs = new Set(
    (await git(repo!, "for-each-ref", "--format=%(refname)", ...items.map(({ target }) => ref(target.branch)))).split(
      "\n",
    ),
  );
  for (const item of items) {
    check(!exists(`${vault(file)}/${item.id}`), `Reconcile interrupted archive ${item.id} first.`);
    const old = item.target;
    if (old.checkout && (exists(old.checkout) || list.some((row) => row.startsWith(`worktree ${old.checkout}\0`))))
      continue;
    if (refs.has(ref(old.branch))) continue;
    item.retired = Date.now();
    save(item);
  }
  const existing = items.find(live);
  check(
    !existing ||
      (action === "attach" &&
        !existing.target.checkout &&
        existing.owner === owner &&
        !pending(existing) &&
        !existing.release?.to),
    "Already recorded. Check list.",
  );
  if (existing) {
    check(!existing.keep.includes("checkout"), "Checkout is held.");
    const before = await identity(existing.target);
    recorded(existing, before);
    check(before.tip === base, "Prior branch changed.");
  }
  return existing;
}

async function destination({ repo, branch, checkout }: Target, list: string[], base: string, attach: boolean) {
  check(
    !list.some(
      (row) => row.includes(`\0branch ${ref(branch)}\0`) || (checkout && row.startsWith(`worktree ${checkout}\0`)),
    ),
    "Branch or checkout already in use.",
  );
  check(!checkout || !exists(checkout), "Checkout destination exists.");
  check((await git(repo, "rev-parse", "--verify", `${base}^{commit}`)) === base, "Use an exact commit.");
  if (attach) check((await git(repo, "rev-parse", "--verify", ref(branch))) === base, "Existing branch moved.");
}

async function create(call: Call, input: Input, items: Copy[], save: Save): Promise<Copy> {
  const { owner, turn } = call;
  const { repo, branch, base, checkout } = input;
  check(
    repo && branch && base && (checkout || input.action === "create"),
    "Pass repo, branch, full base OID and, for a checkout, checkout.",
  );
  const target: Target = { repo, branch, checkout };
  const { list } = await repository(target);
  const existing = await prior(call, input, { items: conflicts(items, target), list, save });
  const attach = input.action === "attach";
  await destination(target, list, base, attach);
  turn();
  const at = Date.now();
  const id = existing?.id ?? crypto.randomUUID();
  if (!attach) await git(repo, "update-ref", "--no-deref", "--create-reflog", "-m", marker(id), ref(branch), base, "");
  if (checkout) await git(repo, "worktree", "add", "--quiet", "--no-guess-remote", "--", checkout, branch);
  const current = await identity(target);
  check(current.tip === base && (attach || current.creation), "Created, but the branch changed. Review manually.");
  if (existing) recorded(existing, current);
  const item: Copy = existing ?? {
    id,
    target,
    creator: owner,
    owner,
    base,
    at,
    main: current.main,
    generation: current.generation,
    looseID: checkout ? undefined : current.looseID,
    keep: attach ? ["branch"] : [],
    transfers: [],
  };
  item.target = target;
  item.at = at;
  item.generation = current.generation;
  recorded(item, current);
  delete item.release;
  return item;
}

async function transfer(call: Call, input: Input, item: Copy) {
  const { owner, file } = call;
  const entry = pending(item);
  if (input.action === "cancel") {
    check(entry || item.release?.to, "No pending handoff or deferred release.");
    if (entry) entry.cancelled = Date.now();
    delete item.release;
    return;
  }
  const current = await snapshot(item.target);
  recorded(item, current);
  if (input.action === "accept") {
    const from = roster(file).roots.get(item.owner);
    check(
      from && !from.held && entry?.to === owner && entry.version === fingerprint(current),
      "No matching unchanged handoff.",
    );
    item.owner = owner;
    entry.accepted = Date.now();
  } else {
    const to = input.to;
    const other = to && roster(file).roots.get(to);
    check(!entry && to && to !== owner && other && !closed(other), "Need another open root and no pending handoff.");
    item.transfers.push({ by: owner, to, at: Date.now(), version: fingerprint(current) });
  }
  delete item.release;
}

function label(item: Copy) {
  const { checkout, repo, branch } = item.target;
  const project = within(repo, home) ? `~/${path.relative(home, repo)}` : repo;
  if (!checkout) return `local branch ${branch} in ${project}`;
  const folder = path.basename(checkout);
  if (item.keep.includes("branch")) return `${project} checkout ${folder} (keep ${branch})`;
  return `${project}: ${branch} branch and ${folder === branch ? "checkout" : `checkout ${folder}`}`;
}

function authorize(call: Call, item: Copy, snap: Snapshot, input: Input) {
  const { decision, reason, to } = input;
  const observed = version(item, snap);
  check(input.snapshot === observed, "Snapshot changed. Inspect before releasing.");
  const short = `${label(item)} at ${snap.tip.slice(0, 12)}`;
  let line = `${short}: merged into ${snap.main}.`;
  if (item.legacy) line = authorizeRegistered(call.file, item, snap, input);
  else if (!snap.merged) {
    check(
      !to && decision && reason,
      "Unique work needs decision (earlier message ID) and reason (full decision line).",
    );
    evidence(call.file, item, snap, { decision, reason, message: call.message });
    const { copy, unique } = snap;
    const counts = [
      unique.length && `${unique.length} unmerged`,
      copy?.staged.length && `${copy.staged.length} staged`,
      copy?.edits.length && `${copy.edits.length} disk edits`,
      copy?.untracked.length && `${copy.untracked.length} untracked`,
    ]
      .filter(Boolean)
      .join(", ");
    line = `Cleanup: archive and remove ${short} (${counts}). ${reason}`;
    check(Buffer.byteLength(line) <= 4000, "This preview cannot fit in Finished. Keep the copy for review.");
  } else check(!decision && !reason, "Unexpected decision for a merged copy.");
  item.release = { snapshot: observed, line, decision, reason, to, message: call.message };
}

async function release(call: Call, item: Copy, input: Input, save: Save) {
  const snap = await snapshot(item.target);
  const unique = !snap.merged && !item.legacy;
  if (input.action === "release") {
    authorize(call, item, snap, input);
    if (input.to) {
      const current = roster(call.file);
      const recipient = current.roots.get(input.to);
      check(
        recipient && recipient.id !== item.owner && !closed(recipient) && !pending(item),
        "Name another open root.",
      );
      eligible(item, snap);
      if (item.legacy) {
        occupants(item, current);
        verifyRegistered(call.file, item, snap);
        call.turn();
      }
      save(item);
      return { deferred: item.id, to: input.to, release: item.release!.line };
    }
    if (unique) {
      available(call.file, item);
      eligible(item, snap);
      save(item);
      return {
        preview: item.release!.line,
        next: "Copy preview as a whole line in done.summary. Only after Cleanup, apply with this id.",
      };
    }
  } else if (input.action === "resolve")
    check(snap.merged && item.release?.to === call.owner, "Only an explicitly deferred merged copy can be resolved.");
  else check(!snap.merged, "Merged work needs an explicit release.");
  return remove({
    file: call.file,
    item,
    snap,
    selected: unique ? call.selected : undefined,
    proof: (current, consent) => {
      if (item.legacy) verifyRegistered(call.file, item, current);
      if (input.action !== "release") approved(call, item, current, consent);
    },
    turn: call.turn,
    save,
    afterClose: input.action === "resolve",
  });
}

function keep(item: Copy, what: Input["what"]) {
  check(what, "Keep branch, checkout or both.");
  for (const part of ["checkout", "branch"] as const)
    if ((what === part || what === "both") && !item.keep.includes(part)) item.keep.push(part);
  delete item.release;
}

async function change(call: Call, input: Input, items: Copy[], save: Save) {
  call.turn();
  if (input.action === "register") {
    const { item, visitors: users } = await register(call.file, call.owner, items, input);
    call.turn();
    save(item);
    return { ...item, visitors: users };
  }
  if (input.action === "create" || input.action === "attach") {
    const item = await create(call, input, items, save);
    save(item);
    return item;
  }
  const item = matches(items, input, call.owner);
  if (input.action === "leave") return leave(call, item);
  const recovered = await reconcile(call.file, item, save);
  if (recovered) return recovered;
  if (input.action === "keep") keep(item, input.what);
  else if (input.action === "accept" || input.action === "handoff" || input.action === "cancel")
    await transfer(call, input, item);
  else return release(call, item, input, save);
  save(item);
  return item;
}

export async function cleanup(call: Call, input: Input) {
  const { file, owner } = call;
  const fields: string[] = shape[input.action];
  check(
    Object.keys(input).every((name) => name === "action" || fields.includes(name)),
    "Pass only the fields for this action.",
  );
  call.turn();
  const all = input.repo === undefined ? copies(file) : [];
  if (input.action === "list")
    return all.filter(
      (item) =>
        live(item) &&
        !item.pilot &&
        (item.owner === owner || pending(item)?.to === owner || item.release?.to === owner),
    );
  if (input.action === "inspect") {
    const item = matches(all, input, owner);
    check(!exists(`${vault(file)}/${item.id}`), `Interrupted archive ${item.id}. Reconcile before inspection.`);
    const snap = await snapshot(item.target);
    recorded(item, snap);
    const users = item.legacy ? report(file, visitors(item, roster(file))) : undefined;
    return { item, snapshot: version(item, snap), ...snap, visitors: users };
  }
  const repo = input.repo ?? matches(all, input, owner).target.repo;
  return locked(file, repo, (items, save) => change(call, input, items, save));
}

export type Job = Pick<Call, "file" | "owner" | "message"> & { busy: number; input: Input; cancelled: Int32Array };

function work(job: Job, signal: AbortSignal, selected: Call["selected"], save: Call["signoff"]) {
  signal.throwIfAborted();
  const worker = new Worker(new URL("./worker.ts", import.meta.url), { workerData: job });
  const abort = () => Atomics.store(job.cancelled, 0, 1);
  signal.addEventListener("abort", abort, { once: true });
  return new Promise<unknown>((resolve, reject) => {
    worker.on("message", (reply: { check?: boolean; left?: Left; error?: string; result?: unknown }) => {
      if (reply.check) {
        void selected().then(
          (proof) => worker.postMessage(proof ?? null, []),
          () => worker.postMessage(null, []),
        );
      } else if (reply.left) {
        void save(reply.left).then(() => worker.postMessage(null, []), reject);
      } else if (reply.error) reject(new Error(reply.error));
      else resolve(reply.result);
    });
    worker.on("error", reject);
    worker.on("exit", () => reject(new Error("Interrupted cleanup. Check the daily report.")));
  }).finally(() => {
    signal.removeEventListener("abort", abort);
    void worker.terminate();
  });
}

export const guardReleases = (ctx: Plugin.Context) =>
  ctx.tool.hook("execute.before", (event) => {
    const message = event.tool === "mail" && releaseError(event.input);
    return message ? new Tool.Error({ message }) : Effect.void;
  });

export function tool(
  ctx: Plugin.Context,
  file: string,
  consent: (context: Tool.Context) => Effect.Effect<ReturnType<typeof confirmed>>,
) {
  return {
    name: "cleanup",
    description:
      "Top-level Collab: load the worktrees skill first. create (repo, branch, full base, optional checkout) or attach (existing branch, include checkout). list; inspect by id; keep with what; handoff with to, then accept or cancel. After any planned merge, register an older clean checkout with repo, branch, checkout, creation message ID, what (checkout or both) and any creator handoff message ID. This removes nothing. Only registered older copies show pending visitors on register and inspect. Active calls or sessions in the checkout can block registration or removal without listing a visitor. Finished reads don't hold a checkout or clear earlier use. Visiting roots, including a named Maintainer, can leave with the absolute checkout after their tree finishes. Owners, registered creators and pending handoff recipients cannot. leave ends only your use, grants no release and removes nothing. Later use or active lanes block removal again. release by id and snapshot removes merged copies now, or add to for a Maintainer to resolve after you close. cancel withdraws a deferred release. Registered copies cannot transfer. Repeat branch on release for both, even when deferring. A checkout with a kept unmerged branch needs direct release. For unique work cite decision (earlier message ID) and reason (full decision line naming the checkout or branch and tip); put preview verbatim on its own line in done.summary. apply by id only in the verified Cleanup turn.",
    input: Input,
    options: { codemode: false as const, permission: "opencode_worktree_remove" },
    execute: Effect.fn("cleanup")(function* (input: Input, context: Tool.Context) {
      const { sessionID, messageID } = context;
      const session = yield* ctx.session.get({ sessionID }).pipe(Effect.orDie);
      if (context.agent !== "collab" || ineligible(session) || !session.time.busy || frozen(file, session))
        return yield* new Tool.Error({ message: "Cleanup needs the open, unheld Collab root." });
      if (input.action === "resolve" && !maintainer(active(session)))
        return yield* new Tool.Error({ message: "Only the named Maintainer can resolve a deferred release." });
      if (!asSent(file, context, input, "cleanup"))
        return yield* new Tool.Error({ message: "Call cleanup directly with the exact inputs." });
      const busy = DateTime.toEpochMillis(session.time.busy);
      const run = Effect.runPromiseWith(yield* Effect.context());
      const cancelled = new Int32Array(new SharedArrayBuffer(4));
      const job = { file, owner: sessionID, message: messageID, busy, input, cancelled };
      const value = yield* Effect.tryPromise({
        try: (signal) =>
          work(
            job,
            signal,
            () => run(consent(context)),
            (left) => run(ctx.storage.set(signoff(sessionID, left.dir), left)),
          ),
        catch: (error) =>
          new Tool.Error({ message: error instanceof Error ? error.message : "Check the cleanup record." }),
      });
      return { content: JSON.stringify(value) };
    }),
  };
}
