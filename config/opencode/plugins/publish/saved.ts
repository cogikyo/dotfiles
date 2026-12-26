import type { Plugin } from "@opencode/plugin/effect";
import { Effect, Option, Schema, Struct } from "effect";
import { opened } from "../mail/store.ts";
import { Input } from "./offer.ts";
import { foreign, Owner, self } from "./owner.ts";
import type { Entry } from "./pending.ts";
import { scan } from "./scan.ts";
import { Row } from "./set.ts";

const prefix = "offer2/";
const card = (sessionID: string) => `card/${sessionID}`;
const withdrawal = (sessionID: string) => `withdrawn/${sessionID}`;
const recorded = Schema.is(
  Schema.Struct({ messageID: Schema.String, callID: Schema.String, formID: Schema.NonEmptyString }),
);
const namespace = `plugin:${Buffer.from("publish", "utf16le").swap16().toString("hex")}:`;
export const grace = 2 * 60 * 1000;
export const lasts = 60 * 60 * 1000;

const ORPHANS = Symbol.for("opencode.publish.orphans");
const host = globalThis as typeof globalThis & { [ORPHANS]?: Map<string, number> };
const orphans = (host[ORPHANS] ??= new Map());

const Saved = Schema.Struct({
  messageID: Schema.NonEmptyString,
  callID: Schema.NonEmptyString,
  busy: Schema.Int,
  startedAt: Schema.Int,
  input: Input,
  rows: Schema.Array(Schema.Struct(Struct.omit(Row.fields, ["state", "go"]))),
  owner: Owner,
  until: Schema.optionalKey(Schema.Int),
});
export type Saved = typeof Saved.Type;
const decode = Schema.decodeUnknownOption(Saved, { onExcessProperty: "error" });

const owner = `
  SELECT owner ->> '$.pid' AS pid, owner ->> '$.started' AS started
  FROM (SELECT CASE WHEN json_valid(value) THEN value -> '$.owner' END AS owner,
    CASE WHEN json_valid(value) THEN value -> '$.until' END AS until FROM kv WHERE key = ?)
  WHERE until IS NULL`;

export function holding(file: string, sessionID: string) {
  try {
    const found = opened(file, (db) => db.query<Owner, [string]>(owner).get(`${namespace}${prefix}${sessionID}`));
    if (!found || foreign(found)) {
      orphans.delete(sessionID);
      return found ? "foreign" : undefined;
    }
  } catch {
    return "saved";
  }
  const since = orphans.get(sessionID) ?? Date.now();
  orphans.set(sessionID, since);
  return Date.now() - since < grace ? "saved" : undefined;
}

export function saves({ storage }: Pick<Plugin.Context, "storage">) {
  const write = (entry: Entry, until?: number) =>
    Effect.gen(function* () {
      const { context, busy, startedAt, input, rows } = entry;
      const row: Saved = {
        messageID: context.messageID,
        callID: context.id,
        busy,
        startedAt,
        input,
        rows,
        owner: self(),
        ...(until && { until }),
      };
      if (until && entry.form)
        yield* storage.set(card(context.sessionID), {
          messageID: context.messageID,
          callID: context.id,
          formID: entry.form.id,
        });
      yield* storage.set(prefix + context.sessionID, structuredClone(row));
    }).pipe(Effect.tap(() => Effect.sync(() => orphans.delete(entry.context.sessionID))));

  const read = (sessionID: string) =>
    storage
      .get(prefix + sessionID)
      .pipe(
        Effect.map((value) =>
          value === undefined ? undefined : Option.getOrElse(decode(value), () => "unreadable" as const),
        ),
      );

  const lost = (sessionID: string) =>
    read(sessionID).pipe(
      Effect.map((saved) => (saved && saved !== "unreadable" && (saved.until ?? 0) > Date.now() ? saved : undefined)),
    );

  const form = (sessionID: string, saved: Saved) =>
    storage
      .get(card(sessionID))
      .pipe(
        Effect.map((value) =>
          recorded(value) && value.messageID === saved.messageID && value.callID === saved.callID
            ? value.formID
            : undefined,
        ),
      );

  const remove = (sessionID: string) =>
    storage.remove(prefix + sessionID).pipe(Effect.andThen(storage.remove(card(sessionID))));

  const withdraw = (sessionID: string) =>
    storage.set(withdrawal(sessionID), true).pipe(Effect.andThen(remove(sessionID)));
  const withdrawn = (sessionID: string) => storage.get(withdrawal(sessionID));
  const clearWithdrawal = (sessionID: string) => storage.remove(withdrawal(sessionID));

  const list = () =>
    scan(storage, prefix).pipe(Effect.map((entries) => entries.map(({ key }) => key.slice(prefix.length))));
  return { write, read, lost, form, remove, withdraw, withdrawn, clearWithdrawal, list };
}
