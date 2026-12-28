import { items, parse, type Step } from "../workflow/parse.ts";
import type { Bar } from "../sessions/hold.ts";
import { settled, waits, type Flow } from "../workflow/state.ts";

export type Verdict = { step: Step } | { error: string };

const bars: Record<Bar, (n: number) => string> = {
  parked: (n) => `Step ${n} can't launch while this session is parked. Stay parked until the park clears.`,
  held: (n) =>
    `Step ${n} can't launch: a cleared resume:false park holds this session until Cullyn's input or until he starts a workflow. Bring the next step back to him first.`,
};

export function admit(state: { flow?: Flow } | undefined, n: number, linked: boolean, bar?: Bar): Verdict {
  if (!state)
    return {
      error: `The workflow plugin didn't answer, so step ${n} can't be checked or linked. Retry before launching.`,
    };
  const { flow } = state;
  if (!flow)
    return {
      error: `No active workflow is stored for step ${n}. Pass the whole plan as the propose string of a lone workflow call and wait for the user to start it.`,
    };
  if (bar) return { error: bars[bar](n) };
  const { steps, errors } = parse(flow.source);
  if (errors.length) return { error: "Invalid stored workflow. Propose a corrected version." };
  const step = steps.find((candidate) => candidate.n === n);
  if (!step)
    return { error: `Rev ${flow.rev} has no step ${n}; its steps are ${steps.map((known) => known.n).join(", ")}.` };
  if (step.owner.kind !== "lane" || !step.owner.model) return { error: `Step ${n} has no delegated seat.` };
  if (linked && flow.marks[n]) return { step };
  if (settled(flow, n)) {
    const mark = flow.marks[n];
    const gated = steps.some((gate) => gate.repair?.to.includes(n));
    return {
      error: gated
        ? `Step ${n} is marked ${mark}. Call \`workflow\` with \`repair: [${n}]\` first to reopen it and spend a round of its gate's budget.`
        : `Step ${n} is marked ${mark} and no gate repairs it. Change the plan with workflow({ change }) if it needs another pass.`,
    };
  }
  const unmet = waits(flow, steps).get(n)!;
  if (unmet.length) {
    const many = unmet.length > 1;
    return {
      error: `Step ${n} waits on step${many ? "s" : ""} ${unmet.join(", ")}. Mark ${many ? "them" : "it"} done with \`workflow\` once ${many ? "their results are" : "its result is"} accepted.`,
    };
  }
  return { step };
}

export type Card = { step: number; token: string; pinned?: boolean };

export function cardOf({ n, owner }: Step, flow?: Flow): Card | undefined {
  if (owner.kind !== "lane" || !owner.model) return undefined;
  return {
    step: n,
    token: owner.variant ? `${owner.model}#${owner.variant}` : owner.model,
    ...(flow?.pins?.includes(n) && { pinned: true }),
  };
}

export function checklist(step: Step) {
  const list = items(step);
  const done = step.details.find(({ kind }) => kind === "done");
  if (!list.length && !done) return undefined;
  return [
    `Workflow step ${step.n}: ${step.headline}`,
    ...list.map(({ n, text }) => `${n}. ${text}`),
    ...(done ? [`done: ${done.text}`] : []),
    ...(list.length ? ["Tick items with `workflow({ check: [n…] })` as they complete."] : []),
  ].join("\n");
}
