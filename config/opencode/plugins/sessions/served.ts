import type { Plugin } from "@opencode/plugin";
import type { Session } from "@opencode/schema/session";
import { Effect, Option, Schema } from "effect";
import { opened } from "../mail/store.ts";
import { usageProviders } from "../usage/providers.ts";
import { claude as claudeIDs } from "./roles.ts";
import { namespace } from "./snooze/key.ts";
import { writes } from "./writes.ts";

const prefix = "served/";
const enqueue = writes("opencode.sessions.served");
const Saved = Schema.Struct({ providerID: Schema.String, account: Schema.String, at: Schema.Finite });
const decode = Schema.decodeUnknownOption(Schema.fromJsonString(Saved));
const read = (raw: string | null) => (raw === null ? undefined : Option.getOrNull(decode(raw)));
const openaiCards = new Set<string>([usageProviders.openai.id, usageProviders.openaiTrend.id]);

type Turn = { sessionID: Session.ID; kind: string; model: { providerID: string } };
type Store = Pick<Plugin.Context["storage"], "set" | "remove"> & {
  session: (sessionID: Session.ID) => Promise<{ parentID?: string }>;
};

export function serving(store: Store, log: (effect: Effect.Effect<void>) => void) {
  const update = (id: string, work: () => Promise<void>) =>
    void enqueue(id, work).catch((error: unknown) =>
      log(Effect.logWarning("sessions: served account storage failed", { sessionID: id, error: String(error) })),
    );
  return {
    accept({ sessionID, kind, model }: Turn, account: string) {
      if (kind !== "primary") return;
      const saved = { providerID: model.providerID, account, at: Date.now() };
      update(sessionID, async () => {
        const session = await store.session(sessionID);
        if (!session.parentID) await store.set(prefix + sessionID, saved);
      });
    },
    forget(id: string) {
      update(id, () => store.remove(prefix + id));
    },
  };
}

type Row = { id: string; selected: string | null; guard: string | null; anthropic: string | null };
const query = `
  SELECT s.id, s.model ->> '$.providerID' AS selected, g.value AS guard, a.value AS anthropic
  FROM json_each(?1) r CROSS JOIN session_v2 s ON s.id = r.value
  LEFT JOIN kv g ON g.key = ?2 || s.id
  LEFT JOIN kv a ON a.key = ?3 || s.id
  WHERE s.parent_id IS NULL`;

function latest({ selected, guard, anthropic }: Row) {
  if (!selected) return;
  const codex = read(guard);
  const claude = read(anthropic);
  if (codex === null || claude === null) return;
  if (selected === usageProviders.openai.id) {
    if (codex && codex.at > (claude?.at ?? 0) && codex.providerID === selected && openaiCards.has(codex.account))
      return codex.account;
  } else if (
    claude &&
    claude.at > (codex?.at ?? 0) &&
    [selected, claude.providerID, claude.account].every((id) => claudeIDs.has(id))
  )
    return claude.account;
}

export const accounts = (file: string, roots: readonly string[]) =>
  opened(file, (db) => {
    const rows = db
      .query<Row, [string, string, string]>(query)
      .all(JSON.stringify(roots), namespace("openai-guard") + prefix, namespace("anthropic") + prefix);
    return Object.fromEntries(
      rows.flatMap((row) => {
        const account = latest(row);
        return account ? [[row.id, account]] : [];
      }),
    );
  });
