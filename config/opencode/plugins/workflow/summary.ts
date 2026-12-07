import { Schema } from "effect";
import { items, parse, type Step } from "./parse.ts";
import { complete, phases, type Child } from "./progress.ts";
import { bytes, caps, space, Summary, type Reply } from "./rpc.ts";
import { ready, type Flow } from "./state.ts";

type Sized = { summary: Summary; size: number };

const edges = new RegExp(`^[${space}]+|[${space}]+$`, "gu");

export function summarize(root: string, flow: Flow, lanes: Readonly<Record<string, Child>>): Sized {
  const { title, steps } = parse(flow.source);
  const phased = phases(flow, steps, ready(flow, steps), (id) => lanes[id]?.lane);
  const rows = steps.map((step) => {
    const listed = items(step);
    const ticks = new Set(flow.ticks[step.n]);
    return {
      n: step.n,
      owner: kind(step),
      headline: shorten(clean(step.headline), caps.headline),
      phase: phased[step.n],
      after: step.after.slice(0, caps.after),
      items: listed.length,
      ticked: listed.filter((item) => ticks.has(item.n)).length,
    };
  });
  const summary = Schema.decodeUnknownSync(Summary)({
    root,
    rev: flow.rev,
    title: shorten(clean(title), caps.title),
    status: flow.status,
    done: complete(phased),
    total: steps.length,
    you: rows.some((row) => row.owner === "you" && row.phase === "ready"),
    roles: [...new Set(rows.filter((row) => row.phase === "running").map((row) => row.owner))],
    steps: rows.slice(0, caps.steps),
  });
  const size = bytes(summary);
  if (size > caps.summary) throw new Error(`summary is ${size} bytes, over ${caps.summary}`);
  return { summary, size };
}

export function pack(found: readonly Sized[]): Reply {
  const sized = found.map((entry) => ({ ...entry, id: bytes(entry.summary.root) }));
  let used = sized.reduce((sum, { id }) => sum + id + 1, bytes({ output: { summaries: [], deferred: [] } }));
  let kept = 0;
  for (const { size, id } of sized) {
    if (used + size - id > caps.reply) break;
    used += size - id;
    kept += 1;
  }
  return {
    summaries: sized.slice(0, kept).map(({ summary }) => summary),
    deferred: sized.slice(kept).map(({ summary }) => summary.root),
  };
}

function kind({ n, owner }: Step) {
  const found = owner.kind === "lane" ? owner.role : owner.kind;
  if (!found) throw new Error(`step ${n} has no known owner role`);
  return found;
}

function clean(text: string) {
  return text.toWellFormed().replaceAll("\0", "").replace(edges, "");
}

function shorten(text: string, max: number) {
  const points = Array.from(text);
  if (points.length <= max) return text;
  return `${points
    .slice(0, max - 1)
    .join("")
    .replace(edges, "")}…`;
}
