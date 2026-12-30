import { Option, Schema } from "effect";
import { opened } from "../mail/store.ts";
import { usageProvider } from "../usage/providers.ts";
import type { Status } from "../usage/rpc.ts";
import { locked } from "../hyprd/socket.ts";
import { readUsageStatus } from "../usage/status.ts";
import { WEEK_MS } from "../usage/types.ts";
import { fits, label, Park, validReason, when, type Asked, type Wake } from "./park.ts";
import { problem } from "./proof.ts";
import { tag } from "./tags.ts";

type Ask = {
  readonly why?: string;
  readonly next?: string;
  readonly topic?: Park["topic"];
  readonly note?: string;
  readonly wake?: typeof Asked.Type;
  readonly resume?: boolean;
};

export function draft({ why, next, topic, note, wake, resume }: Ask) {
  const reason = why?.trim() ?? "";
  const step = next?.trim();
  if (!validReason(reason))
    throw new Error(
      "session_park: give a short, nonblank `why` on one line (at most 120 Unicode characters). Put the next action in `next`.",
    );
  if (!step || !wake) throw new Error("session_park: pass why, next, and wake, or clear: true");
  if (note && !fits(note)) throw new Error("session_park: limit note to 32 KiB");
  const settled = settle(wake);
  return {
    why: reason,
    next: step,
    ...(topic && { topic }),
    ...(note ? { note } : {}),
    wake: settled,
    resume: resume ?? settled.kind === "usage",
  };
}

export async function build({ wake: asked, ...input }: Ask, by: string, wait?: number) {
  const now = Date.now();
  const check = wait === undefined ? undefined : now + wait;
  const undated = check !== undefined && asked?.kind === "time" && asked.at === undefined;
  const park = draft({ ...input, wake: undated ? { kind: "time", at: check } : asked });
  const settled = park.wake;
  if (settled.kind === "usage") {
    const provider = (await readUsageStatus()).providers.find(({ id }) => id === settled.provider);
    if (!provider?.windows.some((window) => window.period === WEEK_MS))
      throw new Error(`session_park: usage provider "${settled.provider}" has no weekly window, so it can never wake`);
  }
  const wake = "at" in settled ? { ...settled, at: Math.ceil(settled.at) } : settled;
  return { ...park, wake, at: now, by, ...(check !== undefined && { check }) };
}

function settle(wake: typeof Asked.Type): Exclude<Wake, { kind: "wait" }> | { kind: "wait"; at: number } {
  if (wake.kind === "usage" && !usageProvider(wake.provider))
    throw new Error(`session_park: no usage provider "${wake.provider}"`);
  if (wake.kind === "dependency") {
    const on = wake.on.trim();
    if (!on) throw new Error("session_park: a dependency wake needs `on`, the condition it waits for");
    return { ...wake, on };
  }
  if (wake.kind === "review") {
    const on = wake.on.trim();
    if (!on) throw new Error("session_park: an external review needs `on`, who or what is reviewing");
    return { ...wake, on };
  }
  if (wake.kind === "blocked") {
    const condition = wake.condition.trim();
    if (!condition || condition.length > 3000)
      throw new Error("session_park: blocked needs the exact completion condition (1–3000 characters)");
    return { ...wake, condition };
  }
  if (wake.kind === "check" && !wake.command.trim())
    throw new Error("session_park: check needs an authorized read-only test");
  if (wake.kind !== "time" && wake.kind !== "soak" && wake.kind !== "wait") return wake;
  if (wake.kind === "time" && wake.at === undefined)
    throw new Error("session_park: give the date in `wake.at`. Only an Owner or PM can leave it out, to park itself");
  const now = Date.now();
  const value = wake.at ?? now + 30 * 60_000;
  const at = typeof value === "number" ? value : Date.parse(value);
  if (!Number.isFinite(new Date(at).getTime()))
    throw new Error(`session_park: wake.at "${value}" is not an ISO time or ms epoch`);
  if (wake.kind === "wait" && at < now + 60_000)
    throw new Error("session_park: set `wake.at` at least one minute from now or omit it for a 30-minute wait");
  return { kind: wake.kind, at };
}

const found = `
  SELECT session.id, session.title, session.directory, json_extract(session.metadata, '$.park') AS park,
    blocker.id AS blocker, blocker.title AS peer
  FROM session_v2 session
  LEFT JOIN session_v2 blocker ON blocker.id = json_extract(session.metadata, '$.park.wake.on')
  WHERE session.parent_id IS NULL AND json_extract(session.metadata, '$.park') IS NOT NULL`;

type Found = {
  id: string;
  title: string | null;
  directory: string;
  park: string;
  blocker: string | null;
  peer: string | null;
};

const decode = Schema.decodeUnknownOption(Schema.fromJsonString(Park));

export async function parks(store: string, kind?: Wake["kind"]) {
  let status: Promise<Status> | undefined;
  const usage = () => (status ??= readUsageStatus());
  const rows = opened(store, (db) => db.query<Found, []>(found).all());
  return Promise.all(
    rows.flatMap((row) => {
      const marked = tag(row.title ?? undefined);
      const park = Option.getOrUndefined(decode(row.park));
      if (!park || marked?.state || marked?.flags.includes("refusals")) return [];
      if (kind && park.wake.kind !== kind) return [];
      const issue = problem(store, row.id, park);
      const verdict = issue
        ? Promise.resolve({
            due: true,
            because: `REPAIR ONLY: Park proof ${issue}. Keep parked. Inspect the registered check and its delivery; do not clear or resume.`,
          })
        : judge(park.wake, { id: row.blocker, title: row.peer }, usage);
      return verdict.then((result) => ({
        id: row.id,
        title: row.title ?? "",
        directory: row.directory,
        park,
        ...result,
      }));
    }),
  );
}

async function judge(wake: Wake, peer: { id: string | null; title: string | null }, usage: () => Promise<Status>) {
  switch (wake.kind) {
    case "manual":
      return { due: false, because: "manual: ready to revisit" };
    case "wait":
      return { due: false, because: label(wake) };
    case "dependency":
      return { due: false, because: `waiting for confirmation: ${wake.on}` };
    case "review":
      return { due: false, because: `external review: ${wake.on}. Cullyn, an Owner or a PM clears it.` };
    case "work":
      return { due: false, because: "waiting for Cullyn to say he's back on paid work" };
    case "personal":
      return { due: false, because: "waiting for Cullyn to say he's on personal time" };
    case "backburner":
      return { due: false, because: "backburner: pair with related work" };
    case "check":
      return { due: false, because: "PM must verify the authorized test through the guarded shell" };
    case "qa": {
      if (wake.on === "phone") return { due: false, because: "shows on the phone's Parked list" };
      const state = await locked();
      if (state === undefined) return { due: false, because: "desk lock state unknown" };
      return state ? { due: false, because: "desk is locked" } : { due: true, because: "you're at the desk" };
    }
    case "time":
    case "soak":
      return Date.now() >= wake.at
        ? { due: true, because: `${when(wake.at)} passed` }
        : { due: false, because: label(wake) };
    case "blocked":
      if (wake.request && (!peer.id || tag(peer.title ?? undefined)?.state))
        return { due: true, because: `blocker closed or gone; verify before clearing: ${wake.condition}` };
      if (!peer.id) return { due: true, because: "blocker gone" };
      const marked = tag(peer.title ?? undefined);
      if (marked?.state) return { due: true, because: "blocker closed" };
      const shown = marked?.flags.includes("refusals") ? peer.id : (peer.title ?? peer.id);
      return { due: false, because: `waiting on ${shown}` };
    case "usage": {
      const provider = (await usage()).providers.find(({ id }) => id === wake.provider);
      if (!provider) return { due: false, because: `no usage for ${wake.provider}` };
      if (provider.overclock?.on) return { due: true, because: `${wake.provider} overclock on` };
      const verdicts = provider.windows
        .filter((window) => window.current && window.period === WEEK_MS)
        .map((window) => window.projection?.verdict ?? "unknown");
      const short = verdicts.find((verdict) => verdict !== "spare");
      if (verdicts.length && !short) return { due: true, because: `${wake.provider} weekly spare` };
      return { due: false, because: `${wake.provider} weekly ${short ?? "unknown"}` };
    }
  }
}
