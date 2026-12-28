import { isDeepStrictEqual } from "node:util";
import { Option, Schema } from "effect";
import { opened } from "../mail/store.ts";
import { checksFor, replacedPins } from "./change.ts";
import { offer } from "./offer.ts";
import { parse, reseat } from "./parse.ts";
import { Choice, type Proposal } from "./rpc.ts";
import { match, start, type Flow } from "./state.ts";

type Plan = ReturnType<typeof offer>;
const decode = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.NonEmptyArray(Choice)), {
  onExcessProperty: "error",
});
const token = ({ provider_id, model_id, variant }: Choice) =>
  `${provider_id}/${model_id}${variant ? `#${variant}` : ""}`;

export function picks(text: unknown, workflow: Proposal) {
  if (!workflow.editable || typeof text !== "string" || Buffer.byteLength(text) > 32768) return;
  const edits = Option.getOrUndefined(decode(text));
  if (!edits || JSON.stringify(edits) !== text) return;
  for (const [i, edit] of edits.entries()) {
    const original = workflow.seats.find(({ n }) => n === edit.n);
    if (
      !original ||
      !workflow.editable.includes(edit.n) ||
      edit.n <= (edits[i - 1]?.n ?? 0) ||
      edit.variant === "default" ||
      token(original) === token(edit)
    )
      return;
    const lane = workflow.card.steps.find(({ n }) => n === edit.n)?.lane;
    if (
      lane &&
      workflow.card.steps.some(
        (s) => s.lane === lane && !edits.some((other) => other.n === s.n && token(other) === token(edit)),
      )
    )
      return;
  }
  return edits;
}

export function selected(text: string) {
  const choices = Option.getOrUndefined(decode(text));
  return choices?.map((pick) => `step ${pick.n}: ${token(pick)}`).join("; ") ?? "unreadable picks";
}

const carried = ({ marks, ticks, rounds, links }: Flow) => ({ marks, ticks, rounds, links });
const started = (flow: Flow, n: number) =>
  flow.marks[n] || flow.ticks[n]?.length || flow.rounds[n] || Object.values(flow.links).includes(n);

export function editable(
  file: string,
  root: string,
  { before, after, workflow }: Plan,
  checks = checksFor(file, root, before, after),
) {
  const { steps } = parse(after.source);
  const open = opened(file, (db) =>
    db
      .query<{ lane: string }, [string]>(
        `SELECT metadata ->> '$.lane' AS lane FROM session_v2 WHERE parent_id = ?
       AND json_type(metadata, '$.closed') IS NULL AND json_type(metadata, '$.lane') = 'text'`,
      )
      .all(root),
  );
  const busy = before
    ? match(parse(before.source).steps, steps).flatMap(({ from, to }) => (started(before, from.n) ? [to.n] : []))
    : [];
  const allowed: number[] = [];
  for (const group of Map.groupBy(
    workflow.seats,
    ({ n }) => workflow.card.steps.find((row) => row.n === n)?.lane || n,
  ).values()) {
    const first = group[0];
    const lane = workflow.card.steps.find(({ n }) => n === first.n)?.lane;
    if (lane && open.some((row) => row.lane === lane)) continue;
    if (
      group.some(
        (seat) =>
          token(seat) !== token(first) ||
          started(after, seat.n) ||
          busy.includes(seat.n) ||
          checks.hidden.includes(seat.n),
      )
    )
      continue;
    if (before) {
      const source = reseat(after.source, new Map(group.map(({ n }) => [n, "picker/probe"])));
      if (!isDeepStrictEqual(carried(after), carried(start(before, source)))) continue;
    }
    allowed.push(...group.map(({ n }) => n));
  }
  return allowed.sort((a, b) => a - b);
}

export function keepPins({ before, after }: Plan) {
  if (!before?.pins) return;
  const changes = replacedPins(before, after);
  if (changes.length)
    throw new Error(
      `This proposal ${changes.join("; ")}. Keep their picks or use change with the user's direction first.`,
    );
}

export function effective(plan: Plan, edits: readonly Choice[]) {
  const { before, after, workflow } = plan;
  const source = reseat(after.source, new Map(edits.map((pick) => [pick.n, token(pick)])));
  const expected = parse(after.source);
  for (const { n, owner } of expected.steps) {
    const seat = edits.find((pick) => pick.n === n);
    if (seat && owner.kind === "lane") {
      owner.model = `${seat.provider_id}/${seat.model_id}`;
      owner.variant = seat.variant;
    }
  }
  if (!isDeepStrictEqual(parse(source), expected))
    throw new Error("The edits would change more than models and effort.");
  const result = offer(before, source, workflow.id);
  if (!isDeepStrictEqual(carried(after), carried(result.after)))
    throw new Error("These picks would change saved progress or lane links.");
  const pins = [...new Set([...(after.pins ?? []), ...edits.map(({ n }) => n)])].sort((a, b) => a - b);
  return { ...result, after: { ...result.after, pins } };
}

export function verifyPicks(file: string, root: string, plan: Plan, chosen: Plan, edits: readonly Choice[]) {
  const checks = checksFor(file, root, plan.before, plan.after);
  const available = editable(file, root, plan, checks);
  for (const { n } of edits) {
    if (!available.includes(n))
      throw new Error(`Step ${n} is no longer editable. Its lane, progress or prior work changed.`);
  }
  const clash = checks.clash(chosen.after);
  if (clash) throw new Error(`Step ${clash.n} would check work its own model built.`);
}
