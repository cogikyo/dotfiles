import type { Database } from "bun:sqlite";
import { screen } from "../sessions/inventory.ts";
import { parked } from "../sessions/park.ts";
import { activity } from "../sessions/query.ts";
import { tag } from "../sessions/tags.ts";
import { serial } from "../sessions/writes.ts";
import type { Forms } from "./advice.ts";
import { exact, located, type Outcome, type Receipt, type Receipts, root, saved } from "./receipts.ts";
import { place } from "./store.ts";
import { incarnation, message, type Message, waking } from "./transcript.ts";

export type Location = { directory: string; workspaceID?: string | null };
type Desk = {
  forms: Forms;
  permissions(root: string): Promise<readonly unknown[]>;
};
type Target = { sessionID: string; location: Location };
type Admission = Target & { receipt: string; route: Receipt["route"]; generation: number | null };
type Guard = "clear" | "registering" | "open" | "settling" | "grant" | "terminal" | "held" | "unknown";
type Wake = Message & { sessionID: string; id: string; delivery: "queue"; resume: true };
export type Host = {
  cold(location: Location): boolean | undefined;
  guard(target: Target): Guard;
  authorize(control: Admission): boolean | undefined;
  reserve(input: Admission): (() => void) | undefined;
  synthetic(wake: Wake): Promise<unknown>;
  outcome: Outcome;
  hints?(id: string): ((id: string, batch: Set<string>) => string | undefined) | undefined;
  changed?(): void;
};
type Step = {
  sessionID: string;
  messages: { text: string; description?: string; metadata?: Record<string, unknown> }[];
};
type Plan = { row: Receipt; original?: string };
type Drain = { events: Set<string>; done: Promise<void> };

declare global {
  var mailDesks: Map<string, Desk> | undefined;
  var mailDrains: Map<string, Drain> | undefined;
  var mailSignals: Set<string> | undefined;
}

const desks = (globalThis.mailDesks ??= new Map());
const drains = (globalThis.mailDrains ??= new Map());
const signals = (globalThis.mailSignals ??= new Set());
const started = incarnation(process.pid);
const key = (box: Receipts, location: Location) => JSON.stringify([box.host, location.directory, location.workspaceID]);
const queue = (box: Receipts, id: string) => JSON.stringify(["mail", box.host, id]);

export function register(box: Receipts, location: Location, desk: Desk) {
  const at = key(box, location);
  desks.set(at, desk);
  return () => {
    if (desks.get(at) === desk) desks.delete(at);
  };
}

export function deskFor(box: Receipts, id: string) {
  const location = place(id, box.host);
  return location && desks.get(key(box, location));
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
    SELECT p.data AS item FROM recent r JOIN session_part p ON p.message_id=r.id
    WHERE p.type='tool' AND (instr(p.data,'"handoff"') OR instr(p.data,'"question"'))
    UNION ALL
    SELECT p.value FROM recent r, json_each(r.data,'$.content') p
    WHERE instr(r.data,'"handoff"') OR instr(r.data,'"question"'))
  SELECT 1 WHERE (SELECT count(*) FROM recent)>512
  UNION ALL SELECT 1 FROM parts
  WHERE item ->> '$.type' = 'tool' AND item ->> '$.state.status' = 'completed'
    AND (item ->> '$.name' = 'question' OR item ->> '$.state.metadata.handoff' IN ('workflow','publish','done','park'))
  LIMIT 1`;

const state = `
  SELECT directory, workspace_id AS workspaceID, metadata,
    EXISTS (SELECT 1 FROM session_inbox WHERE session_id = ?1 AND type = 'user') AS user,
    EXISTS (SELECT 1 FROM session_inbox WHERE session_id = ?1 AND type <> 'user') AS other,
    ${activity("s").busy} AS busy, time_suspended IS NOT NULL AS claimed,
    time_idle IS NULL AND time_busy IS NULL OR idle_outcome = 'succeeded' AS settled,
    coalesce((SELECT max(seq) FROM session_message WHERE session_id=?1),-1) AS floor,
    coalesce((SELECT max(seq) FROM session_message WHERE session_id=?1 AND type='assistant'),-1) AS assistant
  FROM session_v2 s WHERE id = ?1 AND revert IS NULL AND time_compacting IS NULL
    AND json_type(metadata, '$.parkAsk') IS NULL AND json_type(metadata, '$.automation') IS NULL`;
type State = Location & {
  metadata: string | null;
  user: number;
  other: number;
  busy: number;
  claimed: number;
  settled: number | null;
  floor: number;
  assistant: number;
};

function boundary(db: Database, target: Target, step: boolean) {
  const here = db.query<State, [string]>(state).get(target.sessionID);
  if (!here || !located(here) || db.query(handoff).get(target.sessionID)) return;
  if (step ? !here.busy : here.busy || here.claimed || !here.settled || here.other) return;
  return here;
}

function control(db: Database, box: Receipts, row: Receipt) {
  const { mail, generation, condition } = row;
  if (row.route === "request") return saved(db, row);
  const owner = mail.to;
  const park = parked(root(db, owner).metadata);
  if (!park || park.at !== generation || park.wake.kind !== "blocked" || park.wake.condition !== condition)
    return false;
  const { on, request: id } = park.wake;
  if (!id || on !== mail.from || id !== mail.replyTo) return false;
  if (!condition || !box.issued(id, generation, condition)) return false;
  const request = box.correspondence(db, mail.from, owner, id).received[0];
  return request?.mail.kind === "info" && request.hostMessageID === id;
}

function blocker(db: Database, id: string, open: boolean) {
  const peer = db
    .query<{ title: string | null }, [string]>(`SELECT title FROM session_v2 WHERE id=? AND parent_id IS NULL
    AND time_archived IS NULL AND revert IS NULL AND json_type(metadata,'$.automation') IS NULL`)
    .get(id);
  const closure = tag(peer?.title ?? undefined)?.state;
  return peer && (open || closure === "closed" || closure === "research");
}

const rank = { request: 0, completion: 0, urgent: 1, reply: 2, ask: 3, info: 4, notice: 5 };
const priority = ({ row }: Plan) => (row.mail.urgent && !exact(row) ? rank.urgent : rank[row.route]);

function batch(plans: Plan[]) {
  const chosen: Plan[] = [];
  const oldest = plans.find((plan) => plan.original);
  let room = 12_000 - (oldest?.row.mail.body.length ?? 0);
  for (const plan of plans) {
    if (chosen.length === (oldest ? 3 : 4)) break;
    if (plan === oldest) continue;
    if (plan.row.mail.body.length > room) continue;
    room -= plan.row.mail.body.length;
    chosen.push(plan);
  }
  if (oldest) chosen.push(oldest);
  return chosen.toSorted((a, b) => priority(a) - priority(b) || a.row.seq - b.row.seq);
}

async function clear(desk: Desk, sessionID: string) {
  const [forms, permissions] = await Promise.all([desk.forms(sessionID), desk.permissions(sessionID)]);
  return forms.length === 0 && permissions.length === 0;
}

function select(row: Receipt, step: boolean, held: boolean, user: number): Plan | undefined {
  if (row.status !== "pending" || (held && row.route !== "completion")) return;
  if (exact(row) ? step : !step && (row.route === "info" || user)) return;
  return { row };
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
        "UPDATE receipt SET status=?, mode=?, attempt=?, floor=?,claimant=?, started=?,note=? WHERE seq=? AND status='pending'",
        [
          wake ? "waking" : "step",
          wake ? "wake" : "step",
          attempt,
          floor,
          wake ? process.pid : null,
          wake ? started : null,
          row.note,
          row.seq,
        ],
      );
  if (!result.changes) throw new Error("mail: claim no longer current");
  return message(row, attempt, original);
}

export class Consumer {
  private after = "";
  constructor(
    readonly box: Receipts,
    readonly host: Host,
  ) {}

  step(event: Step, location: Location): Promise<void | { error: unknown }> {
    return serial(queue(this.box, event.sessionID), async () => {
      if (!this.box.ready(event.sessionID)) return;
      if (this.box.recover(event.sessionID, this.host.outcome, true)) this.host.changed?.();
      await this.drain({ sessionID: event.sessionID, location }, event);
    }).catch((error: unknown) => ({ error }));
  }

  signal(sessionID: string, eventID?: string) {
    const name = queue(this.box, sessionID);
    const current = drains.get(name);
    const id = eventID && JSON.stringify([name, eventID]);
    if (id && signals.has(id)) return current?.done ?? Promise.resolve();
    if (current) {
      if (id) current.events.add(id);
      return current.done;
    }
    const events = new Set(id ? [id] : []);
    const done = serial(name, async () => {
      drains.delete(name);
      if (this.box.recover(sessionID, this.host.outcome)) this.host.changed?.();
      const location = this.box.active(sessionID) && place(sessionID, this.box.host);
      if (location) await this.drain({ sessionID, location });
      for (const event of events) {
        signals.add(event);
        if (signals.size > 1024) signals.delete(signals.values().next().value!);
      }
    });
    drains.set(name, { events, done });
    return done;
  }

  async sweep(visit?: (id: string) => void) {
    const { roots, after } = this.box.targets(this.after);
    this.after = after;
    const results = await Promise.allSettled(roots.map((id) => this.signal(id)));
    if (visit) roots.forEach(visit);
    const failure = results.find((result) => result.status === "rejected");
    if (failure) throw failure.reason;
  }

  private plans(db: Database, target: Target, desk: Desk | undefined, step: boolean) {
    const { box, host } = this;
    const { sessionID, location } = target;
    const here = boundary(db, target, step);
    if (!here || key(box, here) !== key(box, location) || desks.get(key(box, here)) !== desk) return;
    if (!desk && (step || host.cold(location) !== true)) return;
    const rows = box.incoming(sessionID, step ? here.assistant : Number.MAX_SAFE_INTEGER);
    if (!rows.length || host.guard(target) !== "clear") return;
    if (!step && rows.some((row) => row.status === "waking" || row.status === "queued")) return;
    const { roots, hidden } = screen(db);
    if (!roots.has(sessionID)) return;
    const metadata: Record<string, unknown> = JSON.parse(here.metadata ?? "{}");
    const held = metadata.park !== undefined;
    box.reconcile(
      db,
      rows.filter((row) => row.status !== "pending"),
      host.outcome,
    );
    const candidates = rows.flatMap((row): Plan[] => {
      if (hidden.has(row.mail.from)) return [];
      if (step && !held && row.status === "delivered" && row.unseen && !row.repeat) {
        return [{ row, original: row.hostID! }];
      }
      const plan = select(row, step, held, here.user);
      if (!plan) return [];
      if (exact(row)) {
        const open = roots.has(row.mail.from);
        if (row.route === "request" ? !open : !blocker(db, row.mail.from, open)) return [];
        if (!control(db, box, row)) return [];
      }
      return [plan];
    });
    return { here, candidates: candidates.toSorted((a, b) => priority(a) - priority(b)) };
  }

  private choose(target: Target, desk: Desk | undefined) {
    return this.box.atomic((db) => {
      const plans = this.plans(db, target, desk, false);
      for (const { row } of plans?.candidates ?? []) {
        this.box.reconcile(db, [row]);
        if (row.status !== "pending") continue;
        const input = { ...target, receipt: row.mail.id, route: row.route, generation: row.generation };
        if (!exact(row) || this.host.authorize(input) === true) return input;
      }
    });
  }

  private async drain(target: Target, step?: Step) {
    const { box, host } = this;
    const { sessionID, location } = target;
    const desk = desks.get(key(box, location));
    if (desk && !(await clear(desk, sessionID))) return;
    if (step) {
      const hint = host.hints?.(sessionID);
      const ready = box.atomic((db) => {
        const plans = this.plans(db, target, desk, true);
        if (!plans) return [];
        const messages = [];
        const chosen = batch(plans.candidates);
        const batchIDs = new Set(chosen.filter((plan) => !plan.original).map((plan) => plan.row.mail.id));
        box.reconcile(
          db,
          chosen.filter((plan) => !plan.original).map((plan) => plan.row),
        );
        for (const plan of chosen) {
          if (!plan.original) plan.row.note = hint?.(plan.row.mail.id, batchIDs) ?? null;
          if (plan.row.status === (plan.original ? "delivered" : "pending"))
            messages.push(claim(box, plan, plans.here.floor));
        }
        return messages;
      });
      step.messages.push(...ready);
      return;
    }
    const input = this.choose(target, desk);
    if (!input) return;
    const release = host.reserve(input);
    if (typeof release !== "function") return;
    try {
      if (desk && !(await clear(desk, sessionID))) return;
      const attempt = crypto.randomUUID();
      const wake = box.atomic((db): Wake | undefined => {
        const plans = this.plans(db, target, desk, false);
        const plan = plans?.candidates.find(({ row }) => row.mail.id === input.receipt);
        if (!plans || !plan || (exact(plan.row) && host.authorize(input) !== true)) return;
        box.reconcile(db, [plan.row]);
        if (plan.row.status !== "pending") return;
        return {
          ...claim(box, plan, plans.here.floor, attempt),
          sessionID,
          id: input.receipt,
          delivery: "queue",
          resume: true,
        };
      });
      if (!wake) return;
      waking.add(attempt);
      try {
        await host.synthetic(wake);
      } finally {
        waking.delete(attempt);
        const changed = box.atomic((db) => {
          const row = box.find(wake.id, db)!;
          return box.reconcile(db, [row], host.outcome);
        });
        if (changed) host.changed?.();
      }
    } finally {
      release();
    }
  }
}
