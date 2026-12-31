import type { Plugin } from "@opencode/plugin";
import { Schema } from "effect";
import type { Park } from "../park.ts";
import { active, automated, leads } from "../roles.ts";
import { commands, releases } from "./actions.ts";
import { checkpoint } from "./checkpoint.ts";
import { key } from "./key.ts";
import { writer } from "./ledger.ts";
import { notice, recovery, remember } from "./recovery.ts";
import { exclusion } from "./release.ts";
import { attention, list } from "./roster.ts";
import { Batch, Proposal, Report, Snoozed, type Command } from "./terms.ts";

const instances = Symbol.for("opencode.snooze.workers");
const host = globalThis as typeof globalThis & { [instances]?: Map<string, Set<() => void>> };
const workers = (host[instances] ??= new Map());

export function projects(ctx: Plugin.Context, file: string, emit: () => Promise<void>, fail: (error: unknown) => void) {
  const warn = () => fail(new Error("Project Snooze state unavailable. Recheck before taking action."));
  const write = writer(ctx, file, () => void emit().catch(warn));
  const { pick, receipt, propose } = commands(file, write);
  const { prompt, release } = releases(file, write);
  const { onInput, sweep } = recovery(ctx, file, write, warn);
  const compact = checkpoint(ctx, file, write);
  const exists = async () => (await ctx.storage.get(key)) !== undefined;
  const safe = async (work: () => ReturnType<typeof pick> | ReturnType<typeof receipt>) => {
    try {
      return { outcome: await work() };
    } catch {
      warn();
      return { outcome: "unknown" as const };
    }
  };
  const handlers = {
    snoozes: async ({ rootIDs }: { rootIDs: readonly string[] }) => list(file, rootIDs),
    snooze: (input: Command) => safe(() => pick(input)),
    snoozeReceipt: ({ commandID }: { commandID: string }) => safe(() => receipt(commandID)),
    snoozeAttention: async () => attention(file),
  };
  const start = () => {
    const sites = workers.getOrInsertComputed(file, () => new Set());
    let working = false;
    const tick = () => {
      if (sites.values().next().value !== tick || working) return;
      working = true;
      void exists()
        .then((present) => (present ? sweep().then(compact) : undefined))
        .catch(warn)
        .finally(() => {
          working = false;
        });
    };
    sites.add(tick);
    const timer = setInterval(tick, 5_000);
    tick();
    return () => {
      clearInterval(timer);
      sites.delete(tick);
      if (!sites.size) workers.delete(file);
    };
  };
  const tools = async () => {
    await ctx.session.hook("prompt", prompt);
    await ctx.tool.transform((editor) => {
      editor.add({
        name: "snooze_propose",
        description:
          "Active Owner only. Offer one Project Snooze for your own project in Waiting. Include your own root and every proposed root ID. Load park first. This proposes only; it applies no hold and arms no wake.",
        options: { namespace: "opencode", codemode: true },
        input: Proposal,
        output: Schema.Struct({ proposed: Schema.Literal(true) }),
        execute: async (input, context) => {
          const caller = await ctx.session.get({ sessionID: context.sessionID });
          if (automated(caller, context) || active(caller)?.role !== "owner" || context.agent !== "collab")
            throw new Error("Only a project's own active Owner can propose a snooze.");
          await propose(caller.id, input);
          return {
            output: { proposed: true as const },
            content: "Proposed in Waiting. Not snoozing. Do not repeat the proposal.",
          };
        },
      });
      editor.add({
        name: "snoozed",
        description:
          "Owner and PM read-only Project Snooze roster. `usage` lists the exact candidates to save usage. Only the pinned ROOT PM can use snooze_release on Cullyn's direct command. Do not wake members.",
        options: { namespace: "opencode", codemode: true },
        input: Schema.Struct({}),
        output: Snoozed,
        execute: async (_, context) => {
          const caller = await ctx.session.get({ sessionID: context.sessionID });
          if (!leads(caller) || automated(caller, context))
            throw new Error("Only active Owners and PMs can read this roster.");
          const roster = list(file);
          const usage = roster.groups
            .filter((group) => !exclusion(group))
            .map(({ id, revision }) => ({ id, revision }));
          const output = { ...roster, usage };
          return { output, content: JSON.stringify(output) };
        },
      });
      editor.add({
        name: "snooze_release",
        description:
          "Pinned ROOT PM only. Load park. On Cullyn's fresh direct command, pass snoozed().usage unchanged as groups for usage, or every matching active, full manual {id, revision} for an exact reason. A pending wake is not delivery. No work or approval.",
        options: { namespace: "opencode", codemode: true },
        input: Batch,
        output: Report,
        execute: async (input, context) => {
          const caller = await ctx.session.get({ sessionID: context.sessionID });
          if (
            caller.id !== context.sessionID ||
            caller.fork ||
            (caller.agent !== undefined && caller.agent !== "collab") ||
            caller.metadata?.automation !== undefined ||
            automated(caller, context) ||
            active(caller)?.role !== "coordinator" ||
            context.agent !== "collab"
          )
            throw new Error("Only the pinned ROOT PM can release projects on a direct request.");
          const output = await release(input, context).catch(() => {
            warn();
            return { outcome: "unknown" as const };
          });
          return { output, content: JSON.stringify(output) };
        },
      });
    });
  };
  const context = async (id: string) => {
    try {
      if (!(await exists())) return;
      await onInput(id);
      return notice(file, id);
    } catch {
      return "Project Snooze state unreadable. Continue coordination only, not new work.";
    }
  };
  const handBack = async (id: string, park: Park) => {
    if (await exists()) await remember(write, id, park);
  };
  return { handlers, tools, start, context, handBack };
}
