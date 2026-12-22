import { isDeepStrictEqual } from "node:util";
import { family } from "../lanes/label.ts";
import { flat } from "../mail/mail.ts";
import { opened } from "../mail/store.ts";
import { humanInput } from "../sessions/hold.ts";
import { ancestors, conditional, parse, tagline, topic, type Owner, type Step, type Workflow } from "./parse.ts";
import { pressed } from "./review.ts";
import { looks, stakes, type Stake } from "./stake.ts";
import { completed, involved, match, settled, similar, type Flow } from "./state.ts";
import { shorten } from "./summary.ts";

type Lane = Extract<Owner, { kind: "lane" }>;
type Quote = { readonly id: string; readonly text: string };

const named = ({ n, headline }: Step) => `step ${n} "${topic(headline)}"`;
const lane = ({ owner }: Step): Lane | undefined => (owner.kind === "lane" ? owner : undefined);
const seat = ({ model, variant }: Lane) => (variant ? `${model}#${variant}` : model);
const place = ({ owner }: Step) => (owner.kind === "lane" ? `${owner.role}/${owner.scope}` : owner.kind);
const who = (step: Step) => {
  const own = lane(step);
  return [place(step), own?.lane, own && seat(own)].filter(Boolean).join(" ");
};
const brand = (step: Step) => family(lane(step)?.model ?? "");
const label = (stake: Stake | undefined) => (stake ? looks[stake].label : "none");
const rank = (stake: Stake | undefined) => (stake ? stakes.indexOf(stake) : -1);
const list = (numbers: readonly number[]) => numbers.join(", ") || "nothing";

const judges = (step: Step) => ["review", "verify"].includes(lane(step)?.role ?? "");
const guarded = (step: Step) =>
  !conditional(step) && (judges(step) || step.owner.kind === "gate" || step.owner.kind === "you");

function compare(before: Flow, after: Flow) {
  const [old, next] = [parse(before.source), parse(after.source)];
  const pairs = match(old.steps, next.steps);
  const heirs = new Map(pairs.map(({ from, to }) => [from, to]));
  const claimed = new Set(heirs.values());
  const claim = (fits: (from: Step, to: Step) => boolean) => {
    for (const step of old.steps) {
      const to = heirs.has(step) ? undefined : next.steps.find((other) => !claimed.has(other) && fits(step, other));
      if (!to) continue;
      heirs.set(step, to);
      claimed.add(to);
    }
  };
  claim((from, to) => place(from) === place(to) && similar(from, to));
  claim(similar);
  return { old, next, pairs, heirs, added: next.steps.filter((step) => !claimed.has(step)) };
}

export function unfit(before: Flow, source: string) {
  const [old, next] = [parse(before.source), parse(source)];
  if (completed(before)) return "Every step of the stored plan is settled";
  if (topic(old.title) !== topic(next.title))
    return `The running plan is "${topic(old.title)}", and this one is "${topic(next.title)}"`;
  if (rank(next.stake) > rank(old.stake))
    return `This raises the stake from ${label(old.stake)} to ${label(next.stake)}`;
}

function terms({ details }: Step) {
  return details.flatMap(({ kind, text }) => (kind === "if" ? [] : [`${kind}: ${text}`]));
}

function keeps(from: Step, to: Step) {
  const [asked, now] = [terms(from), terms(to)];
  return asked.length ? asked.every((text) => now.includes(text)) : from.headline === to.headline;
}

export function loosened(before: Flow, after: Flow) {
  const { old, next, heirs } = compare(before, after);
  const upstream = { old: ancestors(old.steps), next: ancestors(next.steps) };
  const follows = (step: Step, on: Step) => upstream.next.get(step.n)!.has(on.n);
  const found = old.steps.filter(guarded).flatMap((check) => {
    const to = heirs.get(check);
    if (!to) return `drops ${named(check)}`;
    if (place(to) !== place(check)) return `moves ${named(check)} from ${place(check)} to ${place(to)}`;
    const order = old.steps.flatMap((step) => {
      const heir = heirs.get(step);
      if (upstream.old.get(check.n)!.has(step.n)) {
        if (heir) return follows(to, heir) ? [] : `stops ${named(check)} from waiting for ${named(step)}`;
        return guarded(step) ? [] : `drops ${named(step)}, which ${named(check)} waits for`;
      }
      const freed = heir && !guarded(step) && upstream.old.get(step.n)!.has(check.n) && !follows(heir, to);
      return freed ? `lets ${named(step)} run without ${named(check)}` : [];
    });
    return [
      conditional(to) && `makes ${named(check)} conditional`,
      !keeps(check, to) && `rewrites what ${named(check)} checks`,
      order,
    ].flatMap((reason) => reason || []);
  });
  const lowered = rank(next.stake) < rank(old.stake);
  return [...(lowered ? [`lowers the stake from ${label(old.stake)} to ${label(next.stake)}`] : []), ...found];
}

export function waived(flow: Flow, next: Flow, skip: readonly number[] = [], end = false) {
  const { steps } = parse(flow.source);
  const loop = involved(flow);
  const open = end ? parse(next.source).steps.filter((step) => !settled(next, step.n) && (loop || guarded(step))) : [];
  return [
    ...steps
      .filter(({ n }) => skip.includes(n) && flow.marks[n] !== "skipped")
      .filter((step) => guarded(step) || (loop && !conditional(step)))
      .map((step) => `skips ${named(step)}`),
    ...(open.length
      ? [
          loop
            ? `ends this Focus plan with ${list(open.map(({ n }) => n))} unfinished`
            : `ends the plan without ${open.map(named).join(", ")}`,
        ]
      : []),
  ];
}

type Numbers = readonly number[];
const same = (steps: Numbers) => steps.toSorted((a, b) => a - b);
const repairs = ({ repair }: Step, moved: (steps: Numbers) => Numbers) =>
  repair ? `repair ${list(moved(repair.to))} max ${repair.max}` : "no repairs";

export function outline(before: Flow, after: Flow) {
  const loose = loosened(before, after);
  const { old, next, pairs, heirs, added } = compare(before, after);
  const said = (step: Step) => loose.some((reason) => reason.includes(named(step)));
  const now = new Map([...heirs].map(([from, to]) => [from.n, to.n]));
  const moved = (steps: Numbers) => same(steps.flatMap((n) => now.get(n) ?? []));
  const edits = pairs.flatMap(({ from, to }) =>
    [
      who(from) !== who(to) && `moves ${named(to)} to ${who(to)}`,
      repairs(from, moved) !== repairs(to, same) && `sets ${named(to)} to ${repairs(to, same)}`,
      !isDeepStrictEqual(from.details, to.details) && !said(from) && `edits ${named(to)}`,
      list(moved(from.after)) !== list(same(to.after)) && !said(from) && `runs ${named(to)} after ${list(to.after)}`,
      from.headline !== to.headline && `rewords step ${from.n} to "${to.headline}"`,
    ].filter((text) => typeof text === "string"),
  );
  const swapped = [...heirs].filter(([from]) => !said(from) && !pairs.some((pair) => pair.from === from));
  return [
    ...loose,
    ...added.map((step) => `adds ${named(step)}`),
    ...old.steps.filter((step) => !heirs.has(step) && !said(step)).map((step) => `drops ${named(step)}`),
    ...swapped.map(([from, to]) => `gives ${named(from)} to ${who(to)}`),
    ...edits,
    ...(tagline(old.title) === tagline(next.title) ? [] : [`retitles it "${next.title}"`]),
    ...(old.summary === next.summary ? [] : ["rewords the summary"]),
  ];
}

const builds = `
  WITH RECURSIVE tree(id, child) AS (
    SELECT id, id FROM session_v2 WHERE parent_id = ?1
    UNION
    SELECT s.id, tree.child FROM session_v2 s JOIN tree ON s.parent_id = tree.id
  )
  SELECT DISTINCT tree.child, m.data ->> '$.model.id' AS model
  FROM tree CROSS JOIN session_message m ON m.session_id = tree.id
  WHERE m.type = 'assistant' AND m.time_created >= ?2 AND m.data ->> '$.agent' GLOB 'build/*'
    AND m.data ->> '$.model.id' IS NOT NULL`;

type Built = { readonly child: string; readonly model: string };

function biased({ steps }: Workflow, built: readonly Built[], stepOf: (child: string) => number | undefined) {
  const upstream = ancestors(steps);
  return steps.filter((step) => {
    if (!judges(step)) return false;
    const before = upstream.get(step.n)!;
    const planned = steps.filter(({ n, owner }) => before.has(n) && owner.kind === "lane" && owner.role === "build");
    const ran = built.filter(({ child }) => {
      const n = stepOf(child);
      return n === undefined || before.has(n);
    });
    return [...planned.map(brand), ...ran.map(({ model }) => family(model))].includes(brand(step));
  });
}

export function conflicted(file: string, root: string, before: Flow, after: Flow) {
  const { old, next, pairs, heirs } = compare(before, after);
  const start = pressed(file, root, before)?.at ?? 0;
  const built = opened(file, (db) => db.query<Built, [string, number]>(builds).all(root, start));
  const linked = (child: string) => old.steps.find(({ n }) => n === before.links[child]);
  const was = biased(old, built, (child) => linked(child)?.n);
  const now = biased(next, built, (child) => {
    const step = linked(child);
    return step && heirs.get(step)?.n;
  });
  return now.find((step) => {
    const from = pairs.find(({ to }) => to === step)?.from;
    return !from || !was.includes(from) || brand(from) !== brand(step);
  });
}

const typed = `(${humanInput("data", "lab")})`;
const answered = `(type = 'synthetic' AND data ->> '$.metadata.source' IN ('question', 'publish')
  AND data ->> '$.metadata.state' = 'answered' AND coalesce(data ->> '$.metadata.by', 'user') = 'user')`;
const message = `
  SELECT id, seq, type, coalesce(data ->> '$.text', '') AS text, ${typed} OR ${answered} AS his,
    CASE data ->> '$.metadata.source' WHEN 'publish' THEN data ->> '$.description' END AS outcome
  FROM session_message WHERE session_id = ?1`;

type Row = { id: string; seq: number; type: string; text: string; his: number; outcome: string | null };

function quoted({ id, type, text, outcome }: Row): Quote {
  if (type === "synthetic" && outcome) return { id, text: flat(outcome) };
  const answer = type === "synthetic" ? text.replace(/^[^\n]*\n(?:Unpark: [^\n]*\n)?/, "") : text;
  return { id, text: flat(answer) || "(no text)" };
}

export function cite(file: string, root: string, flow: Flow, id: string) {
  const start = pressed(file, root, flow);
  if (!start) throw new Error("The start of this plan can't be found, so no message can be checked. Propose it again.");
  const row = opened(file, (db) => db.query<Row, [string, string]>(`${message} AND id = ?2`).get(root, id));
  if (!row) throw new Error(`This session has no message ${id}.`);
  if (!row.his) throw new Error(`${id} isn't a message the user typed or their answer to a card.`);
  if (row.seq <= start.seq) throw new Error(`${id} is older than the running plan, so it can't ask to change it.`);
  return quoted(row);
}

export function unsaid(file: string, root: string, flow: Flow, reasons: readonly string[]) {
  const start = pressed(file, root, flow);
  const rows = start
    ? opened(file, (db) =>
        db
          .query<Row, [string, number]>(
            `${message} AND seq > ?2 AND (${typed} OR ${answered}) ORDER BY seq DESC LIMIT 3`,
          )
          .all(root, start.seq),
      )
    : [];
  return [
    `Not changed, because this needs the user's own words: ${reasons.join("; ")}.`,
    rows.length
      ? "If one of their messages asked for exactly this, pass its ID as `said`; otherwise ask them. Latest since the plan started:"
      : "They have written nothing since the plan started, so ask them first.",
    ...rows.map(quoted).map(({ id, text }) => `- ${id}: "${shorten(text, 120)}"`),
  ].join("\n");
}

export function notice(what: string, details: readonly string[], quote: Quote | undefined) {
  const shown = details.filter((_, at) => !at || details.slice(0, at + 1).join("; ").length <= 100);
  const rest = details.length - shown.length;
  const words = quote ? ` · "${shorten(quote.text, 60)}"` : "";
  return {
    line: flat(`${what}: ${shown.join("; ")}${rest ? `; ${rest} more` : ""}${words}`),
    body: [...details.map((detail) => `- ${detail}`), ...(quote ? ["", `Asked in ${quote.id}:`, quote.text] : [])].join(
      "\n",
    ),
  };
}
