import type { Database } from "bun:sqlite";
import { screen } from "../sessions/inventory.ts";
import { activity } from "../sessions/query.ts";
import { serial } from "../sessions/writes.ts";
import { halted } from "../sessions/hold.ts";
import type { clearOfCards } from "./admission.ts";
import { control } from "./control.ts";
import { levels, routine } from "./mail.ts";
import { exact, located, type Outcome, type Receipt, type Receipts, type Recovery, urgent } from "./receipts.ts";
import type { Load, Loaded, Refusal } from "./rpc.ts";
import { locate, place } from "./store.ts";
import { rest, type Rest, starts } from "./timing.ts";
import { incarnation, message, type Message, waking } from "./transcript.ts";
import { brakes, type Gate, spend, workWait, woken } from "./verdicts.ts";

export type Location = { directory: string; workspaceID?: string | null };
type Desk = {
  forms(id: string): Promise<readonly { metadata?: Readonly<Record<string, unknown>> }[]>;
  permissions(root: string): Promise<readonly unknown[]>;
  ready?(id: string): void;
};
type Target = { sessionID: string; location: Location };
type Admission = Target & { receipt: string; route: Receipt["route"]; generation: number | null; urgent: boolean };
type Guard = "clear" | "review" | "registering" | "open" | "settling" | "grant" | "terminal" | "unknown";
type Wake = Message & { sessionID: string; id: string; delivery: "queue" | "steer"; resume: true };
export type Host = {
  cold(target: Target): Promise<boolean> | boolean | undefined;
  clearOfCards: typeof clearOfCards;
  guard(target: Target, owned: boolean): Guard;
  authorize(input: Admission, db: Database, row: Receipt): boolean | undefined;
  reserve(input: Admission): (() => void) | undefined;
  synthetic(wake: Wake): Promise<unknown>;
  outcome: Outcome;
  publishing?(root: string, through: number, messages: Message[]): void;
  changed?(): void;
};
type Step = {
  sessionID: string;
  first: boolean;
  messages: { text: string; description?: string; metadata?: Record<string, unknown> }[];
};
type Plan = { row: Receipt; original?: string; phase?: number };
type Drain = { events: Set<string>; done: Promise<void>; recovery: Recovery };
type Cold = { at: string; id: string };

declare global {
  var mailDesks: Map<string, Set<Desk>> | undefined;
  var mailDrains: Map<string, Drain> | undefined;
  var mailSignals: Set<string> | undefined;
  var mailCold: Map<string, Cold> | undefined;
}

const desks = (globalThis.mailDesks ??= new Map<string, Set<Desk>>());
const drains = (globalThis.mailDrains ??= new Map());
const signals = (globalThis.mailSignals ??= new Set());
const cold = (globalThis.mailCold ??= new Map<string, Cold>());
const started = incarnation(process.pid);
const key = (box: Receipts, location: Location) => JSON.stringify([box.host, location.directory, location.workspaceID]);
const queue = (box: Receipts, id: string) => JSON.stringify(["mail", box.host, id]);

export function register(box: Receipts, location: Location, desk: Desk) {
  const at = key(box, location);
  const owners = desks.get(at) ?? new Set<Desk>();
  owners.add(desk);
  desks.set(at, owners);
  if (owners.size === 1) {
    for (const [name, pending] of cold) {
      if (pending.at !== at) continue;
      cold.delete(name);
      queueMicrotask(() => desk.ready?.(pending.id));
    }
  }
  return () => {
    if (owners.delete(desk) && !owners.size) desks.delete(at);
  };
}

function owner(box: Receipts, location: Location) {
  const owners = desks.get(key(box, location));
  return owners?.size === 1 ? owners.values().next().value : undefined;
}

function warming(box: Receipts, { location, sessionID }: Target) {
  const at = key(box, location);
  if (!desks.has(at)) {
    cold.set(queue(box, sessionID), { at, id: sessionID });
    if (cold.size > 128) cold.delete(cold.keys().next().value!);
  }
  return owner(box, location);
}

function deskFor(box: Receipts, id: string) {
  const location = place(id, box.host);
  return location && owner(box, location);
}

const handoff = `
  WITH recent AS MATERIALIZED (
    SELECT id, data FROM session_message WHERE session_id=?1 AND type='assistant'
    AND seq > max(coalesce((SELECT max(seq) FROM session_message WHERE session_id = ?1 AND type='idle'),-1),
      coalesce((SELECT max(seq) FROM session_message WHERE session_id = ?1 AND type='user'
        AND id NOT GLOB 'msg_aut_*' AND json_type(data, '$.metadata.automation') IS NULL
        AND data ->> '$.metadata.source' IS NOT 'automation'),-1))
    ORDER BY seq DESC LIMIT 513),
  parts AS (
    SELECT p.data AS item FROM recent r CROSS JOIN session_part p ON p.session_id=?1 AND p.message_id=r.id
    WHERE p.type='tool' AND (instr(p.data,'"handoff"') OR instr(p.data,'"question"'))
    UNION ALL
    SELECT p.value FROM recent r, json_each(r.data,'$.content') p
    WHERE instr(r.data,'"handoff"') OR instr(r.data,'"question"'))
  SELECT 1 WHERE (SELECT count(*) FROM recent)>512
  UNION ALL SELECT 1 FROM parts
  WHERE item ->> '$.type' = 'tool' AND item ->> '$.state.status' = 'completed'
    AND (item ->> '$.name' = 'question' OR item ->> '$.state.metadata.handoff' IN ('workflow','publish','done','park'))
  LIMIT 1`;

// Nothing starts a turn for these, so mail may wake the session and bring them along.
// A job notice counts once the doorbell is quiet; context sent ahead of a prompt has no job ID and still blocks.
export const passive = `type='synthetic' AND delivery='steer' AND wake_on_restart=0 AND
  CASE payload ->> '$.metadata.source'
    WHEN 'done' THEN payload ->> '$.metadata.state' IN ('withdrawn','closed','research','archived')
    WHEN 'park' THEN payload ->> '$.metadata.state' IN ('confirmed','declined','dismissed','blocked')
    WHEN 'question' THEN payload ->> '$.metadata.state' IN ('dismissed','closed','reopened')
    WHEN 'workflow' THEN payload ->> '$.metadata.state' IN ('dismissed','delayed','withdrawn','interrupted','recheck','revise')
    WHEN 'publish' THEN payload ->> '$.metadata.state' IN ('rejected','withdrawn')
      OR (payload ->> '$.metadata.state'='answered' AND json_array_length(payload,'$.metadata.decisions')>0
        AND NOT EXISTS (SELECT 1 FROM json_each(payload,'$.metadata.decisions') WHERE value IS NOT 'hold'))
    ELSE json_type(payload,'$.metadata.jobID') IS NOT NULL AND NOT s.doorbell
  END`;

const projection = `
  SELECT directory, workspace_id AS workspaceID, metadata,
    EXISTS (SELECT 1 FROM session_inbox WHERE session_id = ?1 AND type = 'user') AS user,
    EXISTS (SELECT 1 FROM session_inbox WHERE session_id = ?1 AND type = 'user' AND json_type(payload, '$.metadata.automation') IS NULL
      AND json_type(payload, '$.metadata.sessionOrigin') IS NULL) AS human,
    EXISTS (SELECT 1 FROM session_inbox WHERE session_id = ?1 AND type <> 'user' AND (${passive}) IS NOT TRUE) AS other,
    EXISTS (SELECT 1 FROM session_inbox WHERE session_id = ?1 AND type = 'synthetic') AS notes,
    time_suspended IS NOT NULL AS claimed,
    iif(metadata ->> '$.parkWake.by' = s.id, metadata ->> '$.parkWake.at', NULL) AS owed,
    time_idle IS NULL AND time_busy IS NULL OR idle_outcome = 'succeeded' AS settled,
    coalesce((SELECT max(seq) FROM session_message WHERE session_id=?1),-1) AS floor,
    coalesce((SELECT seq FROM event_sequence WHERE aggregate_id=?1),-1) AS through,
    coalesce((SELECT max(seq) FROM session_message WHERE session_id=?1 AND type='assistant'),-1) AS assistant,
    (SELECT type='assistant' AND data ->> '$.finish'='stop' FROM session_message
      WHERE session_id=?1 AND type IN ('user','synthetic','assistant') ORDER BY seq DESC LIMIT 1) IS 1 AS replied
`;
const state = `${projection}
  FROM session_v2 s WHERE id = ?1 AND (${activity("s").busy}) = ?2 AND revert IS NULL AND time_compacting IS NULL
    AND json_type(metadata, '$.parkAsk') IS NULL AND json_type(metadata, '$.automation') IS NULL`;
type State = Location & {
  metadata: string | null;
  user: number;
  human: number;
  other: number;
  notes: number;
  claimed: number;
  owed: number | null;
  settled: number | null;
  floor: number;
  through: number;
  assistant: number;
  replied: number;
};

const releasing = ({ owed }: State) => owed !== null && Date.now() - owed < 60_000;

function boundary(db: Database, target: Target, step: boolean) {
  const here = db.query<State, [string, number]>(state).get(target.sessionID, Number(step));
  if (!here || !located(here) || halted(db, target.sessionID)) return;
  if (!step && (here.claimed || releasing(here) || !here.settled || here.other)) return;
  if (db.query(handoff).get(target.sessionID)) return;
  return here;
}

const priority = ({ row }: Plan) => (exact(row) ? -1 : levels.indexOf(row.mail.level));

const context = `
  SELECT id FROM session_message WHERE session_id=?1 AND type='synthetic' AND seq>?2 AND seq>=coalesce((
    SELECT iif(c.data ->> '$.metadata.keepID' IS NULL, c.seq, kept.seq) FROM session_message c
    LEFT JOIN session_message kept ON kept.session_id=c.session_id AND kept.id=c.data ->> '$.metadata.keepID'
    WHERE c.session_id=?1 AND c.type='compaction' AND c.data ->> '$.status'='completed' ORDER BY c.seq DESC LIMIT 1
  ), 0)`;
const limit = { letters: 12, characters: 24_000 };

function batch(plans: Plan[], shown: Receipt[]) {
  const fresh = plans.filter((plan) => !plan.original).slice(0, Math.max(0, limit.letters - shown.length));
  let room = limit.characters - shown.reduce((sum, { mail }) => sum + mail.body.length, 0);
  const end = fresh.findIndex(({ row }) => (room -= row.mail.body.length) < 0);
  return [...plans.filter((plan) => plan.original), ...(end < 0 ? fresh : fresh.slice(0, end))];
}

async function clear(desk: Desk, sessionID: string) {
  const [forms, permissions] = await Promise.all([desk.forms(sessionID), desk.permissions(sessionID)]);
  if (permissions.length || forms.some(({ metadata }) => metadata?.kind !== "workflow" && metadata?.kind !== "publish"))
    return;
  return forms.length ? "review" : "clear";
}

const descendants = `
  WITH RECURSIVE tree(id) AS (
    SELECT ?1 UNION SELECT s.id FROM session_v2 s JOIN tree ON s.parent_id=tree.id
  )
  SELECT id, directory, workspace_id AS workspaceID FROM session_v2 WHERE id IN tree AND id<>?1`;

function children(db: Database, box: Receipts, sessionID: string) {
  const loaded = new Map<string, Desk>();
  for (const child of db.query<Location & { id: string }, [string]>(descendants).iterate(sessionID)) {
    const desk = owner(box, child);
    if (desk) loaded.set(child.id, desk);
    else if (desks.has(key(box, child))) return;
  }
  return loaded;
}

async function clearTree({ box }: Consumer, sessionID: string, desk: Desk) {
  try {
    if (deskFor(box, sessionID) !== desk) return;
    const loaded = box.snapshot((db) => children(db, box, sessionID));
    if (!loaded) return;
    const checks = [clear(desk, sessionID)];
    for (const [id, child] of loaded) checks.push(clear(child, id));
    if ((await Promise.all(checks)).every((state) => state === "clear")) return loaded;
  } catch {
    return;
  }
}

type Stance = { step: boolean; opening: boolean; held: boolean; judged: boolean; user: number; idle: Rest };

function select(row: Receipt, { step, opening, held, judged, user, idle }: Stance): Plan | undefined {
  if (held && row.route !== "completion" && !judged) return;
  if (step && row.status === "delivered" && row.unseen && !row.repeat) {
    if (row.route === "completion" && row.hostID !== row.mail.id) return;
    return { row, original: row.hostID! };
  }
  if (row.status !== "pending") return;
  if (step) return row.route !== "completion" && (opening || urgent(row)) ? { row } : undefined;
  if (exact(row)) return { row };
  if (user) return;
  if (!held && starts(row.mail, idle)) return { row };
  if (judged) return { row, phase: idle.phase };
}

function claim(box: Receipts, plan: Plan, floor: number, wake?: string) {
  const { row, original } = plan;
  box.db.run("INSERT OR IGNORE INTO audit(host,root,through) VALUES(?,?,?)", [box.host, row.mail.to, floor]);
  const attempt = wake ?? crypto.randomUUID();
  const result = original
    ? box.db.run("UPDATE receipt SET repeat=? WHERE seq=? AND status='delivered' AND repeat IS NULL", [
        attempt,
        row.seq,
      ])
    : box.db.run(
        "UPDATE receipt SET status=?, mode=?, attempt=?, floor=?,claimant=?, started=? WHERE seq=? AND status='pending'",
        [wake ? "waking" : "step", wake ? "wake" : "step", attempt, floor, process.pid, started, row.seq],
      );
  if (!result.changes) throw new Error("mail: claim no longer current");
  return message(row, attempt, original);
}

function claimWake(
  box: Receipts,
  { row, here }: { row: Receipt; here: State },
  attempt: string,
  input: Pick<Admission, "sessionID" | "receipt">,
): Wake {
  return {
    ...claim(box, { row }, here.floor, attempt),
    sessionID: input.sessionID,
    id: input.receipt,
    delivery: here.notes && !here.user ? "steer" : "queue",
    resume: true,
  };
}

const loading = `${projection}, (${activity("s").busy}) OR time_compacting IS NOT NULL AS busy,
  revert IS NOT NULL AS reverting, json_type(metadata, '$.automation') IS NOT NULL AS automation
  FROM session_v2 s WHERE id = ?1`;
const refused = (reason: Refusal): Loaded => ({ result: "refused", reason });

function loadGuard(db: Database, host: Host, here: State, row: Receipt): Refusal | undefined {
  const sessionID = row.mail.to;
  const metadata: Record<string, unknown> = JSON.parse(here.metadata ?? "{}");
  const guard = host.guard({ sessionID, location: here }, true);
  const waiting = workWait(sessionID, metadata);
  if (metadata.park !== undefined && !waiting) return "mail_held";
  if (guard === "unknown") return "mail_unready";
  if (guard !== "clear" || metadata.parkAsk !== undefined || db.query(handoff).get(sessionID)) return "mail_decision";
  if (waiting && row.route === "notice") return "mail_notice";
}

export class Consumer implements Gate {
  private after = "";
  constructor(
    readonly box: Receipts,
    readonly host: Host,
  ) {}

  load(input: Load, location: Location): Promise<Loaded> {
    const { box, host } = this;
    const { sessionID, receipt, notAfter } = input;
    let committed: Loaded | undefined;
    return serial(queue(box, sessionID), async (): Promise<Loaded> => {
      const plan = box.snapshot((db) => this.loadPlan(db, input, location));
      if (typeof plan === "string") return refused(plan);
      const { desk, row } = plan;
      if (!(await clearTree(this, sessionID, desk))) return refused("mail_decision");
      const release = host.reserve({
        sessionID,
        receipt,
        location,
        route: row.route,
        generation: row.generation,
        urgent: false,
      });
      if (!release) return refused("mail_decision");
      try {
        const loaded = await clearTree(this, sessionID, desk);
        if (!loaded) return refused("mail_decision");
        const attempt = crypto.randomUUID();
        const wake = box.atomic((db) => {
          const next = this.loadPlan(db, input, location);
          if (typeof next === "string") return next;
          if (next.desk !== desk) return "mail_unready";
          if (!host.clearOfCards(db, sessionID, "tree")) return "mail_decision";
          const current = children(db, box, sessionID);
          if (!current) return "mail_decision";
          for (const [id, child] of current) if (loaded.get(id) !== child) return "mail_decision";
          box.reconcile(db, [next.row]);
          if (next.row.status !== "pending") return "mail_uncertain";
          if (Date.now() >= notAfter) return "mail_expired";
          return claimWake(box, next, attempt, input);
        });
        if (typeof wake === "string") return refused(wake);
        committed = { result: "unknown" };
        waking.add(attempt);
        try {
          await host.synthetic(wake);
        } finally {
          committed = this.settle(wake, attempt);
        }
        return committed;
      } finally {
        release();
      }
    }).catch(() => committed ?? refused("mail_unready"));
  }

  private loadPlan(db: Database, input: Load, location: Location) {
    const { box, host } = this;
    const { sessionID, notAfter } = input;
    if (Date.now() >= notAfter) return "mail_expired";
    const { roots, hidden } = screen(db);
    if (!roots.has(sessionID)) return "mail_gone";
    const here = db
      .query<State & { busy: number; reverting: number; automation: number }, [string]>(loading)
      .get(sessionID);
    if (!here || here.automation) return "mail_gone";
    const row = box.loadable(input, hidden);
    if (typeof row === "string") return row;
    const desk = owner(box, here);
    if (!desk || !located(here) || key(box, here) !== key(box, location)) return "mail_unready";
    if (halted(db, sessionID)) return "mail_held";
    if (here.busy || here.claimed || releasing(here) || here.other || here.user) return "mail_busy";
    if (here.reverting || !here.settled) return "mail_unsettled";
    return loadGuard(db, host, here, row) ?? { row, here, desk };
  }

  quiet(db: Database, sessionID: string, parked: boolean) {
    const { box, host } = this;
    if (!parked) {
      const location = locate(db, sessionID);
      const plans = location && this.plans(db, { sessionID, location }, owner(box, location));
      if (plans?.guard !== "clear" || plans.here.user || plans.candidates.length) return false;
    }
    return host.clearOfCards(db, sessionID, "check");
  }

  async free(sessionID: string) {
    const { box } = this;
    const location = place(sessionID, box.host);
    const desk = location && owner(box, location);
    if (desk) return (await clear(desk, sessionID)) === "clear";
    return !!location && !desks.has(key(box, location));
  }

  step(event: Step, location: Location): Promise<void | { error: unknown }> {
    return serial(queue(this.box, event.sessionID), async () => {
      if (!this.box.ready(event.sessionID)) return;
      if (this.box.recover(event.sessionID, this.host.outcome, true)) this.host.changed?.();
      await this.drain({ sessionID: event.sessionID, location }, event);
    }).catch((error: unknown) => ({ error }));
  }

  signal(sessionID: string, eventID?: string, reason?: "synthetic" | "sweep") {
    const name = queue(this.box, sessionID);
    const current = drains.get(name);
    const id = eventID && JSON.stringify([name, eventID]);
    if (id && signals.has(id)) return current?.done ?? Promise.resolve();
    if (current) {
      if (id) current.events.add(id);
      current.recovery.inspect ||= reason === "synthetic";
      current.recovery.sweep ||= reason === "sweep";
      return current.done;
    }
    const events = new Set(id ? [id] : []);
    const recovery = { inspect: reason === "synthetic", sweep: reason === "sweep" };
    const done = serial(name, async () => {
      drains.delete(name);
      if (this.box.recover(sessionID, this.host.outcome, false, recovery)) this.host.changed?.();
      const location = this.box.wakes(sessionID) && place(sessionID, this.box.host);
      if (location) await this.drain({ sessionID, location });
      for (const event of events) {
        signals.add(event);
        if (signals.size > 1024) signals.delete(signals.values().next().value!);
      }
    });
    drains.set(name, { events, done, recovery });
    return done;
  }

  async sweep() {
    const { roots, after } = this.box.targets(this.after);
    this.after = after;
    const results = await Promise.allSettled(roots.map((id) => this.signal(id, undefined, "sweep")));
    const failure = results.find((result) => result.status === "rejected");
    if (failure) throw failure.reason;
  }

  private plans(db: Database, target: Target, desk: Desk | undefined, event?: Step, review = false) {
    const { box, host } = this;
    const { sessionID, location } = target;
    const step = !!event;
    const here = boundary(db, target, step);
    if (!here || key(box, here) !== key(box, location) || owner(box, here) !== desk) return;
    const metadata: Record<string, unknown> = JSON.parse(here.metadata ?? "{}");
    const guard = host.guard(target, desk !== undefined);
    if (guard !== "clear" && guard !== "review") return;
    const opening = !!event?.first || (!!here.replied && !!(here.user || here.notes));
    const idle = rest(db, sessionID);
    box.detach(sessionID, idle.park?.at);
    const rows = box.incoming(sessionID, step ? here.assistant : Number.MAX_SAFE_INTEGER);
    if (!rows.length) return;
    if (!step && rows.some((row) => row.status === "waking" || row.status === "queued")) return;
    const { roots, hidden } = screen(db, new Set([sessionID, ...rows.map(({ mail }) => mail.from)]));
    if (!roots.has(sessionID)) return;
    const waiting = workWait(sessionID, metadata);
    let open: boolean | undefined;
    const allowed = ({ mail }: Receipt) =>
      step || !routine(mail) || (open ??= !brakes(box)(sessionID, mail) && host.clearOfCards(db, sessionID, "check"));
    const held = idle.held && !(step && opening && here.human);
    box.reconcile(
      db,
      rows.filter((row) => row.status !== "pending"),
      host.outcome,
    );
    const candidates = rows.flatMap((row): Plan[] => {
      if (hidden.has(row.mail.from) || (waiting && row.route === "notice")) return [];
      if ((review || guard === "review") && !urgent(row)) return [];
      const judged = woken(box, row.mail.id, idle.phase) && allowed(row);
      const plan = select(row, { step, opening, held, judged, user: here.user, idle });
      if (!plan) return [];
      if (exact(row) && (!plan.original || held || row.route === "request")) {
        if (!control(db, box, row, roots.has(row.mail.from))) return [];
        if (step && !this.admit(db, target, row)) return [];
      }
      return [plan];
    });
    const present = new Set(
      db
        .query<{ id: string }, [string, number]>(context)
        .all(sessionID, here.assistant)
        .map(({ id }) => id),
    );
    const repeated = new Set(candidates.filter((plan) => plan.original).map((plan) => plan.row));
    const shown = rows.filter((row) => {
      if (row.status === "delivered") return repeated.has(row) || present.has((row.repeatID ?? row.hostID)!);
      return row.status !== "pending" && row.status !== "ambiguous";
    });
    return { here, guard, shown, candidates: candidates.toSorted((a, b) => priority(a) - priority(b)) };
  }

  private admit(db: Database, target: Target, row: Receipt) {
    const input = {
      ...target,
      receipt: row.mail.id,
      route: row.route,
      generation: row.generation,
      urgent: urgent(row),
    };
    if (!exact(row) || this.host.authorize(input, db, row) === true) return input;
  }

  private choose(target: Target, desk: Desk | undefined) {
    return this.box.atomic((db) => {
      const plans = this.plans(db, target, desk);
      for (const { row } of plans?.candidates ?? []) {
        this.box.reconcile(db, [row]);
        if (row.status !== "pending") continue;
        const input = this.admit(db, target, row);
        if (input) return input;
      }
    });
  }

  private async drain(target: Target, step?: Step) {
    const { box, host } = this;
    const { sessionID, location } = target;
    let desk = owner(box, location);
    if (!desk) {
      if (step || desks.has(key(box, location)) || !this.choose(target, desk)) return;
      if (!(await host.cold(target))) return;
      desk = warming(box, target);
    }
    const state = desk && (await clear(desk, sessionID));
    if (!desk || !state) return;
    if (step) {
      const ready = box.atomic((db) => {
        const plans = this.plans(db, target, desk, step, state === "review");
        if (!plans) return;
        const messages = [];
        const chosen = batch(plans.candidates, plans.shown);
        box.reconcile(
          db,
          chosen.filter((plan) => !plan.original).map((plan) => plan.row),
        );
        for (const plan of chosen) {
          if (plan.row.status === (plan.original ? "delivered" : "pending"))
            messages.push(claim(box, plan, plans.here.floor));
        }
        return { messages, through: Math.max(plans.here.through, plans.here.floor) };
      });
      if (ready?.messages.length) {
        host.publishing?.(sessionID, ready.through, ready.messages);
        step.messages.push(...ready.messages);
      }
      return;
    }
    const input = this.choose(target, desk);
    if (input) await this.wake(input, desk);
  }

  private async wake(input: Admission, desk: Desk) {
    const { box, host } = this;
    const { sessionID } = input;
    const release = host.reserve(input);
    if (typeof release !== "function") return;
    try {
      const state = await clear(desk, sessionID);
      if (!state || (state === "review" && !input.urgent)) return;
      const attempt = crypto.randomUUID();
      const wake = box.atomic((db): Wake | undefined => {
        if (!host.clearOfCards(db, sessionID)) return;
        const plans = this.plans(db, input, desk);
        const plan = plans?.candidates.find(({ row }) => row.mail.id === input.receipt);
        if (!plans || !plan || (exact(plan.row) && host.authorize(input, db, plan.row) !== true)) return;
        box.reconcile(db, [plan.row]);
        if (plan.row.status !== "pending") return;
        if (plan.phase !== undefined) spend(box, plan.row.mail.id, plan.phase);
        return claimWake(box, { row: plan.row, here: plans.here }, attempt, input);
      });
      if (!wake) return;
      waking.add(attempt);
      try {
        await host.synthetic(wake);
      } finally {
        this.settle(wake, attempt);
      }
    } finally {
      release();
    }
  }

  private settle(wake: Wake, attempt: string): Loaded {
    const { box, host } = this;
    waking.delete(attempt);
    const { changed, status } = box.atomic((db) => {
      const row = box.find(wake.id, db)!;
      return { changed: box.reconcile(db, [row], host.outcome), status: row.status };
    });
    if (changed) host.changed?.();
    return { result: status === "queued" || status === "delivered" ? "admitted" : "unknown" };
  }
}
