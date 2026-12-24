import { Schema } from "effect";
import { type Ledger, type Mail, type Open, type State, flat, open as outstanding } from "../mail/mail.ts";
import { excerpt, type Park } from "../sessions/park.ts";
import type { Entry } from "./history.ts";
import type { Automation, Notes } from "./live.ts";
import { brief, type Root } from "./peers.ts";

const BUDGET = 64_000;
const MESSAGE = 8_000;
const OLDER = 6_000;
const REPLY = 16_000;
const MAIL = 6_000;
const AUTOMATIONS = 4_000;
const STANDING = 16_000;
const OPEN = 12;
const SUBSTANTIAL = 1_000;
const EARLIER = 2_000;
const MAX_EARLIER = 6;
const LEAD = 120;
const UNFINISHED = 3_000;
const TOOL_NAME = 48;

const READING =
  'Read delivered mail with `sessions` using `query: "part"` and the part ID (the mail ID unless shown separately). Use the mail ID for `replyTo`. Unread or waiting mail has no confirmed transcript row. If a relayed decision changes what you do, have a scout check the original and anything the user said later. Before anything that needs approval, read them yourself.';

type Said = Extract<Entry, { kind: "user" | "answer" }>;
type Spoke = Extract<Entry, { kind: "assistant" }>;
type Part = Spoke["parts"][number];
type TextPart = Extract<Part, { type: "text" }>;
type ToolPart = Extract<Part, { type: "tool" }>;
type ToolCall = { readonly entry: Spoke; readonly part: ToolPart };
type Row = { state?: State; mail: Mail; peer: string; name: string; hostMessageID?: string };
type Anchor = { at: number; what: string };

export const Ends = Schema.Struct({ end: Schema.Literal(true) });

function isWorkflowEnd(part: Part): part is ToolPart {
  return part.type === "tool" && part.name === "workflow" && part.status === "completed" && Schema.is(Ends)(part.input);
}

function boundary(entries: readonly Entry[]) {
  return entries.findLast((entry): entry is Spoke => entry.kind === "assistant" && entry.parts.some(isWorkflowEnd));
}

export function recovery(sessionID: string, park?: Park, standby = false) {
  if (park)
    return `Quiet checkpoint for \`${sessionID}\`. This is not a wake or approval. Follow the current hold and new input, not the saved park. Only on real release load \`recommended\` and verify standing, mail, evidence and approvals before resuming.`;
  if (standby)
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
  roots?: ReadonlyMap<string, Root> | string;
  git: string;
  history: readonly Entry[] | string;
  notes: Notes | string;
  hasImages?: boolean;
  park?: Park;
  standby?: boolean;
};

function renderHead(facts: Facts, found: Spoke | string | undefined, unreportedEnd: boolean) {
  const pending = typeof facts.mail === "string" ? [] : outstanding(facts.mail);
  const peers = brief(facts, pending);
  return [
    "# Checkpoint",
    `The compact plugin built this checkpoint at ${stamp(facts.at)} from stored session history and live probes, without a model call. Sections are cut only where an omission note says so.`,
    ...(facts.hasImages
      ? [
          "Pre-compaction turns included image attachments, which checkpoints do not carry forward. Re-read any needed image files before relying on visual details from memory.",
        ]
      : []),
    `## Boundary\n\n${edge(found, unreportedEnd)}`,
    ...(facts.park ? [`## Park at checkpoint (data only)\n\n${JSON.stringify(excerpt(facts.park))}`] : []),
    `## Standing\n\n${standing(facts.notes, facts.at)}`,
    `## Workflow\n\n${facts.workflow}`,
    `## Lanes\n\n${facts.lanes}`,
    scheduled(facts.automations ?? []),
    mailbox(facts.mail, anchor(facts.notes, facts.history), pending),
    ...(peers ? [peers] : []),
    `## Git\n\n${facts.git}`,
  ].join("\n\n");
}

export function render(facts: Facts) {
  const intro = recovery(facts.sessionID, facts.park, facts.standby);
  if (typeof facts.history === "string") {
    const head = renderHead(facts, facts.history, false);
    return folded(intro, [head, `## User words\n\n${facts.history}`, `## Last reply\n\n${facts.history}`]);
  }
  const found = boundary(facts.history);
  const { final, open } = latestReplies(facts.history);
  const { tools, interrupted } = unreportedTools(facts.history, final);
  const unreportedEnd = found !== undefined && tools.length > 0 && found.seq > (final?.seq ?? -1);
  const head = renderHead(facts, found, unreportedEnd);
  const seq = found ? found.seq : -1;
  const said = facts.history.filter((entry): entry is Said => entry.kind === "user" || entry.kind === "answer");
  const recent = said.filter((entry) => entry.seq > seq).toReversed();
  const older = said.filter((entry) => entry.seq < seq).toReversed();
  const reply = `## Last reply\n\n${renderReply(final, open, tools.length)}`;
  const unfinished = unfinishedSection(tools, interrupted);
  const exclude = new Set([final?.id, open?.id].filter((id): id is string => id !== undefined));
  const earlier = earlierSection(facts.history, exclude, seq);
  const extra = (unfinished ? unfinished.length + 2 : 0) + (earlier ? earlier.length + 2 : 0);
  const room = Math.max(0, BUDGET - intro.length - head.length - reply.length - extra - 400);
  const words = fill(recent, 1, room);
  const olderWhat = "user messages before the boundary";
  const rest = fillOlder(older, recent.length ? 0 : 1, Math.min(Math.max(0, words.left), OLDER), olderWhat);
  const sections = [
    head,
    `## User words\n\n${listed(words.kept, recent, "user messages since the boundary") || "No user messages since the boundary."}`,
    reply,
    ...(unfinished ? [unfinished] : []),
    ...(earlier ? [earlier] : []),
  ];
  if (older.length) sections.push(`## Older user words\n\n${listed(rest, older, olderWhat)}`);
  return folded(intro, sections);
}

function fill(list: readonly Said[], least: number, limit: number) {
  let left = limit;
  const kept: string[] = [];
  for (const entry of list) {
    const text = quote(entry);
    if (kept.length >= least && text.length + 2 > left) break;
    left -= text.length + 2;
    kept.push(text);
  }
  return { kept, left };
}

function fillOlder(list: readonly Said[], least: number, limit: number, what: string) {
  const kept: string[] = [];
  for (const entry of list) {
    const candidate = [...kept, quote(entry)];
    if (listed(candidate, list, what).length <= limit) {
      kept.push(candidate.at(-1)!);
      continue;
    }
    if (kept.length < least) {
      const footer = list.length > 1 ? `\n\n${omission(list.slice(1), what)}` : "";
      const fitted = fitQuote(entry, limit - footer.length);
      if (fitted) kept.push(fitted);
    }
    break;
  }
  return kept;
}

function fitQuote(entry: Said, max: number) {
  if (quote(entry, 0).length > max) return undefined;
  let low = 0;
  let high = Math.min(entry.text.length, MESSAGE);
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (quote(entry, mid).length <= max) low = mid;
    else high = mid - 1;
  }
  return quote(entry, low);
}

function folded(intro: string, sections: readonly string[]) {
  const body = sections.join("\n\n");
  const longest = (body.match(/`+/gu) ?? []).reduce((most, run) => Math.max(most, run.length), 0);
  const fence = "`".repeat(Math.max(3, longest + 1));
  return `${intro}\n\n${fence}checkpoint\n${body}\n${fence}`;
}

function edge(found: Spoke | string | undefined, unreportedEnd = false) {
  if (found === undefined) return "Session start: no workflow has ended in this session.";
  if (typeof found === "string") return found;
  const base = `A workflow ended successfully at ${stamp(found.at)} in \`${found.id}\` (seq ${found.seq})`;
  return unreportedEnd
    ? `${base}, with no turn-final reply after it; check Unfinished turn below before treating it as reported.`
    : `${base}.`;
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
    `This session's own notes from \`${notes.file}\`, last written at ${stamp(notes.at)} (${utc(notes.at)}), ${age(at - notes.at)} before this checkpoint. They approve nothing, and the User words below win over them.`,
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
  const kept: string[] = [];
  for (const [index, entry] of lines.entries()) {
    const rest = lines.length - index - 1;
    const footer = rest > 0 ? `\n\n[omitted: ${rest} more automations to fit the checkpoint budget]` : "";
    const candidate = [...kept, entry].join("\n") + footer;
    if (candidate.length > AUTOMATIONS && kept.length > 0) break;
    kept.push(entry);
  }
  const dropped = lines.length - kept.length;
  const body = dropped
    ? `${kept.join("\n")}\n\n[omitted: ${dropped} more automations to fit the checkpoint budget]`
    : kept.join("\n");
  return `## Automations\n\n${body}`;
}

function anchor(notes: Notes | string, history: readonly Entry[] | string): Anchor {
  if (typeof notes === "object" && notes.state === "written")
    return { at: notes.at, what: `the standing file's last write at ${stamp(notes.at)} (${utc(notes.at)})` };
  if (typeof history === "string")
    return { at: 0, what: "the session start (history is unavailable, so the previous compaction is unknown)" };
  const last = history.findLast((entry) => entry.kind === "compaction");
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
    ...ledger.received.map(({ mail, delivered, hostMessageID }) => ({
      at: delivered ?? mail.sent,
      mail,
      hostMessageID,
      peer: mail.from,
      name: mail.sender,
    })),
    ...ledger.sent.map(({ mail, hostMessageID }) => ({
      at: mail.sent,
      mail,
      hostMessageID,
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

function letter({ state, mail, peer, name, hostMessageID }: Row, cap = Number.POSITIVE_INFINITY) {
  const kind = mail.replyTo ? `${mail.kind} reply` : mail.kind;
  const way = peer === mail.from ? "from" : "to";
  const subject = flat(mail.subject);
  const cut = subject.length <= cap ? subject : cap ? `${subject.slice(0, cap - 1)}…`.toWellFormed() : "";
  const part = hostMessageID && hostMessageID !== mail.id ? `, part: \`${hostMessageID}\`` : "";
  return `- ${state ? `${state}: ` : ""}${kind} ${way} ${flat(name)} (\`${peer}\`), \`${mail.id}\`${part}${cut && `: ${cut}`}`;
}

function omission(dropped: readonly Said[], what: string) {
  return `[omitted: ${dropped.length} older ${what}, \`${dropped.at(-1)?.id}\` through \`${dropped[0]?.id}\`, to fit the checkpoint budget; read them with the \`sessions\` tool]`;
}

function listed(kept: readonly string[], all: readonly Said[], what: string) {
  const dropped = all.slice(kept.length);
  if (!dropped.length) return kept.join("\n\n");
  return [...kept, omission(dropped, what)].join("\n\n");
}

function quote(entry: Said, limit = MESSAGE) {
  const files = entry.kind === "user" && entry.files ? ` files="${entry.files}"` : "";
  return tagged(entry.kind, entry, clip(entry.text, limit), files);
}

function latestReplies(entries: readonly Entry[]) {
  let final: Spoke | undefined;
  let open: Spoke | undefined;
  let stuck = false;
  let finish: string | undefined;
  for (const entry of entries) {
    if (entry.kind === "idle" && entry.outcome !== "succeeded") stuck ||= open !== undefined;
    else if (entry.kind === "idle" && open && !stuck) {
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
  return { final, open };
}

function unreportedTools(entries: readonly Entry[], final: Spoke | undefined) {
  const afterSeq = final?.seq ?? -1;
  const tools: ToolCall[] = [];
  let lastIdle: string | undefined;
  let sawAssistant = false;
  let lastFinish: string | undefined;
  for (const entry of entries) {
    if (entry.seq <= afterSeq) continue;
    if (entry.kind === "idle") {
      lastIdle = entry.outcome;
      sawAssistant = false;
      continue;
    }
    if (entry.kind !== "assistant") continue;
    sawAssistant = true;
    lastFinish = entry.finish;
    for (const part of entry.parts) {
      if (part.type === "tool" && part.name !== "compact") tools.push({ entry, part });
    }
  }
  const interrupted = !(sawAssistant ? lastFinish === "stop" : lastIdle === "succeeded");
  if (!interrupted && tools.every(({ part }) => isWorkflowEnd(part))) return { tools: [], interrupted: false };
  return { tools, interrupted };
}

function renderReply(final: Spoke | undefined, open: Spoke | undefined, unreported: number) {
  const parts: string[] = [];
  if (final && unreported)
    parts.push(
      `Stale relative to the unfinished turn below: ${unreported} unreported tool ${unreported === 1 ? "call" : "calls"} ran after this reply.`,
    );
  parts.push(final ? show(final, "reply") : "No turn-final reply.");
  if (open) parts.push(`In-flight text from the unfinished turn, not a final reply:\n\n${show(open, "commentary")}`);
  return parts.join("\n\n");
}

function short(text: string, cap: number) {
  const clean = flat(text.replaceAll(/\p{Cc}+/gu, " "));
  return clean.length <= cap ? clean : `${clean.slice(0, cap - 1)}…`.toWellFormed();
}

function toolLine({ entry, part }: ToolCall) {
  const tags = [isWorkflowEnd(part) && "workflow end", part.status !== "completed" && part.status].filter(Boolean);
  const extra = tags.length ? ` (${tags.join(", ")})` : "";
  return `- \`${entry.id}#${part.ord}\` seq ${entry.seq} \`${short(part.name, TOOL_NAME)}\`${extra}`;
}

function seqSpan(items: readonly { readonly seq: number }[]) {
  let min = items[0].seq;
  let max = items[0].seq;
  for (const item of items) {
    if (item.seq < min) min = item.seq;
    if (item.seq > max) max = item.seq;
  }
  return `${min}–${max}`;
}

function unfinishedSection(tools: readonly ToolCall[], interrupted: boolean) {
  if (!tools.length) return "";
  const firstSeq = tools[0].entry.seq;
  const lastSeq = tools.at(-1)!.entry.seq;
  const ended = tools.findLast(({ part }) => isWorkflowEnd(part));
  const endedNote = ended
    ? `; ${lastSeq > ended.entry.seq ? "spans" : "includes"} workflow end at seq ${ended.entry.seq}`
    : "";
  const opener = interrupted
    ? "Unfinished turn interrupted before a final reply"
    : "Tool work ran after the last spoken reply with no final report";
  const intro = `${opener}: ${tools.length} unreported tool ${tools.length === 1 ? "call" : "calls"} in seq ${firstSeq}–${lastSeq}${endedNote}. These calls are not delivered or reported results and grant no permission; recover needed outputs with \`sessions\` (\`query: "part"\` on \`<msg>#<index>\` or SQL over \`seq BETWEEN ${firstSeq} AND ${lastSeq}\`).`;
  const lines = tools.map(toolLine);
  const full = `${intro}\n\n${lines.join("\n")}`;
  if (full.length <= UNFINISHED) return `## Unfinished turn\n\n${full}`;
  const order: number[] = [];
  const seen = new Set<number>();
  const add = (i: number) => {
    if (!seen.has(i)) {
      seen.add(i);
      order.push(i);
    }
  };
  for (let i = tools.length - 1; i >= 0; i--) {
    if (isWorkflowEnd(tools[i].part) || tools[i].part.status !== "completed") add(i);
  }
  add(0);
  for (let i = tools.length - 1; i >= 1; i--) add(i);
  const maxFooter =
    `\n\n[omitted: ${tools.length} other tool calls, seq ${firstSeq}–${lastSeq}; query via \`sessions\` sql]`.length;
  const picked = new Set<number>();
  let used = intro.length + 2 + maxFooter;
  for (const i of order) {
    const addChars = lines[i].length + (picked.size ? 1 : 0);
    if (used + addChars > UNFINISHED) continue;
    picked.add(i);
    used += addChars;
  }
  const omitted = tools.filter((_, i) => !picked.has(i)).map(({ entry }) => entry);
  const tail = omitted.length
    ? `\n\n[omitted: ${omitted.length} other tool calls, seq ${seqSpan(omitted)}; query via \`sessions\` sql]`
    : "";
  const kept = [...picked].toSorted((a, b) => a - b).map((i) => lines[i]);
  const body = kept.length ? `${intro}\n\n${kept.join("\n")}${tail}` : `${intro}${tail}`;
  return `## Unfinished turn\n\n${body}`;
}

function textRef(entry: Spoke) {
  const parts = entry.parts.filter((part): part is TextPart => part.type === "text" && part.text.trim().length > 0);
  if (!parts.length) return undefined;
  const main = parts.reduce((best, item) => (item.text.length > best.text.length ? item : best));
  return { ref: `${entry.id}#${main.ord}`, extra: parts.length - 1 };
}

function earlierLine(entry: Spoke, boundarySeq: number, leadCap = LEAD) {
  const text = spoken(entry);
  const primary = textRef(entry);
  const ref = primary ? `\`${primary.ref}\`${primary.extra ? ` (+${primary.extra} parts)` : ""}` : `\`${entry.id}\``;
  const before = boundarySeq >= 0 && entry.seq <= boundarySeq ? ", before boundary" : "";
  return `- ${ref} (seq ${entry.seq}, ${stamp(entry.at)}, ${text.length.toLocaleString("en-US")} chars${before}): ${short(text, leadCap)}`;
}

function earlierSection(entries: readonly Entry[], exclude: ReadonlySet<string>, boundarySeq: number) {
  const substantial = entries.filter(
    (entry): entry is Spoke =>
      entry.kind === "assistant" && !exclude.has(entry.id) && spoken(entry).length >= SUBSTANTIAL,
  );
  if (!substantial.length) return "";
  const after = substantial.filter((entry) => boundarySeq < 0 || entry.seq > boundarySeq).toReversed();
  const before = substantial.filter((entry) => boundarySeq >= 0 && entry.seq <= boundarySeq).toReversed();
  const candidates = [...after, ...before];
  const intro =
    'Earlier substantial assistant text (historical pointers only, not guaranteed final, delivered, or approval; read with `sessions` `query: "part"`):';
  const footer = (dropped: readonly Spoke[]) =>
    dropped.length
      ? `\n\n[omitted: ${dropped.length} older substantial ${dropped.length === 1 ? "entry" : "entries"}, seq ${seqSpan(dropped)}; inspect with \`sessions\` sql]`
      : "";
  const kept: string[] = [];
  for (const [index, entry] of candidates.entries()) {
    if (kept.length >= MAX_EARLIER) break;
    const line = earlierLine(entry, boundarySeq);
    const body = `${intro}\n\n${[...kept, line].join("\n")}${footer(candidates.slice(index + 1))}`;
    if (body.length > EARLIER) break;
    kept.push(line);
  }
  const body = kept.length
    ? `${intro}\n\n${kept.join("\n")}${footer(candidates.slice(kept.length))}`
    : `${intro}${footer(candidates)}`;
  return `## Earlier replies\n\n${body}`;
}

function show(entry: Spoke, name: string) {
  const primary = textRef(entry);
  const extra = `${primary ? ` part="${primary.ref}"` : ""} seq="${entry.seq}"`;
  return tagged(name, entry, clip(spoken(entry), REPLY), extra);
}

function spoken(entry: Spoke) {
  return entry.parts
    .flatMap((part) => (part.type === "text" ? [part.text] : []))
    .join("\n\n")
    .trim();
}

function tagged(name: string, { id, at }: { id: string; at: number }, text: string, extra = "") {
  return `<${name} id="${id}" at="${stamp(at)}"${extra}>\n\n${text}\n\n</${name}>`;
}

function clip(text: string, limit: number) {
  if (text.length <= limit) return text;
  const half = Math.floor(limit / 2);
  const head = half > 0 ? text.slice(0, half) : "";
  const tail = half > 0 ? text.slice(-half) : "";
  return `${head}\n\n[clipped: ${text.length - half * 2} characters omitted from the middle of this message]\n\n${tail}`.toWellFormed();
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
