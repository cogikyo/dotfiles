import { Plugin } from "@opencode/plugin";
import { Session } from "@opencode/schema/session";
import { Schema } from "effect";
import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { isCollab } from "../collab/rules.ts";
import { trimmed } from "../mail/letter.ts";
import { located } from "../mail/store.ts";
import { starting } from "../sessions/align.ts";
import { current, temporary } from "../sessions/choices.ts";
import { available } from "../sessions/model.ts";
import { automated, Birth, effective, grants, kind, leads, naming, proposal, roles } from "../sessions/roles.ts";
import { dispatch } from "../sessions/snooze/ledger.ts";
import { tag } from "../sessions/tags.ts";
import { ran } from "../workflow/review.ts";

const Input = Schema.Struct({
  directory: trimmed("Absolute path, `~`, or `~/...` of an existing directory.", Schema.isNonEmpty()),
  title: trimmed("Session title.", Schema.isNonEmpty()),
  prompt: Schema.optional(Schema.Trim.check(Schema.isNonEmpty())).annotate({
    description:
      "First message, which starts a turn. Make it self-contained; the new session has none of this conversation. Omit to leave the session idle.",
  }),
  agent: Schema.optional(Schema.Trim.check(Schema.isNonEmpty())).annotate({
    description: "Primary agent ID. Omit to use the configured default primary agent.",
  }),
  model: Schema.optional(Schema.Trim.check(Schema.isNonEmpty())).annotate({
    description:
      "Start on `provider/model#variant` instead of the role's default. Lasts until the user next sets that default or the role changes. Omit `#variant` for the default effort.",
  }),
  role: Schema.optional(Birth).annotate({
    description:
      "Role to save on the session before its first turn, with `session_role`'s rules. A title that doesn't match the role's naming rule is renamed. `requested` here is the user's yes to Owner or PM, separate from the yes to the session.",
  }),
  requested: Schema.optional(Schema.Boolean).annotate({
    description:
      "True only if the user requested or approved this session here, or an Owner or PM is handing off a small job the user explicitly requested in any chat: at most one builder then one reviewer, with no other reason for a plan. For that job, verify the request still stands, quote it with its ID in the prompt and tell the user which session took it.",
  }),
});

const Output = Schema.Struct({
  sessionID: Schema.String,
  title: Schema.String,
  directory: Schema.String,
  started: Schema.Boolean.annotate({ description: "Whether the prompt started a turn." }),
});

const description = [
  "Create a top-level session and optionally send its first message. Omit model to follow the Dashboard default for its role.",
  "Load the spinoff skill first. Only Owners and PMs can open one without the user's yes, and they tell the user about each one.",
  "Unless requested is true, the new session only reads and plans, and can't open others, until the user runs its plan.",
  "The new session is independent of this one: it is not a lane and it runs unattended until the user opens it.",
  "Only primary sessions can call it.",
].join(" ");

const assignment = "Assignment from another session, not a message from Cullyn.";

const unasked =
  "The user didn't ask for this session. Until they run your plan or tell you directly to start, only read, scout and plan, with no edits or remote changes. You can't open other sessions until they run your plan or ask for one.";

async function resolve(directory: string) {
  const home = homedir();
  const expanded =
    directory === "~" ? home : directory.startsWith("~/") ? path.join(home, directory.slice(2)) : directory;
  if (!path.isAbsolute(expanded)) throw new Error(`session_create: ${directory} is not an absolute path or ~ path`);
  const resolved = path.resolve(expanded);
  const info = await stat(resolved).catch(() => undefined);
  if (!info) throw new Error(`session_create: ${resolved} does not exist`);
  if (!info.isDirectory()) throw new Error(`session_create: ${resolved} is not a directory`);
  return resolved;
}

function birth(input: typeof Birth.Type, title: string, caller: Parameters<typeof leads>[0], context: object) {
  if (automated(caller, context)) throw new Error("session_create: automation runs can't assign roles");
  const id = Session.ID.create();
  const sessionRole = proposal("session_create", id, input);
  if (!grants(caller, sessionRole, input.requested))
    throw new Error(
      "session_create: only Owners and PMs can assign Owner or PM without the user's yes; ask with `questions`, then pass `requested: true` inside `role`",
    );
  const mark = tag(title);
  if (mark?.state || mark?.flags.includes("refusals"))
    throw new Error("session_create: a session with a closing state or REFUSALS in its title takes no role");
  const name = naming(sessionRole, title);
  if (name.issue) throw new Error(`session_create: ${name.issue}`);
  return { id, title: name.proposed, sessionRole };
}

export default Plugin.define({
  id: "launch",
  async setup(ctx) {
    await ctx.tool.transform((editor) =>
      editor.add({
        name: "session_create",
        description,
        input: Input,
        output: Output,
        options: { namespace: "opencode", codemode: true },
        execute: async (input, context) => {
          const caller = await ctx.session.get({ sessionID: context.sessionID });
          if (caller.parentID)
            throw new Error(
              "session_create: only primary sessions can create sessions; child sessions never spawn work",
            );
          const file = located(ctx.app.channel);
          const generation = dispatch(file, caller.id);
          if (!input.requested) {
            if (!leads(caller))
              throw new Error(
                "session_create: only Owners and PMs can open a session without the user's yes; ask with `questions`, then pass `requested: true`",
              );
            if (!input.prompt)
              throw new Error("session_create: pass a `prompt`; only the user can ask for a session that starts idle");
            if (caller.metadata?.unasked && !ran(file, caller.id))
              throw new Error(
                "session_create: the user didn't ask for this session and hasn't run its plan, so it can't open others yet; propose your plan, or pass `requested: true` if they asked for the new one",
              );
          }
          const directory = await resolve(input.directory);
          if (input.agent) {
            const { data: agent } = await ctx.agent.get({ agentID: input.agent, location: { directory } });
            if (agent.mode === "subagent" || agent.hidden)
              throw new Error(`session_create: ${input.agent} is not a selectable primary agent`);
          }
          const born = input.role && birth(input.role, input.title, caller, context);
          const title = born?.title ?? input.title;
          const role = effective(born?.sessionRole);
          const mark = tag(title);
          const location = { directory };
          const agent = input.agent ?? (await ctx.agent.list({ location })).data[0]?.id;
          const choice = isCollab(agent) && !mark?.state && !mark?.flags.includes("refusals") && current();
          const selected = input.model && (await available(ctx, "session_create", input.model, location));
          const model =
            selected ||
            (choice && (await starting((await ctx.model.list({ types: ["chat"], location })).data, role))) ||
            caller.model;
          if (generation !== dispatch(file, caller.id))
            throw new Error("Project hold changed. Recheck before opening a session.");
          const session = await ctx.session.create({
            ...(born && { id: born.id }),
            title,
            agent: input.agent,
            model,
            location,
            metadata: {
              origin: context.sessionID,
              ...(selected && choice && { launchModel: temporary(choice, role, selected) }),
              ...(input.requested ? {} : { unasked: true }),
              ...(born && { sessionRole: born.sessionRole }),
            },
          });
          if (input.prompt)
            await ctx.session
              .prompt({
                sessionID: session.id,
                text: `${assignment}\n\n${input.prompt}${input.requested ? "" : `\n\n${unasked}`}`,
              })
              .catch((error: unknown) => {
                const reason = error instanceof Error ? error.message : String(error);
                throw new Error(`session_create: created session ${session.id}, but its prompt failed: ${reason}`);
              });
          const started = input.prompt !== undefined;
          return {
            output: { sessionID: session.id, title, directory, started },
            content: `Created session ${session.id} "${title}" in ${directory}${born ? ` as ${roles[kind(born.sessionRole)].label}` : ""}${started ? " and started a turn" : ""}.`,
            metadata: { sessionID: session.id },
          };
        },
      }),
    );
  },
});
