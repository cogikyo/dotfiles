import type { Plugin } from "@opencode/plugin/effect";
import { Effect, Option, Schema, Struct } from "effect";
import { opened } from "../mail/store.ts";
import { Input } from "./offer.ts";
import { foreign, Owner, self } from "./owner.ts";
import type { Entry } from "./pending.ts";
import { Row } from "./set.ts";

const prefix = "offer2/";
const namespace = `plugin:${Buffer.from("publish", "utf16le").swap16().toString("hex")}:`;
export const grace = 2 * 60 * 1000;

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
});
export type Saved = typeof Saved.Type;
const decode = Schema.decodeUnknownOption(Saved, { onExcessProperty: "error" });

const owner = `
  SELECT owner ->> '$.pid' AS pid, owner ->> '$.started' AS started
  FROM (SELECT CASE WHEN json_valid(value) THEN value -> '$.owner' END AS owner FROM kv WHERE key = ?)`;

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
  const write = (entry: Entry) =>
    Effect.suspend(() => {
      const { context, busy, startedAt, input, rows } = entry;
      const row: Saved = {
        messageID: context.messageID,
        callID: context.id,
        busy,
        startedAt,
        input,
        rows,
        owner: self(),
      };
      return storage.set(prefix + context.sessionID, structuredClone(row));
    }).pipe(Effect.tap(() => Effect.sync(() => orphans.delete(entry.context.sessionID))));

  const read = (sessionID: string) =>
    storage
      .get(prefix + sessionID)
      .pipe(
        Effect.map((value) =>
          value === undefined ? undefined : Option.getOrElse(decode(value), () => "unreadable" as const),
        ),
      );

  const remove = (sessionID: string) => storage.remove(prefix + sessionID);

  const list = Effect.fn("publish.saved")(function* () {
    const found: string[] = [];
    let after: string | undefined;
    do {
      const page = yield* storage.scan({ prefix, after, limit: 1000 });
      found.push(...page.entries.map(({ key }) => key.slice(prefix.length)));
      after = page.next;
    } while (after);
    return found;
  });
  return { write, read, remove, list };
}
