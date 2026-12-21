import { Model } from "@opencode/schema/model";
import { Option, Schema } from "effect";
import { spent, unavailable } from "../lanes/pick.ts";
import { opened } from "../mail/store.ts";
import { usageProvider } from "../usage/providers.ts";
import type { Status } from "../usage/rpc.ts";
import { locked } from "../hyprd/socket.ts";
import { readUsageStatus } from "../usage/status.ts";
import { WEEK_MS } from "../usage/types.ts";
import type { missing } from "./model.ts";
import { label, Park, validReason, when, type Asked, type Wake } from "./park.ts";
import { problem } from "./proof.ts";
import { tag } from "./tags.ts";

type Catalog = Parameters<typeof missing>[0];

type Ask = {
  readonly why?: string;
  readonly next?: string;
  readonly note?: string;
  readonly wake?: typeof Asked.Type;
  readonly resume?: boolean;
};

export function draft({ why, next, note, wake, resume }: Ask) {
  const reason = why?.trim() ?? "";
  const step = next?.trim();
  if (!validReason(reason))
    throw new Error(
      "session_park: give a short, nonblank `why` on one line (at most 120 Unicode characters). Put the next action in `next`.",
    );
  if (!step || !wake) throw new Error("session_park: pass why, next, and wake, or clear: true");
  if (note && Array.from(note).length > 500) throw new Error("session_park: limit note to 500 Unicode characters");
  const settled = settle(wake);
  return {
    why: reason,
    next: step,
    ...(note ? { note } : {}),
    wake: settled,
    resume: settled.kind === "wait" || (resume ?? (settled.kind === "usage" || settled.kind === "council")),
  };
}

export async function build(input: Ask, by: string, models: () => Promise<Catalog>) {
  const park = draft(input);
  const settled = park.wake;
  if (settled.kind === "usage") {
    const provider = (await readUsageStatus()).providers.find(({ id }) => id === settled.provider);
    if (!provider?.windows.some((window) => window.period === WEEK_MS))
      throw new Error(`session_park: usage provider "${settled.provider}" has no weekly window, so it can never wake`);
  }
  if (settled.kind === "council") {
    const listed = await models();
    for (const seat of settled.seats) {
      const problem = unavailable(listed, Model.Ref.parse(seat));
      if (problem) throw new Error(`session_park: council seat "${seat}" is unusable: ${problem}`);
    }
  }
  const wake = "at" in settled ? { ...settled, at: Math.ceil(settled.at) } : settled;
  return { ...park, wake, at: Date.now(), by };
}

function settle(wake: typeof Asked.Type): Exclude<Wake, { kind: "wait" }> | { kind: "wait"; at: number } {
  if (wake.kind === "usage" && !usageProvider(wake.provider))
    throw new Error(`session_park: no usage provider "${wake.provider}"`);
  if (wake.kind === "council") {
    if (!wake.seats.length) throw new Error("session_park: a council wake needs seats");
    for (const seat of wake.seats) Model.Ref.parse(seat);
  }
  if (wake.kind === "dependency") {
    const on = wake.on.trim();
    if (!on) throw new Error("session_park: a dependency wake needs `on`, the condition it waits for");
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

export async function parks(store: string, models: () => Promise<Catalog>, kind?: Wake["kind"]) {
  let status: Promise<Status> | undefined;
  const usage = () => (status ??= readUsageStatus());
  let listed: Promise<Catalog> | undefined;
  const catalog = () => (listed ??= models());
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
        : judge(park.wake, { id: row.blocker, title: row.peer }, usage, catalog);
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

async function judge(
  wake: Wake,
  peer: { id: string | null; title: string | null },
  usage: () => Promise<Status>,
  catalog: () => Promise<Catalog>,
) {
  switch (wake.kind) {
    case "manual":
      return { due: false, because: "manual: ready to revisit" };
    case "wait":
      return { due: false, because: label(wake) };
    case "dependency":
      return { due: false, because: `waiting for confirmation: ${wake.on}` };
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
    case "council": {
      let listed: Catalog;
      try {
        listed = await catalog();
      } catch (error) {
        return { due: false, because: error instanceof Error ? error.message : String(error) };
      }
      const readings = await Promise.all(
        wake.seats.map(async (seat) => ({
          seat,
          why: await spent(seat, listed).catch((error: unknown) =>
            error instanceof Error ? error.message : String(error),
          ),
        })),
      );
      const capped = readings.find(({ why }) => why);
      return capped
        ? { due: false, because: `${capped.seat}: ${capped.why}` }
        : { due: true, because: "council seats open" };
    }
  }
}
