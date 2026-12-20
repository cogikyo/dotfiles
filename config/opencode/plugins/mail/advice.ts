import { Schema } from "effect";
import { deployBrief, headers } from "../publish/offer.ts";
import { screen } from "../sessions/inventory.ts";
import { exact, type Receipt, type Receipts } from "./receipts.ts";
import { FormID } from "./rpc.ts";
import { digest, permitted, source } from "./source.ts";
import { Kind, type Local, type Snapshot, snapshot, triage } from "./triage.ts";

type Form = {
  id: string;
  sessionID: string;
  metadata?: Readonly<Record<string, unknown>>;
  fields: readonly { title?: string; description?: string }[];
};
export type Forms = (id: string) => Promise<readonly Form[]>;
const workflow = Schema.Struct({
  id: FormID,
  card: Schema.Struct({ title: Schema.String, summary: Schema.optional(Schema.String) }),
});
const allowed = { authorized: true, scope: "work" } as const;

function publish(fields: Form["fields"]) {
  const excerpts = [];
  for (const { title, description } of fields) {
    if (!description || !title || !Object.values(headers).includes(title)) return;
    const split = description.indexOf("\n\n");
    if (split < 1) return;
    const target = description.slice(0, split);
    if (permitted(target)) excerpts.push(`${title}: ${target}`);
    if (title !== headers.deploy) continue;
    const { lead, refs } = deployBrief(target, description.slice(split + 2));
    if (lead && permitted(lead)) excerpts.push(lead);
    if (refs && permitted(refs)) excerpts.push(refs);
  }
  return excerpts.join("\n");
}

function decision(form: Form) {
  const { id, metadata, fields } = form;
  const kind = metadata?.kind;
  if (!Schema.is(FormID)(id) || !Schema.is(Kind)(kind) || fields.length > 4) return;
  const proposal = metadata?.workflow;
  let summary: string;
  if (kind === "workflow") {
    if (!Schema.is(workflow)(proposal) || proposal.id !== id) return;
    summary = [proposal.card.title, proposal.card.summary].filter(Boolean).join("\n");
  } else if (kind === "publish") summary = publish(fields) ?? "";
  else summary = fields.map((field) => field.description).join("\n");
  if (!summary.trim() || !permitted(summary)) return;
  const revision = digest([id, kind, metadata, summary, fields.filter((field) => field.title !== headers.post)]).slice(
    0,
    16,
  );
  return { ...allowed, id, kind, revision, summary: summary.slice(0, 600) };
}

function corrections(pending: Receipt[]) {
  const senders = new Map<string, string>();
  const links = new Map<string, string>();
  for (const { mail } of pending) {
    const prior = /\b(?:corrects|supersedes|retracts)[: ]+(msg_[A-Za-z0-9]+)\b/iu.exec(mail.body)?.[1];
    if (prior && senders.get(prior) === mail.from) links.set(mail.id, prior);
    senders.set(mail.id, mail.from);
  }
  return links;
}

function facts(box: Receipts, recipient: string, card?: Snapshot["decision"]): Snapshot {
  const evidence = box.snapshot((db) => {
    const { roots } = screen(db);
    if (!roots.has(recipient)) return [];
    const pending = box
      .incoming(recipient, Number.MAX_SAFE_INTEGER)
      .filter((row) => row.status === "pending" && !exact(row) && !row.mail.automation && roots.has(row.mail.from));
    const links = corrections(pending);
    const replaced = new Set(links.values());
    const rank = ({ mail }: Receipt) => (mail.urgent ? 0 : links.has(mail.id) || replaced.has(mail.id) ? 1 : 2);
    const candidates = pending.toSorted((a, b) => rank(a) - rank(b) || b.seq - a.seq).slice(0, 12);
    const items = [];
    for (const row of candidates) {
      const current = source(db, row);
      if (!current) continue;
      const { mail } = row;
      items.push({
        ...allowed,
        ...current,
        receipt: mail.id,
        from: mail.from,
        decision: replaced.has(mail.id) ? undefined : card,
        corrects: links.get(mail.id),
      });
      if (items.length === 6) break;
    }
    return items;
  });
  return { decision: card, evidence: !card && evidence.length < 2 ? [] : evidence };
}

async function live(forms: Forms, root: string, id: string) {
  const form = (await forms(root)).find((item) => item.sessionID === root && item.id === id);
  return form && decision(form);
}

type Reviewer = { forms: Forms; local: Local; signal: AbortSignal };

export async function review(box: Receipts, root: string, { forms, local, signal }: Reviewer) {
  const pending = box.db
    .query<{ urgent: number }, [string, string]>(`
    SELECT coalesce(json_extract(mail,'$.urgent'),0) AS urgent FROM receipt WHERE host=? AND recipient=?
      AND status='pending' AND route NOT IN ('request','completion','notice') ORDER BY urgent DESC LIMIT 2`)
    .all(box.host, root);
  if (!pending.length || signal.aborted) return;
  const cards = pending[0].urgent
    ? (await forms(root))
        .filter((item) => item.sessionID === root)
        .map(decision)
        .filter((card) => !!card)
        .slice(0, 4)
    : [];
  if (!cards.length && pending.length < 2) return;
  const results = await Promise.all(
    (cards.length ? cards : [undefined]).map((card) =>
      triage(
        box,
        root,
        () => facts(box, root, card),
        async (request) => {
          const answer = await local({ ...request, signal: AbortSignal.any([signal, request.signal]) });
          if (signal.aborted || (card && (await live(forms, root, card.id))?.revision !== card.revision))
            throw new Error("mail: stale decision");
          return answer;
        },
      ),
    ),
  );
  return results.some((result) => result?.warning) || undefined;
}

export async function conflict(box: Receipts, root: string, formID: string, forms: Forms) {
  const card = await live(forms, root, formID);
  if (!card) return false;
  const current = snapshot(box, root, facts(box, root, card));
  if (!current) return false;
  const row = box.db
    .query<{ id: string }, [string, string, string]>(`SELECT warning ->> '$.receipt' AS id FROM triage
    WHERE snapshot=? AND warning ->> '$.decision.id'=? AND warning ->> '$.decision.revision'=?`)
    .get(current.hash, card.id, card.revision);
  return !!row && current.letters.some((letter) => letter.id === row.id && letter.urgent && letter.related);
}

export function hints(box: Receipts, root: string) {
  const saved = box.db
    .query<{ stamp: string; links: string }, [string, string]>(`SELECT stamp,links FROM triage
    WHERE host=? AND recipient=? AND links IS NOT NULL ORDER BY rowid DESC LIMIT 1`)
    .get(box.host, root);
  if (!saved || snapshot(box, root, facts(box, root))?.stamp !== saved.stamp) return;
  const { groups, supersedes }: { groups: string[][]; supersedes: { earlier: string; later: string }[] } = JSON.parse(
    saved.links,
  );
  return (id: string, batch: Set<string>) => {
    const peers = groups.find((group) => group.includes(id))?.filter((peer) => peer !== id && batch.has(peer)) ?? [];
    const correction = supersedes.find((item) => item.earlier === id && batch.has(item.later));
    if (!peers.length && !correction) return;
    return [
      "Inbox suggestion only.",
      peers.length && `Related: ${peers.join(", ")}.`,
      correction && `Check the correction in ${correction.later}.`,
    ]
      .filter(Boolean)
      .join(" ");
  };
}
