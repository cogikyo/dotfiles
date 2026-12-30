import { Schema } from "effect";
import type { sessionTopics } from "../commons/keeper.ts";
import { type Ledger, type Mail, type Open, type State, flat, open as outstanding } from "../mail/mail.ts";
import { excerpt, type Park } from "../sessions/park.ts";
import { EMPTY, SILENT, START, WORDS, priorTools, type Entry, type History } from "./history.ts";
import type { Automation, Notes } from "./live.ts";
import { brief, type Root } from "./peers.ts";

const RECENT = 64_000;
const MESSAGE = 8_000;
const OLDER = 6_000;
const REPLY = 16_000;
const MAIL = 6_000;
const LIST = 4_000;
const STANDING = 16_000;
const OPEN = 12;
const UNFINISHED = 3_000;
const TOOL_NAME = 48;

const READING =
  'Read delivered mail with `sessions` using `query: "part"` and the mail ID. Unread or waiting mail has no confirmed transcript row. If a relayed decision changes what you do, have a scout check the original and anything the user said later. Before anything that needs approval, read them yourself.';

type Said = Extract<Entry, { kind: "user" | "answer" }>;
type Spoke = Extract<Entry, { kind: "assistant" }>;
type Part = Spoke["parts"][number];
type TextPart = Extract<Part, { type: "text" }>;
type ToolPart = Extract<Part, { type: "tool" }>;
type Row = { state?: State; mail: Mail; peer: string; name: string };
type Anchor = { at: number; what: string };

export const Ends = Schema.Struct({ end: Schema.Literal(true) });

function isWorkflowEnd(part: Part): part is ToolPart {
  return part.type === "tool" && part.name === "workflow" && part.status === "completed" && Schema.is(Ends)(part.input);
}

export function recovery(sessionID: string, park?: Park, standby = false) {
  if (park && park.check === undefined)
    return `Quiet checkpoint for \`${sessionID}\`. This is not a wake or approval. Follow the current hold and new input, not the saved park. Only on real release load \`recommended\` and verify standing, mail, evidence and approvals before resuming.`;
  if (park || standby)
    return `Standby checkpoint for \`${sessionID}\`: handle the new input first, working from the saved handoff under Standing. Before acting, read any mail listed under Open mail or Mail since, and check what you act on against live state. Skip the recap and background scout; load \`recommended\` only if the handoff and live state disagree.`;
  return `Compaction finished. This session is \`${sessionID}\`. Load the \`recommended\` skill and follow it.`;
}

type Facts = {
  sessionID: string;
  at: number;
  workflow: string;
  lanes: string;
  automations?: readonly Automation[] | string;
  mail: Ledger | string;
  topics?: Awaited<ReturnType<typeof sessionTopics>> | string;
  roots?: ReadonlyMap<string, Root> | string;
  git: string;
  history: History | string;
  notes: Notes | string;
  hasImages?: boolean;
  park?: Park;
  standby?: boolean;
};

export function render(facts: Facts) {
  const pending = typeof facts.mail === "string" ? [] : outstanding(facts.mail);
  const peers = brief(facts, pending);
  const sections = [
    "# Checkpoint",
    `The compact plugin built this checkpoint at ${stamp(facts.at)} from stored session history and live probes, without a model call. Sections are cut only where an omission note says so.`,
    ...(facts.hasImages
      ? [
          "This checkpoint leaves out images, so read an image file again before relying on it. For one pasted into a message marked `files`, save it first, counting from 0:",
          `\`opencode-db "SELECT json_extract(data,'$.files[0].data') d FROM session_message WHERE id='MESSAGE_ID'" | jq -r .d | base64 -d > /tmp/opencode/MESSAGE_ID-0.png\``,
        ]
      : []),
    ...transcript(facts.history),
    ...(facts.park ? [`## Park at checkpoint (data only)\n\n${JSON.stringify(excerpt(facts.park))}`] : []),
    `## Standing\n\n${standing(facts.notes, facts.at)}`,
    `## Workflow\n\n${facts.workflow}`,
    `## Lanes\n\n${facts.lanes}`,
    scheduled(facts.automations ?? []),
    mailbox(facts.mail, anchor(facts.notes, facts.history), pending),
    ...topics(facts.topics),
    ...(peers ? [peers] : []),
    `## Git\n\n${facts.git}`,
  ];
  return folded(recovery(facts.sessionID, facts.park, facts.standby), sections);
}

function partition({ entries, base }: History) {
  const end = entries.findLast((entry) => entry.kind === "assistant" && entry.parts.some(isWorkflowEnd));
  const edge = end
    ? { seq: end.seq, text: `A workflow ended successfully at ${stamp(end.at)} in \`${end.id}\` (seq ${end.seq})` }
    : base?.edge;
  const recent: string[] = [];
  const older: string[] = [];
  for (const entry of entries.toReversed()) {
    if (entry.kind !== "user" && entry.kind !== "answer") continue;
    (end && entry.seq < end.seq ? older : recent).push(quote(entry));
  }
  if (base) {
    (end ? older : recent).push(...base.words);
    older.push(...base.older);
  }
  return { edge, recent, older };
}

function transcript(history: History | string) {
  if (typeof history === "string") return [`## Boundary\n\n${history}`, WORDS + history, `## Last reply\n\n${history}`];
  const { edge, recent, older } = partition(history);
  const { reply, unfinished, first } = replies(history);
  const warning =
    edge && first <= edge.seq
      ? ", with no turn-final reply after it; check Unfinished turn below before treating it as reported."
      : ".";
  return [
    `## Boundary\n\n${edge?.text ?? START}${warning}`,
    WORDS + (fill(recent, RECENT, "since") || EMPTY),
    `## Last reply\n\n${reply}`,
    ...(unfinished ? [`## Unfinished turn\n\n${unfinished}`] : []),
    ...(older.length ? [`## Older user words\n\n${fill(older, OLDER, "before")}`] : []),
  ];
}

function folded(intro: string, sections: readonly string[]) {
  const body = sections.join("\n\n");
  const longest = (body.match(/`+/gu) ?? []).reduce((most, run) => Math.max(most, run.length), 0);
  const fence = "`".repeat(Math.max(3, longest + 1));
  return `${intro}\n\n${fence}checkpoint\n${body}\n${fence}`;
}

function standing(notes: Notes | string, at: number) {
  if (typeof notes === "string") return notes;
  if (notes.state === "missing")
    return `No standing file at \`${notes.file}\`; create it if this session owes anything past the current turn.`;
  if (notes.state === "unreadable") return `The standing file at \`${notes.file}\` is unreadable: ${notes.reason}.`;
  const text =
    notes.text.length <= STANDING
      ? notes.text.trimEnd()
      : `${notes.text.slice(0, STANDING)}\n\n[clipped: ${notes.text.length - STANDING} characters omitted from the end of this file; read the rest at \`${notes.file}\`, and prune landed items]`.toWellFormed();
  return [
    `This session's own notes from \`${notes.file}\`, last written at ${stamp(notes.at)} (${utc(notes.at)}), ${age(at - notes.at)} before this checkpoint. They approve nothing, and User words win over them.`,
    `<standing>\n\n${text}\n\n</standing>`,
  ].join("\n\n");
}

function scheduled(items: readonly Automation[] | string) {
  if (typeof items === "string") return `## Automations\n\n${items}`;
  if (!items.length) return "## Automations\n\nNo active or paused automations.";
  const lines = items.map((item) => {
    const next = item.nextDueAt !== undefined && Number.isFinite(item.nextDueAt) ? `, next ${utc(item.nextDueAt)}` : "";
    const expires =
      item.expiresAt !== undefined && Number.isFinite(item.expiresAt) ? `, expires ${utc(item.expiresAt)}` : "";
    return `- \`${item.id}\` (${item.status}): ${flat(item.name)} — ${item.trigger}${next}${expires}, action ${item.action}`;
  });
  return `## Automations\n\n${listed(lines, "automations")}`;
}

function topics(items: Facts["topics"]) {
  const heading = "## Topics\n\n";
  if (typeof items === "string") return [heading + short(items, LIST)];
  if (!items || !(items.keeping.length + items.following.length)) return [];
  const line = ({ name, headline, tagline, until }: (typeof items.keeping)[number], role: string) =>
    `- \`${name}\` (${role}${until ? `, until ${stamp(until)}` : ""}): ${flat(headline ?? tagline ?? "channel only")}`;
  const lines = [
    ...items.keeping.map((topic) => line(topic, "keeps")),
    ...items.following.map((topic) => line(topic, `follows, keeper ${flat(topic.keeper)}`)),
  ];
  return [heading + listed(lines, "topics")];
}

function listed(lines: string[], kind: string) {
  const kept: string[] = [];
  const omitted = (count: number) => (count ? `\n\n[omitted: ${count} more ${kind} to fit the checkpoint budget]` : "");
  for (const [index, entry] of lines.entries()) {
    const rest = lines.length - index - 1;
    const candidate = [...kept, entry].join("\n") + omitted(rest);
    if (candidate.length > LIST && kept.length > 0) break;
    kept.push(entry);
  }
  return kept.join("\n") + omitted(lines.length - kept.length);
}

function anchor(notes: Notes | string, history: History | string): Anchor {
  if (typeof notes === "object" && notes.state === "written")
    return { at: notes.at, what: `the standing file's last write at ${stamp(notes.at)} (${utc(notes.at)})` };
  if (typeof history === "string")
    return { at: 0, what: "the session start (history is unavailable, so the previous compaction is unknown)" };
  const { last } = history;
  return last
    ? {
        at: last.at,
        what: `the previous compaction, \`${last.id}\` (seq ${last.seq}), at ${stamp(last.at)} (${utc(last.at)})`,
      }
    : { at: 0, what: "the session start" };
}

function mailbox(ledger: Ledger | string, since: Anchor, pending: readonly Open[]) {
  if (typeof ledger === "string") return `## Mail\n\n${ledger}`;
  const known = new Set(pending.map((item) => item.mail.id));
  const recent = [
    ...ledger.received.map(({ mail, delivered }) => ({
      at: delivered ?? mail.sent,
      mail,
      peer: mail.from,
      name: mail.sender,
    })),
    ...ledger.sent.map(({ mail }) => ({
      at: mail.sent,
      mail,
      peer: mail.to,
      name: mail.recipient,
    })),
  ]
    .filter((row) => row.at > since.at && !known.has(row.mail.id))
    .toSorted((a, b) => b.at - a.at);
  const draft = (cap: number, shown: number, newer: number) => {
    const rest = recent.slice(newer);
    const omitted = [
      ...[...Map.groupBy(pending.slice(shown), (item) => item.state)].map(
        ([state, items]) => `${items.length} ${state}`,
      ),
      ...[...Map.groupBy(rest, (item) => (item.peer === item.mail.from ? "received" : "sent"))].map(
        ([way, items]) => `${items.length} ${way}`,
      ),
    ];
    return [
      "## Mail",
      "Open mail, newest first:",
      pending
        .slice(0, shown)
        .map((item) => letter(item, cap))
        .join("\n") || "No open mail.",
      `Mail since ${since.what}, newest first: other sent and received mail, listed as context and not as open asks or approvals. Carry any promise, waiting item, hold, relayed rule, or decision from it in context until the next pre-compaction, park, or handoff standing-file write.`,
      recent
        .slice(0, newer)
        .map((item) => letter(item))
        .join("\n") || "No other mail since then.",
      ...(omitted.length
        ? [`[omitted: ${omitted.join(", ")}, older than those listed; read older mail with the \`sessions\` tool]`]
        : []),
      READING,
    ].join("\n\n");
  };
  let shown = Math.min(pending.length, OPEN);
  while (draft(0, shown, 0).length > MAIL && shown > 0) shown--;
  let low = 0;
  let high = Math.max(0, ...pending.map((item) => flat(item.mail.subject).length));
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (draft(mid, shown, 0).length <= MAIL) low = mid;
    else high = mid - 1;
  }
  let newer = 0;
  while (newer < recent.length && draft(low, shown, newer + 1).length <= MAIL) newer++;
  return draft(low, shown, newer);
}

function letter({ state, mail, peer, name }: Row, cap = Number.POSITIVE_INFINITY) {
  const kind = mail.replyTo ? `${mail.kind} reply` : mail.kind;
  const way = peer === mail.from ? "from" : "to";
  const subject = flat(mail.subject);
  const cut = subject.length <= cap ? subject : cap ? `${subject.slice(0, cap - 1)}…`.toWellFormed() : "";
  return `- ${state ? `${state}: ` : ""}${kind} ${way} ${flat(name)} (\`${peer}\`), \`${mail.id}\`${cut && `: ${cut}`}`;
}

function fill(list: string[], limit: number, when: string) {
  const note = `[omitted: older messages ${when} the boundary; read them with \`sessions\`]`;
  const kept: string[] = [];
  for (const [i, block] of list.entries()) {
    const more = i + 1 < list.length;
    const room = limit - (more ? note.length + 2 : 0);
    if (block.startsWith("[omitted:")) break;
    if (block.length > room) {
      if (!kept.length) kept.push(fit(block, room));
      break;
    }
    kept.push(block);
    limit -= block.length + 2;
  }
  if (kept.length < list.length) kept.push(note);
  return kept.join("\n\n");
}

function fit(block: string, room: number) {
  const from = block.indexOf("\n\n");
  const head = block.slice(0, from).replace(/ chars="\d+">$/u, ">");
  const tail = block.slice(block.lastIndexOf("\n\n"));
  const note = "\n\n[clipped: read the full message with `sessions`]\n\n";
  const half = Math.floor((room - head.length - tail.length - note.length - ` chars="${room}"\n\n`.length) / 2);
  const text = block.slice(from + 2, -tail.length);
  return wrap(head, `${text.slice(0, half)}${note}${text.slice(-half)}`.toWellFormed(), tail);
}

function quote(entry: Said) {
  const files = entry.kind === "user" && entry.files ? ` files="${entry.files}"` : "";
  const text = clip(entry.text, MESSAGE);
  if (entry.kind === "user" && entry.sender)
    return tagged("session-prompt", entry, text, ` from="${entry.sender}"${files}`);
  return tagged(entry.kind, entry, text, files);
}

function latest({ entries, base }: History) {
  let final: Spoke | string | undefined;
  let open: Spoke | string | undefined = base?.open;
  let stuck = base?.stuck ?? false;
  let finish: string | undefined;
  for (const entry of entries) {
    if (entry.kind === "idle" && open && !stuck) {
      if (entry.outcome !== "succeeded") {
        stuck = true;
        continue;
      }
      final = open;
      open = undefined;
    }
    if (entry.kind !== "assistant") continue;
    finish = entry.finish;
    if (!spoken(entry)) continue;
    open = entry;
    stuck = false;
  }
  if (open && !stuck && finish === "stop") {
    final = open;
    open = undefined;
  }
  return { final, open, stuck };
}

function replies(history: History) {
  const { final, open, stuck } = latest(history);
  const last = final ? show(final, "reply") : history.base?.final;
  const after =
    typeof final === "string" ? Number(/^<commentary [^>\n]+ seq="(\d+)"/u.exec(final)?.[1]) : (final?.seq ?? -1);
  const { unfinished, first, work } = unreported(history, after);
  const parts: string[] = [];
  if (last && unfinished) parts.push(`Stale relative to the unfinished turn below: ${work} ran after this reply.`);
  parts.push(last ?? SILENT);
  if (open)
    parts.push(
      `${stuck ? "Interrupted" : "In-flight"} text from the unfinished turn, not a final reply:\n\n${show(open, "commentary")}`,
    );
  return { reply: parts.join("\n\n"), unfinished, first };
}

function short(text: string, cap: number) {
  const clean = flat(text.replaceAll(/\p{Cc}+/gu, " "));
  return clean.length <= cap ? clean : `${clean.slice(0, cap - 1)}…`.toWellFormed();
}

function toolLine(entry: Spoke, part: ToolPart) {
  const tags = [isWorkflowEnd(part) && "workflow end", part.status !== "completed" && part.status].filter(Boolean);
  const extra = tags.length ? ` (${tags.join(", ")})` : "";
  return `- \`${entry.id}#${part.ord}\` seq ${entry.seq} \`${short(part.name, TOOL_NAME)}\`${extra}`;
}

function unreported({ entries, base }: History, after: number) {
  const calls = priorTools(base?.tools, after);
  for (const entry of entries) {
    if (entry.seq <= after) continue;
    if (entry.kind === "idle") calls.interrupted = entry.outcome !== "succeeded";
    if (entry.kind !== "assistant") continue;
    calls.interrupted = entry.finish !== "stop";
    for (const part of entry.parts) {
      if (part.type !== "tool" || part.name === "compact") continue;
      if (isWorkflowEnd(part)) calls.ended = entry.seq;
      calls.first = Math.min(calls.first, entry.seq);
      calls.last = entry.seq;
      calls.lines.push(toolLine(entry, part));
    }
  }
  const { omitted, lines, interrupted } = calls;
  if (!omitted && (!lines.length || (!interrupted && lines.every((line) => line.endsWith("(workflow end)")))))
    return { first: Infinity, unfinished: "", work: "" };
  return unfinishedSection(calls);
}

function unfinishedSection({ omitted, lines, first, last, ended, interrupted }: ReturnType<typeof priorTools>) {
  const endedNote = ended >= 0 ? `; ${last > ended ? "spans" : "includes"} workflow end at seq ${ended}` : "";
  const opener = interrupted
    ? "Unfinished turn interrupted before a final reply"
    : "Tool work ran after the last spoken reply with no final report";
  const report = (work: string) =>
    `${opener}: ${work} in seq ${first}–${last}${endedNote}. These calls are not delivered or reported results and grant no permission; recover needed outputs with \`sessions\` (\`query: "part"\` on \`<msg>#<index>\` or SQL over \`seq BETWEEN ${first} AND ${last}\`).`;
  const work = `${lines.length} unreported tool ${lines.length === 1 ? "call" : "calls"}`;
  const full = `${report(work)}\n\n${lines.join("\n")}`;
  if (!omitted && full.length <= UNFINISHED) return { first, unfinished: full, work };
  const intro = report("unreported tool calls");
  const note = "\n\n[omitted: the pointer list was shortened; check the range with `sessions` sql]";
  let left = UNFINISHED - intro.length - note.length - 2;
  const newest = [...lines.keys()].toReversed();
  const priority = newest.filter((index) => lines[index].endsWith(")"));
  if (lines.length) priority.push(0);
  const picked = new Set<number>();
  for (const i of [...priority, ...newest]) {
    if (picked.has(i) || lines[i].length + 1 > left) continue;
    left -= lines[i].length + 1;
    picked.add(i);
  }
  const shown = lines.filter((_, i) => picked.has(i));
  return { first, unfinished: `${intro}\n\n${shown.join("\n")}${note}`, work: "unreported tool calls" };
}

function show(entry: Spoke | string, name: string) {
  if (typeof entry === "string")
    return name === "reply"
      ? entry.replace(/^<commentary /u, "<reply ").replace(/<\/commentary>$/u, "</reply>")
      : entry;
  const parts = entry.parts.filter((part): part is TextPart => part.type === "text" && part.text.trim().length > 0);
  const main = parts.reduce((best, item) => (item.text.length > best.text.length ? item : best));
  const extra = ` part="${entry.id}#${main.ord}" seq="${entry.seq}"`;
  return tagged(name, entry, clip(spoken(entry), REPLY), extra);
}

function spoken(entry: Spoke) {
  return entry.parts
    .flatMap((part) => (part.type === "text" ? [part.text] : []))
    .join("\n\n")
    .trim();
}

function tagged(name: string, { id, at }: { id: string; at: number }, text: string, extra = "") {
  return wrap(`<${name} id="${id}" at="${stamp(at)}"${extra}>`, text, `\n\n</${name}>`);
}

function wrap(header: string, text: string, tail: string) {
  if (text.includes("\n\n</")) header = `${header.slice(0, -1)} chars="${text.length}">`;
  return `${header}\n\n${text}${tail}`;
}

function clip(text: string, limit: number) {
  if (text.length <= limit) return text;
  const half = Math.floor(limit / 2);
  return `${text.slice(0, half)}\n\n[clipped: ${text.length - half * 2} characters omitted from the middle of this message]\n\n${text.slice(-half)}`.toWellFormed();
}

function age(ms: number) {
  const minutes = Math.max(0, Math.round(ms / 60_000));
  const [days, hours] = [Math.floor(minutes / 1440), Math.floor((minutes % 1440) / 60)];
  if (days) return `${days}d ${hours}h`;
  return hours ? `${hours}h ${minutes % 60}m` : `${minutes}m`;
}

function utc(at: number) {
  return `${new Date(at).toISOString().slice(0, 19)}Z`;
}

function stamp(at: number) {
  return new Date(at).toLocaleString("sv-SE").slice(0, 16);
}
