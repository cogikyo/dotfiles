import { Rpc } from "@opencode/plugin/rpc";
import { Schema } from "effect";
import { At, RootID } from "../focus/rpc.ts";
import { Named } from "../sessions/roles.ts";
import { draft, How, notice, Rank, Seq, subscription, What } from "./events.ts";
import { Name, shown } from "./policy.ts";

const ids = Schema.Array(RootID).check(Schema.isMaxLength(500));
const optional = Schema.optionalKey;
const dated = { at: At, id: RootID };
export const Reactions = optional(
  Schema.Array(
    Schema.Struct({
      what: What,
      total: Schema.Int,
      ids: Schema.Array(RootID).check(Schema.isMaxLength(20)),
    }),
  ).check(Schema.isMaxLength(8)),
);
const voters = Schema.Array(RootID).check(Schema.isMaxLength(100));
export const Votes = optional(
  Schema.Struct({ up: voters, down: voters, up_total: Schema.Int, down_total: Schema.Int }),
);
export const Subscribers = Schema.Struct({
  total: Schema.Int,
  people: Schema.Int,
  rows: Schema.Array(Schema.Struct({ ...dated, ...subscription })).check(Schema.isMaxLength(100)),
});
export const Mix = Schema.Struct({
  standard: Schema.Int,
  important: Schema.Int,
  urgent: Schema.Int,
  woke: Schema.Int,
  interrupted: Schema.Int,
});
const message = { seq: Schema.Int, author: RootID, at: At, text: Schema.String, ...notice, reactions: Reactions };
const version = { ...message, version: Schema.Int };
const recent = <R extends Schema.Top>(row: R) =>
  Schema.Struct({ total: Schema.Int, rows: Schema.Array(row).check(Schema.isMaxLength(20)) });
const Topic = Schema.Struct({
  name: Name,
  life: optional(Seq),
  subscribers: optional(Subscribers),
  levels: optional(Mix),
  ...shown,
  tagline: optional(Schema.String),
  headline: optional(Schema.String),
  keeper: RootID,
  last: At,
  until: optional(At),
  recheck: optional(At),
  note: optional(
    Schema.Struct({ ...version, source: Schema.String, sooner: optional(Schema.String), seen: ids, rank: Rank }),
  ),
  versions: Schema.Array(Schema.Struct(version)).check(Schema.isMaxLength(10)),
  versions_omitted: Schema.Int,
  waiting: Schema.Array(
    Schema.Struct({ id: RootID, on: optional(RootID), condition: optional(Schema.String), since: optional(At) }),
  ).check(Schema.isMaxLength(200)),
  active: ids,
  posts: Schema.Array(
    Schema.Struct({
      ...message,
      state: draft.state,
      seen: ids,
      on: draft.on,
      reply: optional(Seq),
      to: draft.to,
      idea: draft.idea,
      votes: Votes,
    }),
  ).check(Schema.isMaxLength(100)),
  posts_omitted: Schema.Int,
  joins: recent(Schema.Struct({ ...dated, why: Schema.String, from: optional(RootID) })),
  letters: recent(Schema.Struct({ at: At, from: RootID, to: RootID, subject: Schema.String })),
  handed: recent(Schema.Struct(dated)),
  looked: recent(Schema.Struct({ ...dated, how: How })),
});
export type Topic = typeof Topic.Type;

const Person = Schema.Struct({
  title: Schema.NullOr(Schema.String),
  role: optional(Schema.Literals([...Named.literals, "ongoing"])),
  closed: optional(Schema.Literal(true)),
});
const Body = Schema.Struct({
  space: Schema.Literal("personal"),
  people: Schema.Record(RootID, Person).check(Schema.isMaxProperties(2000)),
  topics: Schema.Array(Topic).check(Schema.isMaxLength(200)),
  pulse: optional(
    Schema.Struct({
      since: Schema.Int,
      through: Schema.Int,
      rows: Schema.Array(
        Schema.Struct({
          id: Seq,
          at: At,
          topic: Name,
          life: Seq,
          session: RootID,
          to: optional(RootID),
          act: Schema.Literals([
            "post",
            "note",
            "comment",
            "react",
            "vote",
            "subscribe",
            "unsubscribe",
            "alert",
            "mail",
          ]),
        }),
      ).check(Schema.isMaxLength(200)),
    }),
  ),
  days: Schema.Array(
    Schema.Struct({
      day: Schema.String,
      channels: optional(Schema.Int),
      mail: Schema.Int,
      boards: optional(Schema.Int),
    }),
  ).check(Schema.isMaxLength(7)),
  last24h: Schema.Struct({ active: Schema.Int, channels: Schema.Int, mail: Schema.Int, boards: Schema.Int }),
});
export const body = Schema.decodeUnknownSync(Body);
export const Snapshot = Schema.Struct({
  at: At,
  rev: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)),
  ...Body.fields,
});
export type Snapshot = typeof Snapshot.Type;

const empty = Schema.toStandardSchemaV1(Schema.Struct({}));
export const api = Rpc.define({
  id: "commons",
  methods: { snapshot: { input: empty, output: Schema.toStandardSchemaV1(Snapshot) } },
  events: { changed: { schema: empty } },
});
