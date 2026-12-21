import type { Plugin } from "@opencode/plugin/effect";
import { Deferred, Effect, Option, Schema, Semaphore } from "effect";
import { isDeepStrictEqual } from "node:util";
import { opened } from "../mail/store.ts";
import { conceal, content, type Link } from "../sessions/query.ts";
import { history, matches, strict, valid } from "./history.ts";
import { candidate, type Decision, deployBrief, type Input } from "./offer.ts";
import { type Entry, offers } from "./pending.ts";
import { active, Reason, type Row, State } from "./rpc.ts";

const key = "releases";
const initialized = "releases/initialized";
const week = 7 * 24 * 60 * 60 * 1000;
const STORES = Symbol.for("opencode.publish.stores");
type Store = { lock: Semaphore.Semaphore; committed?: readonly Schema.Json[]; unavailable?: boolean };
const host = globalThis as typeof globalThis & { [STORES]?: Map<string, Store> };
const stores = (host[STORES] ??= new Map());

const stamp = Schema.Int.check(Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(253402300799999));
const Call = { messageID: Schema.NonEmptyString, callID: Schema.NonEmptyString };
const Release = Schema.Struct({
  ...Call,
  id: Schema.String.check(Schema.isPattern(/^rel_[\w-]{8,60}$/u)),
  sessionID: Schema.String.check(Schema.isPattern(/^ses_[\w-]{1,60}$/u)),
  busy: stamp,
  index: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 3 })),
  target: Schema.String,
  local: Schema.Boolean,
  startedAt: stamp,
  updatedAt: stamp,
  state: State,
  reason: Schema.optionalKey(Reason),
  formID: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^frm_[\w-]{1,60}$/u))),
  observed: Schema.optionalKey(Schema.Literals(["approved", "hold", "changes"])),
  attempt: Schema.optionalKey(Schema.Struct(Call)),
});
type Release = typeof Release.Type;
type Change = Pick<Release, "state" | "reason" | "formID" | "observed" | "attempt">;
type Identity = Pick<Release, "sessionID" | "busy" | "messageID" | "callID" | "startedAt">;

const ordered = (row: Release) => row.local && active(row) && row.state !== "registering";
const retained = (row: Release) => active(row) || row.updatedAt >= Date.now() - week;

const check = Schema.is(Release);
function readable(row: unknown): row is Release {
  if (!check(row)) return false;
  const { target, state, reason, formID } = row;
  if (!target.trim() || !target.isWellFormed() || /\p{Cc}/u.test(target) || Buffer.byteLength(target) > 200)
    return false;
  if (row.startedAt > row.updatedAt || (state === "review") !== !!formID) return false;
  if (!row.local && (state === "landing" || state === "landed" || reason === "unused")) return false;
  if (state === "stale") return reason === "refs";
  return state === "interrupted" ? !!reason && reason !== "refs" : !reason;
}

function decode(value: unknown) {
  if (!Array.isArray(value)) throw new Error("Publish release ledger unavailable.");
  const rows = value.filter(readable);
  const groups = Map.groupBy(rows, (row) => row.id);
  return rows.filter((row) => groups.get(row.id)?.length === 1);
}

function backfill(file: string, rows: Release[], location?: Plugin.Context["location"]) {
  const added = history(file, Date.now() - week, location)
    .filter(
      ({ sessionID, messageID, callID }) =>
        !rows.some((row) => row.sessionID === sessionID && row.messageID === messageID && row.callID === callID),
    )
    .flatMap((item) => create(item, interrupted("unknown")));
  return added.length ? rows.concat(added) : rows;
}

function create({ input, ...identity }: Identity & { input: Input }, change: Change) {
  const local = candidate(input);
  return input.effects.flatMap(({ type, target }, index) =>
    type === "deploy"
      ? [
          {
            ...identity,
            ...change,
            id: `rel_${crypto.randomUUID()}`,
            updatedAt: identity.startedAt,
            index,
            target,
            local: index === local?.index,
          },
        ]
      : [],
  );
}

function owns(entry: Entry | undefined, row: Release) {
  return (
    !!entry &&
    entry.busy === row.busy &&
    entry.startedAt === row.startedAt &&
    entry.context.sessionID === row.sessionID &&
    entry.context.messageID === row.messageID &&
    entry.context.id === row.callID &&
    entry.input.effects[row.index]?.type === "deploy" &&
    entry.input.effects[row.index].target === row.target &&
    (entry.local?.index === row.index) === row.local
  );
}

export function interrupted(reason: NonNullable<Row["reason"]>): Change {
  return { state: reason === "refs" ? "stale" : "interrupted", reason };
}

function transition(row: Release, change: Change): Release {
  const { formID: _, reason: __, ...before } = row;
  return { ...before, ...change, updatedAt: Math.max(Date.now(), row.updatedAt) };
}

function outcome(observed: Release["observed"]): Change {
  if (observed === "hold") return { state: "held", observed };
  if (observed === "changes") return { state: "changes", observed };
  if (observed === "approved") return { state: "answered", observed };
  return interrupted("unknown");
}

function reconcile(file: string, rows: Release[]) {
  let dirty = false;
  const next = rows.map((row) => {
    if (!active(row)) return row;
    const entry = offers.get(row.sessionID);
    if (entry?.file === file && owns(entry, row) && (row.state !== "review" || entry.form?.id === row.formID))
      return row;
    dirty = true;
    return transition(row, interrupted(row.state === "landing" || row.state === "answered" ? "unknown" : "reload"));
  });
  return dirty ? next : rows;
}

function verify(store: Store, data: unknown) {
  const rows = decode(data);
  if (
    store.committed &&
    decode(store.committed).some((prior) => active(prior) && !rows.some((row) => isDeepStrictEqual(prior, row)))
  )
    throw new Error("Publish lost an active registration.");
  return rows;
}

function writer(file: string, storage: Plugin.Context["storage"], changed: Effect.Effect<void>) {
  const store: Store = stores.get(file) ?? { lock: Semaphore.makeUnsafe(1) };
  stores.set(file, store);
  const read = (load: boolean) =>
    Effect.gen(function* () {
      const value = yield* storage.get(key);
      if (Array.isArray(value)) return { data: value, missing: false, empty: false };
      if (value !== undefined || store.unavailable) throw new Error("Publish release ledger unavailable.");
      if (store.committed) return { data: store.committed, missing: true, empty: false };
      if (!load || (yield* storage.get(initialized)) !== undefined) throw new Error("Publish release ledger missing.");
      return { data: [], missing: true, empty: true };
    });

  const save = (snapshot: Schema.Json[], empty: boolean) =>
    Effect.gen(function* () {
      yield* storage.set(key, snapshot);
      if (!isDeepStrictEqual(yield* storage.get(key), snapshot))
        throw new Error("Publish release write not confirmed.");
      if (empty) yield* storage.set(initialized, true);
      store.committed = snapshot;
      store.unavailable = false;
      yield* changed;
    }).pipe(
      Effect.onError(() =>
        Effect.sync(() => {
          store.unavailable = true;
        }),
      ),
    );

  const edit = (change: (rows: Release[]) => Release[], location?: Plugin.Context["location"]) =>
    Effect.gen(function* () {
      const { data, missing, empty } = yield* read(!!location);
      const rows = verify(store, data);
      const kept = rows.filter(retained);
      const loaded = location ? backfill(file, kept, empty ? undefined : location) : kept;
      const next = change(reconcile(file, loaded));
      if (missing || next !== kept || rows.length !== kept.length || store.unavailable)
        yield* save([...next, ...data.filter((row) => !readable(row))], empty);
      else store.committed = data;
      const first = next.find(ordered);
      if (first?.state !== "queued") return;
      const entry = offers.get(first.sessionID);
      if (entry && owns(entry, first)) Deferred.doneUnsafe(entry.ready, Effect.void);
    }).pipe((write) => store.lock.withPermit(write), Effect.uninterruptible);

  const list = () =>
    storage.get(key).pipe(
      Effect.map((value) => {
        if (!store.committed || store.unavailable) throw new Error("Publish release ledger unavailable.");
        const now = Date.now();
        return project(
          file,
          verify(store, value).filter((row) => retained(row) && row.updatedAt <= now),
        );
      }),
      (snapshot) => store.lock.withPermit(snapshot),
    );
  return { edit, list };
}

export function ledger(file: string, ctx: Plugin.Context, changed: Effect.Effect<void>) {
  const { edit, list } = writer(file, ctx.storage, changed);
  const load = () => edit((rows) => rows, ctx.location);

  const register = (entry: Entry) => {
    const {
      context: { sessionID, messageID, id: callID },
      busy,
      startedAt,
      input,
    } = entry;
    const added = create({ sessionID, messageID, callID, busy, startedAt, input }, { state: "registering" });
    if (!added.length) return Effect.void;
    return edit((rows) => {
      if (
        !added.every(readable) ||
        rows.some(
          (row) =>
            row.sessionID === sessionID && (active(row) || (row.messageID === messageID && row.callID === callID)),
        )
      )
        throw new Error("Conflicting Publish registration.");
      return rows.concat(added);
    });
  };

  const update = (entry: Entry, change: Change | ((row: Release) => Change)) => {
    if (!entry.input.effects.some(({ type }) => type === "deploy")) return Effect.void;
    return edit((rows) => {
      const moving = typeof change !== "function" && change.state === "queued";
      const pending = rows.filter((row) => active(row) && owns(entry, row));
      if (!pending.length) {
        if (typeof change !== "function" && change.reason) return rows;
        throw new Error("Missing active Publish registration.");
      }
      const after = (row: Release) => transition(row, typeof change === "function" ? change(row) : change);
      if (moving && pending.every((row) => row.state === "queued")) return rows;
      if (moving) return rows.filter((row) => !pending.includes(row)).concat(pending.map(after));
      return rows.map((row) => (pending.includes(row) ? after(row) : row));
    });
  };

  const observed = (entry: Entry, decisions: Decision[]) =>
    update(entry, ({ index }) => ({ state: "settling", observed: decisions[index].kind }));

  const delivered = (entry: Entry, decisions: Decision[], reason?: Row["reason"]) =>
    update(entry, (row) => {
      if (row.state === "landing") return row;
      return row.local && reason ? interrupted(reason) : outcome(decisions[row.index].kind);
    });

  const concluded = (entry: Entry, result: Change) =>
    update(entry, (row) => (row.local ? result : outcome(entry.delivered ? row.observed : undefined)));
  return { load, register, update, observed, delivered, concluded, list };
}

const ancestry = `
  WITH RECURSIVE tree(id, parent, fork, title) AS (
    SELECT id, parent_id, fork_session_id, title FROM session_v2 WHERE id IN (SELECT value FROM json_each(?1))
    UNION SELECT s.id, s.parent_id, s.fork_session_id, s.title FROM session_v2 s JOIN tree ON s.id IN (tree.parent, tree.fork)
  ) SELECT * FROM tree`;

function visible(file: string, rows: Release[]) {
  const owners = JSON.stringify(rows.map((row) => row.sessionID));
  const links = opened(file, (db) => db.query<Link, [string]>(ancestry).all(owners));
  const hidden = conceal(links);
  const safe = new Map<string, string>();
  let count;
  do {
    count = safe.size;
    for (const { id, title, parent, fork } of links) {
      if (
        safe.has(id) ||
        hidden.has(id) ||
        (parent !== null && !safe.has(parent)) ||
        (fork !== null && !safe.has(fork))
      )
        continue;
      let name = "";
      for (const char of (title ?? "")
        .toWellFormed()
        .replaceAll(/\p{Cc}/gu, " ")
        .trim()) {
        if (Buffer.byteLength(name + char) > 200) break;
        name += char;
      }
      safe.set(id, name || id);
    }
  } while (safe.size !== count);
  return safe;
}

function phase(row: Release) {
  if (row.state !== "review") return row.state;
  const entry = offers.get(row.sessionID);
  if (!entry || !owns(entry, row) || entry.form?.id !== row.formID) return "opening";
  if (Deferred.isDoneUnsafe(entry.signal)) return "settling";
  return entry.confirmed && valid(entry) ? "review" : "opening";
}

function project(file: string, rows: Release[]) {
  const titles = visible(file, rows);
  const holder = rows.find((row) => ordered(row) && row.state !== "queued");
  const recent = rows
    .filter((row) => !ordered(row))
    .toSorted((a, b) => Number(active(b)) - Number(active(a)) || b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
  const releases: Row[] = [];
  let size = Buffer.byteLength(JSON.stringify({ releases, omitted: rows.length }));
  let omitted = 0;
  for (const item of [...rows.filter(ordered), ...recent]) {
    const { id, sessionID, target, local, startedAt, updatedAt, reason, formID } = item;
    const title = titles.get(sessionID);
    if (!title) continue;
    const state = phase(item);
    const row: Row = {
      id,
      sessionID,
      title,
      target,
      local,
      startedAt,
      updatedAt,
      state,
      ...(reason && { reason }),
      ...(state === "review" && { formID }),
      ...(state === "queued" &&
        local &&
        holder &&
        releases.some((r) => r.id === holder.id) && { blockedBy: holder.id }),
    };
    const bytes = Buffer.byteLength(JSON.stringify(row).replaceAll(/[<>&\u2028\u2029]/gu, "xxxxxx")) + 1;
    if (omitted || releases.length >= 64 || size + bytes > 64 * 1024) {
      omitted++;
      continue;
    }
    size += bytes;
    releases.push(row);
  }
  return { releases, omitted };
}

const completed = `
  SELECT p.value AS part FROM session_message m, json_each(${content("m")}) p
  WHERE m.session_id = ?1 AND m.id = ?2 AND m.type = 'assistant' AND m.data ->> '$.agent' = 'collab'
    AND p.value ->> '$.id' = ?3
    AND NOT EXISTS (SELECT 1 FROM session_part t WHERE t.message_id = m.id AND t.session_id IS NOT m.session_id)
  LIMIT 2`;

function sentence(row: Release, part: string) {
  const call = JSON.parse(part);
  const input = Option.getOrUndefined(strict(call.state?.input));
  if (!input || !matches(row.callID, input, call)) return;
  const effect = input.effects[row.index];
  if (
    effect?.type !== "deploy" ||
    effect.target !== row.target ||
    (candidate(input)?.index === row.index) !== row.local
  )
    return;
  const { lead } = deployBrief(effect.target, effect.body);
  const text = /^[\p{L}\p{N}][\p{L}\p{N}\p{M} ,'’()+&–—-]*[.!?](?= |$)/u.exec(lead)?.[0];
  if (!text || Buffer.byteLength(text) > 200 || /^(?:details|master|revision)\b|\b[a-f0-9]{7,}\b/iu.test(text)) return;
  return text;
}

function same(row: Release, view: Row) {
  return (
    row.sessionID === view.sessionID &&
    row.target === view.target &&
    row.local === view.local &&
    row.state === view.state &&
    row.reason === view.reason &&
    row.startedAt === view.startedAt &&
    row.updatedAt === view.updatedAt
  );
}

const identity = (row: Release) => JSON.stringify([row.sessionID, row.messageID, row.callID, row.index]);

export function summaries(file: string, releases: readonly Row[]) {
  const store = stores.get(file);
  if (!store?.committed || store.unavailable || releases.length > 64) return [];
  const now = Date.now();
  const rows = decode(store.committed);
  const calls = Map.groupBy(rows, identity);
  const byID = new Map(rows.map((row) => [row.id, row]));
  const final: Release[] = [];
  for (const [id, views] of Map.groupBy(releases, (view) => view.id)) {
    const row = byID.get(id);
    if (!row || views.length !== 1 || !same(row, views[0]) || calls.get(identity(row))?.length !== 1) continue;
    if (!active(row) && row.updatedAt >= now - week && row.updatedAt <= now) final.push(row);
  }
  if (!final.length) return [];
  const titles = visible(file, final);
  return opened(file, (db) => {
    const query = db.query<{ part: string }, [string, string, string]>(completed);
    const changes = [];
    for (const row of final) {
      if (!titles.has(row.sessionID)) continue;
      try {
        const parts = query.all(row.sessionID, row.messageID, row.callID);
        const summary = parts.length === 1 && sentence(row, parts[0].part);
        if (summary) changes.push({ release_id: row.id, session_id: row.sessionID, summary });
      } catch {
        continue;
      }
    }
    return changes;
  });
}
