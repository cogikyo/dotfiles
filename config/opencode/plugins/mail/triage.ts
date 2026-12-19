import { Schema } from "effect";
import { screen } from "../sessions/inventory.ts";
import { exact, type Receipts } from "./receipts.ts";

const timeout = 3000;
const hour = 3_600_000;
const Id = Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(128));
const Kind = Schema.Literals(["workflow", "publish", "done", "park"]);
const Decision = Schema.Struct({ kind: Kind, id: Id, revision: Id });
const Advice = Schema.Struct({
  groups: Schema.Array(Schema.Array(Id)),
  supersedes: Schema.Array(Schema.Struct({ earlier: Id, later: Id })),
  warning: Schema.optional(Schema.Struct({ receipt: Id, decision: Decision })),
});
const parse = Schema.decodeUnknownSync(Schema.fromJsonString(Advice), { onExcessProperty: "error" });
type Access = { authorized: boolean; scope: "work" | "secret" | "draft" };
type Evidence = Access & {
  receipt: string;
  from: string;
  revision: string;
  excerpt: string;
  corrects?: string;
  decision?: typeof Decision.Type;
};
export type Snapshot = {
  evidence: readonly Evidence[];
  decision?: Access & typeof Decision.Type & { summary: string };
};
type Local = (request: {
  input: string;
  signal: AbortSignal;
  tools: readonly [];
  maxOutputTokens: 128;
}) => Promise<string>;
const allowed = Schema.is(Schema.Struct({ authorized: Schema.Literal(true), scope: Schema.Literal("work") }));

function card(value?: Snapshot["decision"]) {
  if (
    !value ||
    !allowed(value) ||
    !Schema.is(Decision)(value) ||
    typeof value.summary !== "string" ||
    value.summary.length > 1000
  )
    return;
  const { kind, id, revision, summary } = value;
  return { kind, id, revision, summary };
}

function matches(a?: typeof Decision.Type, b?: typeof Decision.Type) {
  return !!a && !!b && a.kind === b.kind && a.id === b.id && a.revision === b.revision;
}

function snapshot(box: Receipts, recipient: string, facts: Snapshot) {
  if (facts.evidence.length > 12) return;
  const decision = card(facts.decision);
  return box.atomic((db) => {
    const { roots, hidden } = screen(db);
    if (!roots.has(recipient)) return;
    const pending = box
      .incoming(recipient, Number.MAX_SAFE_INTEGER)
      .filter((row) => row.status === "pending" && !exact(row) && !hidden.has(row.mail.from));
    const authorized = new Map<string, string>();
    const letters = pending.flatMap(({ mail, seq }) => {
      const { id, from, subject, body, kind, urgent } = mail;
      const sources = facts.evidence.filter((e) => e.receipt === id && e.from === from);
      const [e] = sources;
      if (
        sources.length !== 1 ||
        !allowed(e) ||
        !Schema.is(Id)(e.revision) ||
        !e.excerpt.trim() ||
        e.excerpt.length > 1000
      )
        return [];
      const corrects = e.corrects && authorized.get(e.corrects) === from ? e.corrects : undefined;
      authorized.set(id, from);
      return [
        {
          id,
          from,
          subject,
          body,
          seq,
          kind,
          urgent,
          revision: e.revision,
          excerpt: e.excerpt,
          corrects,
          related: matches(e.decision, decision),
        },
      ];
    });
    if (!letters.length || letters.length > 6) return;
    const input = JSON.stringify({ decision, letters });
    if (Buffer.byteLength(input) > 6000) return;
    const hash = new Bun.CryptoHasher("sha256")
      .update(JSON.stringify([box.host, recipient, pending.map((x) => x.mail.id), input]))
      .digest("hex");
    return { input, hash, letters, decision };
  });
}

function reserve(box: Receipts, recipient: string, hash: string) {
  const { db } = box;
  const now = Date.now();
  return db
    .transaction(() => {
      db.run(
        `DELETE FROM triage AS prior WHERE started<=? AND
      (EXISTS (SELECT 1 FROM triage t WHERE t.host=prior.host AND t.recipient=prior.recipient AND t.rowid>prior.rowid)
       OR NOT EXISTS (SELECT 1 FROM receipt r WHERE r.host=prior.host AND r.recipient=prior.recipient AND r.status='pending'
                      AND r.route NOT IN ('request','completion')))`,
        [now - hour],
      );
      return (
        db.run(
          `INSERT OR IGNORE INTO triage(snapshot,started,running,host,recipient)
    SELECT ?,?,1,?,? WHERE (SELECT count(*) FROM triage WHERE started>?)<20
    AND (SELECT count(*) FROM triage WHERE running=1 AND started>?)<2`,
          [hash, now, box.host, recipient, now - hour, now - timeout],
        ).changes === 1
      );
    })
    .immediate();
}

function check(output: string, source: NonNullable<ReturnType<typeof snapshot>>) {
  if (Buffer.byteLength(output) > 512) return;
  const result = parse(output);
  const letters = new Map(source.letters.map((item) => [item.id, item]));
  const grouped = result.groups.flat();
  if (new Set(grouped).size !== grouped.length || grouped.some((id) => !letters.has(id))) return;
  for (const { earlier, later } of result.supersedes) {
    const a = letters.get(earlier),
      b = letters.get(later);
    if (a?.kind !== "info" || b?.corrects !== earlier) return;
  }
  const { warning } = result;
  if (warning) {
    const letter = letters.get(warning.receipt);
    if (!letter?.urgent || !letter.related || !matches(warning.decision, source.decision)) return;
    if (source.letters.some((later) => later.corrects === letter.id)) return;
  }
  return result;
}

export async function triage(box: Receipts, recipient: string, read: () => Snapshot, local: Local) {
  try {
    const source = snapshot(box, recipient, read());
    if (!source || !reserve(box, recipient, source.hash)) return;
    const start = performance.now();
    const controller = new AbortController();
    const expired = Promise.withResolvers<undefined>();
    const timer = setTimeout(() => {
      controller.abort();
      expired.resolve(undefined);
    }, timeout);
    try {
      const output = await Promise.race([
        expired.promise,
        local({ input: source.input, signal: controller.signal, tools: [], maxOutputTokens: 128 }),
      ]);
      if (
        typeof output === "string" &&
        performance.now() - start < timeout &&
        source.hash === snapshot(box, recipient, read())?.hash
      )
        return check(output, source);
    } finally {
      clearTimeout(timer);
      box.db.run("UPDATE triage SET running=0 WHERE snapshot=?", [source.hash]);
    }
  } catch {
    return;
  }
}
