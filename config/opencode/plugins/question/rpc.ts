import { Rpc } from "@opencode/plugin/rpc";
import { Schema } from "effect";

export const caps = {
  header: 40,
  text: 500,
  context: 1500,
  command: 1500,
  cwd: 512,
  options: 8,
  label: 60,
  description: 200,
  answer: 2000,
  why: 200,
  preview: 280,
  images: 4,
  image: 8 * 1024 * 1024,
  asks: 6,
  asker: 12,
  root: 40,
  rows: 200,
  reply: 224 * 1024,
  title: 120,
  ref: 128,
} as const;

export const id = /^qst_[A-Za-z0-9]{8,60}$/u;

const noNul = Schema.isPattern(/^[^\0]*$/u, { expected: "text without NUL" });

export const Text = (max?: number) =>
  max === undefined ? Schema.String.check(noNul) : Schema.String.check(Schema.isMaxCodePoints(max), noNul);

export const Prose = (max: number) =>
  Schema.String.check(
    Schema.isMaxCodePoints(max),
    Schema.isPattern(/^[^\0]*[^\s\0][^\0]*$/u, { expected: "nonblank text without NUL" }),
  );

export const Line = (max: number) =>
  Schema.String.check(
    Schema.isMaxCodePoints(max),
    Schema.isPattern(/^[^\p{Cc}]*[^\s\p{Cc}][^\p{Cc}]*$/u, { expected: "nonblank text without control characters" }),
  );

export const QuestionID = Schema.String.check(Schema.isPattern(id, { expected: "a question ID such as qst_…" }));
export const Via = Schema.Literals(["tui", "phone"]);
export const Check = Schema.Literals(["ready", "verdict"]);
export const State = Schema.Literals(["open", "answered", "closed"]);

export const Option = Schema.Struct({
  label: Line(caps.label),
  description: Schema.optionalKey(Text(caps.description)),
  recommended: Schema.optionalKey(Schema.Boolean),
});
export type Option = typeof Option.Type;

export const Terminal = Schema.Struct({
  command: Schema.String.check(
    Schema.isMaxCodePoints(caps.command),
    Schema.isPattern(/^[\n\t\P{Cc}]*[^\s\p{Cc}][\n\t\P{Cc}]*$/u, {
      expected: "a nonblank command without control characters but newline and tab",
    }),
  ),
  cwd: Schema.String.check(
    Schema.isMaxCodePoints(caps.cwd),
    Schema.isPattern(/^\/\P{Cc}*$/u, { expected: "an absolute path without control characters" }),
  ),
});
export type Terminal = typeof Terminal.Type;

const Unpark = Schema.Struct({
  choice: Line(caps.label),
  session: Schema.String.check(Schema.isPattern(/^ses_[A-Za-z0-9_]+$/u, { expected: "a session ID such as ses_…" })),
});

const File = Schema.String.check(Schema.isPattern(/^\/[^\0]+$/u, { expected: "an absolute file path" }));
const page = String.raw`https://lab\.cogikyo\.com/sessions/html/[0-9a-f]{64}`;
export const readLabel = "Read this first";
const mark = new RegExp(String.raw`(?:^|\n)\[${readLabel}\]\((${page})\)\s*$`, "u");
export const readLink = (row: Row) => mark.exec(row.context)?.[1];

export const Read = Schema.Struct({
  link: Schema.String.check(
    Schema.isPattern(new RegExp(`^${page}$`, "u"), {
      expected: "the page link `cogictl preview` printed",
    }),
  ),
  page: File,
  words: File,
  work: Schema.optionalKey(Schema.Literal(true)),
}).annotate({
  message: "`read` needs `link` from cogictl preview, `page` (absolute HTML path) and `words` (absolute Markdown path)",
});
export type Read = typeof Read.Type;

export const Ask = Schema.Struct({
  header: Line(caps.header),
  text: Prose(caps.text),
  context: Prose(caps.context),
  options: Schema.optionalKey(Schema.Array(Option).check(Schema.isMaxLength(caps.options))),
  multiple: Schema.optionalKey(Schema.Boolean),
  wait: Schema.optionalKey(Schema.Boolean),
  approval: Schema.optionalKey(Schema.Boolean),
  check: Schema.optionalKey(Check),
  reraises: Schema.optionalKey(QuestionID),
  unpark: Schema.optionalKey(Unpark),
  read: Schema.optionalKey(Read),
}).check(
  Schema.makeFilter(
    ({ options = [] }) => new Set(options.map(({ label }) => label)).size === options.length || "option labels repeat",
  ),
);
export type Ask = typeof Ask.Type;

export const settlement = {
  by: Schema.String,
  via: Schema.optionalKey(Via),
  at: Schema.Number,
  ref: Schema.optionalKey(Schema.String),
  choices: Schema.optionalKey(Schema.Array(Schema.String)),
  text: Schema.optionalKey(Schema.String),
  why: Schema.optionalKey(Schema.String),
};
export const Settled = Schema.Struct({ ...settlement, images: Schema.optionalKey(Schema.Int) });

export const card = {
  id: Schema.String,
  asker: Schema.String,
  parent: Schema.optionalKey(Schema.String),
  root: Schema.String,
  at: Schema.Number,
  header: Schema.String,
  text: Schema.String,
  context: Schema.String,
  options: Schema.Array(Option),
  multiple: Schema.Boolean,
  wait: Schema.Boolean,
  approval: Schema.Boolean,
  check: Schema.optionalKey(Check),
  reraises: Schema.optionalKey(Schema.String),
  terminal: Schema.optionalKey(Terminal),
  secret: Schema.optionalKey(Schema.Literal(true)),
  state: State,
  reopened: Schema.optionalKey(Schema.Number),
};
export const Row = Schema.Struct({
  ...card,
  title: Schema.String,
  blocking: Schema.Boolean,
  settled: Schema.optionalKey(Settled),
});
export type Row = typeof Row.Type;

export const hasRunner = ({ terminal, secret }: Pick<Row, "terminal" | "secret">) => !!terminal || !!secret;

export const Lost = Schema.Struct({
  id: Schema.String,
  state: State,
  by: Schema.String,
  via: Schema.optionalKey(Via),
  at: Schema.Number,
  choices: Schema.optionalKey(Schema.Array(Schema.String)),
  text: Schema.optionalKey(Schema.String),
  why: Schema.optionalKey(Schema.String),
});
export type Lost = typeof Lost.Type;

export const refusals = {
  bad_scope: "pass root or session, not both",
  gone: "the question is gone, or its asker is not that session",
  lost: "the question was already settled",
  stale: "the question was reopened after he answered or dismissed it",
  bad_answer: "an answer needs distinct listed choices, one unless the question takes several, or text or images",
  bad_image: "an image must be a png, jpeg or webp data URI or a file under /tmp/opencode/, of 1 byte to 8 MiB",
  not_reopenable: "an answered question stays answered, and a closed run or secret card stays closed",
  secret_answer: "a secret card takes no answer here; Cullyn enters the secret on its page in Lab",
  secret_why: "a dismissal of a secret card carries no text",
  unconfirmed: "it can't be confirmed as Cullyn's, from his phone or a TUI at his desk",
  own_question: "a session cannot answer its own question",
  approval_only: "only Cullyn may answer an approval or a page he was asked to read",
  not_allowed: "only the asker, an ancestor of it, or Cullyn may close a question",
} as const;

const Reason = Schema.Struct({ reason: Schema.String });

export const Scope = Schema.Struct({
  root: Schema.optionalKey(Schema.String),
  session: Schema.optionalKey(Schema.String),
  since: Schema.optionalKey(Schema.Number),
});
export type Scope = typeof Scope.Type;

const Ref = Schema.String.check(Schema.isPattern(new RegExp(`^[A-Za-z0-9._:-]{1,${caps.ref}}$`, "u")));

export const Choices = Schema.Array(Schema.String).check(Schema.isMaxLength(caps.options), Schema.isUnique());

export const Answer = Schema.Struct({
  id: QuestionID,
  session: Schema.String,
  choices: Schema.optionalKey(Choices),
  text: Schema.optionalKey(Text()),
  images: Schema.optionalKey(
    Schema.Array(Schema.Struct({ uri: Schema.String })).check(Schema.isMaxLength(caps.images)),
  ),
  at: Schema.optionalKey(Schema.Int),
  via: Via,
  ref: Ref,
});
export type Answer = typeof Answer.Type;

const Close = Schema.Struct({
  id: QuestionID,
  session: Schema.String,
  why: Schema.optionalKey(Text(caps.why)),
  at: Schema.optionalKey(Schema.Int),
  via: Via,
  ref: Ref,
});
const Reopen = Schema.Struct({ id: QuestionID, session: Schema.String, via: Via, ref: Ref });
const Listed = Schema.Struct({ questions: Schema.Array(Row), omitted: Schema.Int });
const One = Schema.Struct({ question: Row });

const portable = Schema.toStandardSchemaV1;
const lost = portable(Lost);
const gone = portable(Schema.Struct({ id: Schema.String }));
const unconfirmed = portable(Reason);
const stale = portable(Reason);

export const api = Rpc.define({
  id: "question",
  methods: {
    list: { input: portable(Scope), output: portable(Listed), errors: { bad_scope: portable(Reason) } },
    answer: {
      input: portable(Answer),
      output: portable(One),
      errors: { lost, stale, gone, unconfirmed, bad_answer: portable(Reason), bad_image: portable(Reason) },
    },
    close: {
      input: portable(Close),
      output: portable(One),
      errors: { lost, stale, gone, unconfirmed, bad_answer: portable(Reason) },
    },
    /** What a runner checks before it starts: whether its card still waits, and the digest of the spec the card shows. */
    run: {
      input: portable(Schema.Struct({ id: QuestionID })),
      output: portable(Schema.Struct({ open: Schema.Boolean, digest: Schema.String })),
    },
    abandon: {
      input: portable(Schema.Struct({ root: Schema.String, why: Text(caps.why) })),
      output: portable(Schema.Struct({})),
    },
    quota: {
      input: portable(Schema.Struct({ sessionID: Schema.String, id: QuestionID })),
      output: portable(Schema.Struct({ choice: Schema.optionalKey(Schema.String) })),
    },
    reopen: {
      input: portable(Reopen),
      output: portable(One),
      errors: { gone, unconfirmed, not_reopenable: portable(Schema.Struct({ state: State, by: Schema.String })) },
    },
  },
  events: {
    changed: { schema: portable(Schema.Struct({ id: Schema.String, root: Schema.String })) },
  },
});
