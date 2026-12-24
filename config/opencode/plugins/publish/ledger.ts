import type { Plugin } from "@opencode/plugin/effect";
import { Deferred, Effect, Schema, Semaphore } from "effect";
import { isDeepStrictEqual } from "node:util";
import { opened } from "../mail/store.ts";
import { conceal, type Link } from "../sessions/query.ts";
import { history, valid } from "./history.ts";
import { candidate, type Decision, type Input } from "./offer.ts";
import { type Entry, offers } from "./pending.ts";
import { active, Reason, type Row, State } from "./rpc.ts";
import { holding } from "./saved.ts";
import { shipping } from "./set.ts";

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
  index: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 7 })),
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
  return input.effects.flatMap((effect, index) =>
    effect.type === "deploy"
      ? [
          {
            ...identity,
            ...change,
            id: `rel_${crypto.randomUUID()}`,
            updatedAt: identity.startedAt,
            index,
            target: effect.target,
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
    entry.rows[row.index]?.item.kind === "deploy" &&
    entry.rows[row.index].item.target === row.target &&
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

const matches = ({ form, restored }: Entry, { formID }: Release) => (form ? form.id === formID : !!restored);

function reconcile(file: string, rows: Release[]) {
  let dirty = false;
  const next = rows.map((row) => {
    if (!active(row) || shipping(row.sessionID, row.callID)) return row;
    const entry = offers.get(row.sessionID);
    if (entry?.file === file && owns(entry, row) && (row.state !== "review" || matches(entry, row))) return row;
    const held = entry ? undefined : holding(file, row.sessionID);
    if (held === "foreign" || (held && row.state !== "landing" && row.state !== "answered")) return row;
    dirty = true;
    return transition(row, interrupted(row.state === "landing" || row.state === "answered" ? "unknown" : "reload"));
  });
  return dirty ? next : rows;
}

function verify(store: Store, data: unknown) {
  const rows = decode(data);
  if (
    store.committed &&
    decode(store.committed).some(
      (prior) => active(prior) && offers.has(prior.sessionID) && !rows.some((row) => isDeepStrictEqual(prior, row)),
    )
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

  const restore = (entry: Entry, running: boolean) => {
    const { busy, startedAt, input, local } = entry;
    const { sessionID, messageID, id: callID } = entry.context;
    const state = running ? "registering" : local ? "queued" : "opening";
    const fresh = create({ sessionID, messageID, callID, busy, startedAt, input }, { state });
    if (!fresh.length) return Effect.void;
    const again = ({ observed: _, attempt: __, ...before }: Release) => transition(before, { state });
    return edit((rows) => {
      const mine = rows.filter((row) => owns(entry, row));
      if (mine.length !== fresh.length || !mine.every(active))
        return rows.filter((row) => !mine.includes(row)).concat(fresh);
      if (!running && mine.some((row) => row.state === "registering"))
        return rows.filter((row) => !mine.includes(row)).concat(mine.map(again));
      return rows.map((row) => (mine.includes(row) ? again(row) : row));
    });
  };

  const observed = (entry: Entry, decisions: Decision[]) =>
    update(entry, ({ index }) => ({ state: "settling", observed: decisions[index].kind }));

  const decided = (sessionID: string, callID: string, kinds: readonly Decision["kind"][]) =>
    edit((rows) =>
      rows.map((row) =>
        row.sessionID === sessionID && row.callID === callID && active(row) && row.state !== "landing"
          ? transition(row, outcome(kinds[row.index]))
          : row,
      ),
    );

  const mark = (sessionID: string, callID: string, index: number, change: Change) =>
    edit((rows) =>
      rows.map((row) =>
        row.sessionID === sessionID && row.callID === callID && row.index === index ? transition(row, change) : row,
      ),
    );
  return { load, register, restore, update, observed, decided, mark, list };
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
