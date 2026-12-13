import type { Ledger, Open } from "../mail/mail.ts";

const DAY = 86_400_000;
const LIMIT = 1_000;
const heading = "## Peers";

export type Root = { name: string; on?: string };
type Snapshot = {
  sessionID: string;
  at: number;
  roots?: ReadonlyMap<string, Root> | string;
  mail: Ledger | string;
};

function exchanges(ledger: Ledger, at: number, eligible: (id: string) => boolean) {
  const peers = new Map<string, { sent: Set<number>; received: Set<number> }>();
  for (const way of ["sent", "received"] as const) {
    for (const { mail, parked } of ledger[way]) {
      if (parked || mail.sent < at - 7 * DAY || mail.sent > at) continue;
      const id = way === "sent" ? mail.to : mail.from;
      if (!eligible(id)) continue;
      let days = peers.get(id);
      if (!days) {
        days = { sent: new Set(), received: new Set() };
        peers.set(id, days);
      }
      days[way].add(Math.floor(mail.sent / DAY));
    }
  }
  return [...peers]
    .map(([id, { sent, received }]) => ({ id, days: sent.intersection(received).size }))
    .filter(({ days }) => days >= 2)
    .toSorted((a, b) => b.days - a.days || a.id.localeCompare(b.id))
    .slice(0, 2);
}

export function brief({ sessionID, at, roots, mail }: Snapshot, pending: readonly Open[]) {
  if (typeof roots === "string") return `${heading}\n\nUnavailable: session metadata could not be read.`;
  if (!roots?.has(sessionID)) return "";
  const label = (id: string) => {
    const name = roots.get(id)?.name;
    return name ? `\`${id}\` ${JSON.stringify(name)}` : `\`${id}\``;
  };
  const on = roots.get(sessionID)?.on;
  const waiting = [...roots]
    .filter(([id, root]) => id !== sessionID && root.on === sessionID)
    .map(([id]) => id)
    .toSorted();
  const lines: string[] = [];
  if (on && on !== sessionID && roots.has(on)) lines.push(`- You wait on: ${label(on)}`);
  for (const id of waiting) lines.push(`- Waiting on you: ${label(id)}`);
  if (typeof mail !== "string") {
    const skip = new Set([sessionID, on, ...waiting, ...pending.map((item) => item.peer)]);
    const eligible = (id: string) => roots.has(id) && !skip.has(id);
    for (const { id, days } of exchanges(mail, at, eligible))
      lines.push(
        `- Possible collaborator (advisory): ${label(id)}. Two-way mail on ${days} UTC dates in the last 7 days.`,
      );
  }
  return bounded(lines, typeof mail === "string");
}

function bounded(lines: string[], missing: boolean) {
  if (!lines.length && !missing) return "";
  const intro = [
    heading,
    "Snapshot only. Waits reflect blocked parks. Titles are labels. Do not send mail, wake a session, or infer approval or completion from this list.",
    ...(missing ? ["Unavailable: collaborator hints need mail."] : []),
  ].join("\n\n");
  let text = `${intro}\n`;
  for (const [index, line] of lines.entries()) {
    const rest = lines.length - index - 1;
    const footer = rest ? `\n[omitted: ${rest} more peer links]` : "";
    if (text.length + 1 + line.length + footer.length > LIMIT) return `${text}\n[omitted: ${rest + 1} more peer links]`;
    text += `\n${line}`;
  }
  return text.trimEnd();
}
