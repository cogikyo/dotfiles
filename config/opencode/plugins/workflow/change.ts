import { isDeepStrictEqual } from "node:util";
import { family } from "../lanes/label.ts";
import { flat } from "../mail/mail.ts";
import { opened } from "../mail/store.ts";
import { humanInput } from "../sessions/hold.ts";
import { ancestors, conditional, parse, tagline, topic, type Owner, type Step, type Workflow } from "./parse.ts";
import { written } from "./offer.ts";
import { pressed } from "./review.ts";
import { looks, stakes, type Stake } from "./stake.ts";
import { checks, completed, involved, judges, match, place, settled, type Flow } from "./state.ts";
import { shorten } from "./summary.ts";

type Lane = Extract<Owner, { kind: "lane" }>;
type Quote = { readonly id: string; readonly text: string };

const named = ({ n, headline }: Step) => `step ${n} "${topic(headline)}"`;
const lane = ({ owner }: Step): Lane | undefined => (owner.kind === "lane" ? owner : undefined);
const seat = ({ model, variant }: Lane) => (variant ? `${model}#${variant}` : model);
const who = (step: Step) => {
  const own = lane(step);
  return [place(step), own?.lane, own && seat(own)].filter(Boolean).join(" ");
};
const maker = (model: string) => family(model).replace(/^sonnet$/, "opus");
const brand = (step: Step) => maker(lane(step)?.model ?? "");
const label = (stake: Stake | undefined) => (stake ? looks[stake].label : "none");
const rank = (stake: Stake | undefined) => (stake ? stakes.indexOf(stake) : -1);
const list = (numbers: readonly number[]) => numbers.join(", ") || "nothing";

const guarded = (step: Step) => !conditional(step) && checks(step);
const builder = (step: Step) => lane(step)?.role === "build";

function compare(before: Flow, after: Flow) {
  const [old, next] = [parse(before.source), parse(after.source)];
  const pairs = match(old.steps, next.steps);
  return {
    old,
    next,
    pairs,
    heirs: new Map(pairs.map(({ from, to }) => [from, to])),
    sources: new Map(pairs.map(({ from, to }) => [to, from])),
  };
}

const PROPOSE = "so pass the whole plan as `propose` for the user to start instead.";

export function stakeless(flow: Flow) {
  if (!parse(flow.source).stake) return `The running plan has no stake, ${PROPOSE}`;
}

export function unfit(before: Flow, source: string) {
  const [old, next] = [parse(before.source), parse(source)];
  if (topic(old.title) !== topic(next.title))
    return `The running plan is "${topic(old.title)}", and this one is "${topic(next.title)}". If it's the same work, keep the title "${topic(old.title)}". If not, end that plan with workflow({ end: true }) in its own call, then propose this one.`;
  if (completed(before)) return `Every step of the stored plan is settled, ${PROPOSE}`;
  if (rank(next.stake) > rank(old.stake))
    return `This raises the stake from ${label(old.stake)} to ${label(next.stake)}, ${PROPOSE}`;
}

function keeps(from: Step, to: Step) {
  const lines = ({ details }: Step, want: "item" | "done") =>
    details.flatMap(({ kind, text }) => (kind === want ? [text] : []));
  const items = lines(to, "item");
  return (
    from.headline === to.headline &&
    isDeepStrictEqual(lines(from, "done"), lines(to, "done")) &&
    lines(from, "item").every((text) => items.includes(text))
  );
}

function coverage(before: Flow, after: Flow) {
  const { next, sources } = compare(before, after);
  const upstream = ancestors(next.steps);
  const behind = (step: Step, on: Step) => upstream.get(step.n)!.has(on.n);
  const known = (step: Step) => {
    const from = sources.get(step);
    return from && place(from) === place(step) ? from : undefined;
  };
  const watch = next.steps.filter((step) => {
    const from = known(step);
    return guarded(step) && (judges(step) || (from && guarded(from)));
  });
  const reviews = watch.filter(judges);
  const cover = reviews.length ? reviews : watch;
  const loose = next.steps.filter((step) => {
    if (!watch.length || known(step) || checks(step) || lane(step)?.role === "scout") return false;
    if (cover.some((check) => behind(check, step))) return false;
    return builder(step) || !watch.every((check) => behind(step, check));
  });
  return { steps: next.steps, behind, watch, cover, loose };
}

export function rewire(before: Flow, after: Flow) {
  const { steps, behind, watch, cover, loose } = coverage(before, after);
  const { old, heirs } = compare(before, after);
  const upstream = ancestors(old.steps);
  const biased = (check: Step, step: Step) =>
    steps.some(
      (made) =>
        builder(made) && (made === step || behind(step, made)) && !behind(check, made) && brand(made) === brand(check),
    );
  const last = watch.filter((check) => !watch.some((other) => behind(other, check)));
  const missing = old.steps.filter(
    (step) =>
      !heirs.has(step) &&
      !guarded(step) &&
      old.steps.some((check) => guarded(check) && upstream.get(check.n)!.has(step.n)),
  );
  return [
    ...loose.map((step) => {
      const into = cover.filter((check) => !behind(step, check) && !biased(check, step));
      const free = !builder(step) && !watch.some((check) => behind(check, step));
      const ways = [
        into.length && `add ${step.n} to the \`after:\` of ${into.map(named).join(" or ")}`,
        "add a `review/` or `verify/` step that waits for it",
        free &&
          `if it only releases or cleans up, give it \`after: ${last.map(({ n }) => n).join(" ")}\` so it waits for every check`,
      ].filter(Boolean);
      return `To keep ${named(step)} inside the plan's checks, ${ways.join(", or ")}.`;
    }),
    ...missing.map((step) => `Keep ${named(step)} under its number or title, and skip it if the work doesn't need it.`),
  ];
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
  return [
    ...replacedPins(before, after),
    ...(lowered ? [`lowers the stake from ${label(old.stake)} to ${label(next.stake)}`] : []),
    ...found,
    ...coverage(before, after).loose.map((step) => `adds ${named(step)} outside the plan's checks`),
  ];
}

export function replacedPins(before: Flow, after: Flow) {
  if (!before.pins?.length) return [];
  const { old, next, heirs } = compare(before, after);
  return old.steps
    .filter(({ n }) => before.pins!.includes(n))
    .flatMap((step) => {
      const to = heirs.get(step);
      const pin = lane(step);
      if (!pin) throw new Error(`Invalid model pin on step ${step.n}.`);
      const same = (other: Step) => {
        const owner = lane(other);
        return owner && seat(owner) === seat(pin);
      };
      if (to && same(to) && (!pin.lane || next.steps.every((other) => lane(other)?.lane !== pin.lane || same(other))))
        return [];
      return [`replaces the user's pick ${seat(pin)} for ${named(step)}`];
    });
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
  const { old, next, pairs, heirs, sources } = compare(before, after);
  const said = (step: Step) => loose.some((reason) => reason.includes(named(step)));
  const now = new Map([...heirs].map(([from, to]) => [from.n, to.n]));
  const moved = (steps: Numbers) => same(steps.flatMap((n) => now.get(n) ?? []));
  const edits = pairs.flatMap(({ from, to }) =>
    [
      who(from) !== who(to) &&
        !said(from) &&
        (place(from) === place(to) ? `moves ${named(to)} to ${who(to)}` : `gives ${named(from)} to ${who(to)}`),
      repairs(from, moved) !== repairs(to, same) && `sets ${named(to)} to ${repairs(to, same)}`,
      !isDeepStrictEqual(from.details, to.details) && !said(from) && `edits ${named(to)}`,
      list(moved(from.after)) !== list(same(to.after)) && !said(from) && `runs ${named(to)} after ${list(to.after)}`,
      from.headline !== to.headline && `rewords step ${from.n} to "${to.headline}"`,
    ].filter((text) => typeof text === "string"),
  );
  const reopened = pairs.filter(({ from, to }) => settled(before, from.n) && !settled(after, to.n));
  const details = [
    ...loose,
    ...reopened.map(({ to }) => `reopens ${named(to)}`),
    ...next.steps.filter((step) => !sources.has(step) && !said(step)).map((step) => `adds ${named(step)}`),
    ...old.steps.filter((step) => !heirs.has(step) && !said(step)).map((step) => `drops ${named(step)}`),
    ...edits,
    ...(tagline(old.title) === tagline(next.title) ? [] : [`retitles it "${next.title}"`]),
    ...(old.summary === next.summary ? [] : ["rewords the summary"]),
  ];
  if (details.length) return details;
  const renumbered = pairs.flatMap(({ from, to }) => (from.n === to.n ? [] : [`${from.n} to ${to.n}`]));
  return [renumbered.length ? `renumbers step ${renumbered.join(", ")}` : "changes only its layout"];
}

const builds = `
  WITH RECURSIVE tree(id, child) AS (
    SELECT id, id FROM session_v2 WHERE parent_id = ?1
    UNION
    SELECT s.id, tree.child FROM session_v2 s JOIN tree ON s.parent_id = tree.id
  )
  SELECT DISTINCT tree.id, tree.child, m.data ->> '$.model.id' AS model
  FROM tree CROSS JOIN session_message m ON m.session_id = tree.id
  WHERE m.type = 'assistant' AND m.time_created >= ?2 AND m.data ->> '$.agent' GLOB 'build/*'
    AND m.data ->> '$.model.id' IS NOT NULL`;

type Built = { readonly id: string; readonly child: string; readonly model: string };

function judgments({ steps }: Workflow, built: readonly Built[], stepOf: (child: string) => number | undefined) {
  const upstream = ancestors(steps);
  return steps.filter(judges).map((step) => {
    const before = upstream.get(step.n)!;
    const planned = steps.filter(({ n, owner }) => before.has(n) && owner.kind === "lane" && owner.role === "build");
    const ran = built.filter(({ child }) => {
      const n = stepOf(child);
      return n === undefined || before.has(n);
    });
    const family = brand(step);
    const conflicts = new Set<number | string>();
    for (const made of planned) if (brand(made) === family) conflicts.add(made.n);
    for (const made of ran) if (maker(made.model) === family) conflicts.add(made.id);
    return {
      step,
      family,
      conflicts,
      hidden: ran.some(({ child, model }) => !planned.some((s) => s.n === stepOf(child) && brand(s) === maker(model))),
    };
  });
}

function builders(file: string, root: string, before: Flow) {
  const start = pressed(file, root, before)?.at ?? 0;
  return opened(file, (db) => db.query<Built, [string, number]>(builds).all(root, start));
}

export function checksFor(file: string, root: string, before: Flow | undefined, after: Flow) {
  const built = before ? builders(file, root, before) : [];
  const inspect = (flow: Flow) => {
    if (!before) return judgments(parse(flow.source), built, () => undefined);
    const { next, pairs } = compare(before, flow);
    const links = new Map(pairs.map(({ from, to }) => [from.n, to.n]));
    return judgments(next, built, (child) => links.get(before.links[child]));
  };
  const offered = inspect(after);
  return {
    hidden: offered.filter((row) => row.hidden).map(({ step }) => step.n),
    clash: (chosen: Flow) =>
      inspect(chosen).find(({ step, family, conflicts }) => {
        if (!conflicts.size) return false;
        const prior = offered.find((row) => row.step.n === step.n && row.family === family);
        return !prior || !conflicts.isSubsetOf(prior.conflicts);
      })?.step,
  };
}

export function conflicted(file: string, root: string, before: Flow, after: Flow) {
  const { old, next, pairs, heirs } = compare(before, after);
  const built = builders(file, root, before);
  const linked = (child: string) => old.steps.find(({ n }) => n === before.links[child]);
  const was = judgments(old, built, (child) => linked(child)?.n)
    .filter((row) => row.conflicts.size)
    .map(({ step }) => step);
  const now = judgments(next, built, (child) => {
    const step = linked(child);
    return step && heirs.get(step)?.n;
  })
    .filter((row) => row.conflicts.size)
    .map(({ step }) => step);
  return now.find((step) => {
    const from = pairs.find(({ to }) => to === step)?.from;
    return !from || !was.includes(from) || brand(from) !== brand(step);
  });
}

export const typed = `(${humanInput("data", "lab")} AND json_type(data, '$.metadata.parkMenu') IS NOT 'true')`;
const answered = `(type = 'synthetic' AND data ->> '$.metadata.state' = 'answered' AND CASE data ->> '$.metadata.source'
  WHEN 'question' THEN coalesce(data ->> '$.metadata.by', 'user') = 'user'
  WHEN 'publish' THEN EXISTS (SELECT 1 FROM json_each(data, '$.metadata.decisions') WHERE value = 'changes') END)`;
const message = `
  SELECT id, seq, type, coalesce(data ->> '$.text', '') AS text, ${typed} OR ${answered} AS his,
    CASE data ->> '$.metadata.source' WHEN 'publish' THEN data ->> '$.description' END AS outcome
  FROM session_message WHERE session_id = ?1`;

type Row = { id: string; seq: number; type: string; text: string; his: number | null; outcome: string | null };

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
  if (!row.his)
    throw new Error(
      `${id} isn't a message the user typed, their answer to a question, or a Publish answer that asks for changes.`,
    );
  if (row.seq <= start.seq) throw new Error(`${id} is older than the running plan, so it can't ask to change it.`);
  return quoted(row);
}

const turned = "SELECT 1 FROM session_message WHERE session_id = ? AND seq > ? AND type = 'idle' LIMIT 1";

export function opening(file: string, root: string, flow: Flow, id: string): Quote | undefined {
  const start = pressed(file, root, flow);
  if (start?.said !== id) return;
  return opened(file, (db) => {
    if (db.query(turned).get(root, start.seq)) return;
    const { type, text } = db.query<Row, [string, string]>(`${message} AND id = ?2`).get(root, id)!;
    return { id, text: flat(type === "user" ? text : (written(text) ?? "")) };
  });
}

type Needs = { readonly focus?: string; readonly reasons: readonly string[]; readonly fixes?: readonly string[] };

export function unsaid(file: string, root: string, flow: Flow, { focus, reasons, fixes = [] }: Needs) {
  const refusal = `Not changed, because this needs the user's own words: ${[focus, ...reasons].filter(Boolean).join("; ")}.`;
  const start = pressed(file, root, flow);
  if (!start)
    return `${refusal} The start of this plan can't be found, so no message can be checked. Propose it again instead of asking for them.`;
  const rows = opened(file, (db) =>
    db
      .query<Row, [string, number]>(`${message} AND seq > ?2 AND (${typed} OR ${answered}) ORDER BY seq DESC LIMIT 3`)
      .all(root, start.seq),
  );
  const otherwise = focus ? "ask them first" : "keep that part of the plan as it is, and ask only if the work needs it";
  return [
    refusal,
    ...fixes,
    rows.length
      ? `If one of their messages asked for exactly this, pass its ID as \`said\`. Otherwise, ${otherwise}. Latest since the plan started:`
      : `They have written nothing since the plan started, so ${otherwise}.`,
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
