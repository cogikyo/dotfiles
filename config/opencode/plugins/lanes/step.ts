import { items, parse, type Step } from "../workflow/parse.ts";
import { settled, waits, type Flow } from "../workflow/state.ts";

export type Verdict = { step: Step } | { error: string };

export function admit(state: { flow?: Flow } | undefined, n: number, linked: boolean): Verdict {
  if (!state)
    return {
      error: `The workflow plugin didn't answer, so step ${n} can't be checked or linked. Retry before launching.`,
    };
  const { flow } = state;
  if (!flow)
    return {
      error: `No active workflow is stored for step ${n}. Write a full fence, call workflow({ propose: true }) and wait for Run this version.`,
    };
  if (flow.status === "paused")
    return {
      error: `Workflow rev ${flow.rev} is paused. Propose the revised workflow and wait for Run this version before dispatching step ${n}.`,
    };
  const { steps, errors } = parse(flow.source);
  if (errors.length) return { error: "Invalid stored workflow. Propose a corrected version." };
  const step = steps.find((candidate) => candidate.n === n);
  if (!step)
    return { error: `Rev ${flow.rev} has no step ${n}; its steps are ${steps.map((known) => known.n).join(", ")}.` };
  if (step.owner.kind !== "lane" || !step.owner.model) return { error: `Step ${n} has no delegated seat.` };
  if (linked) return { step };
  if (settled(flow, n)) {
    const mark = flow.marks[n];
    const gated = steps.some((gate) => gate.repair?.to.includes(n));
    return {
      error: gated
        ? `Step ${n} is marked ${mark}. Call \`workflow\` with \`repair: [${n}]\` first to reopen it and spend a round of its gate's budget.`
        : `Step ${n} is marked ${mark} and no gate repairs it. Propose a revised workflow if it needs another pass.`,
    };
  }
  const unmet = waits(flow, step);
  if (unmet.length) {
    const many = unmet.length > 1;
    return {
      error: `Step ${n} waits on step${many ? "s" : ""} ${unmet.join(", ")}. Mark ${many ? "them" : "it"} done with \`workflow\` once ${many ? "their results are" : "its result is"} accepted.`,
    };
  }
  return { step };
}

export type Card = { step: number; token: string };

export function cardOf({ n, owner }: Step): Card | undefined {
  if (owner.kind !== "lane" || !owner.model) return undefined;
  return { step: n, token: owner.variant ? `${owner.model}#${owner.variant}` : owner.model };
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
