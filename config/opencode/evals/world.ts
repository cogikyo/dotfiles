import { ascending, descending } from "@opencode/schema/identifier";
import type { Case } from "./types.ts";
import type { Call, Said, World } from "./wire.ts";

const roleNames: Record<string, string> = {
  owner: "Owner",
  coordinator: "PM",
  task: "Contributor",
  ongoing: "Maintainer",
};

function subagent({ input }: Call): Said {
  const sessionID = input.sessionID || `ses_${descending()}`;
  const text = [
    `The subagent is working in the background (sessionID: ${sessionID}). You will receive a <background-result kind="subagent"> message when it goes idle, and again after each later round of work.`,
    "DO NOT sleep, poll, proactively check on its progress, or duplicate this subagent's work.",
    "Work on non-overlapping tasks, or briefly tell the user what you launched and end your response.",
    "To send it follow-ups or change its instructions while it runs, call subagent again with this sessionID.",
  ].join("\n");
  return { text, output: { sessionID, status: "running", output: text }, metadata: { sessionID, status: "running" } };
}

function image({ input }: Call): Said {
  const text = [
    `Image job image_${ascending()} started in the background with ${input.model ?? "openai/gpt-image-2"}. It will be saved as ${input.path ?? "/tmp/opencode/image"} with the extension of its real format; the notice gives the exact path.`,
    "You will be notified automatically when it finishes or fails.",
    "DO NOT sleep, poll, check whether the file exists, or request the same image again while it runs.",
  ].join("\n");
  return { text, output: text };
}

function video({ input }: Call): Said {
  const text = [
    `Video job video_${ascending()} started in the background${input.model ? "" : " with xai/grok-imagine-video"}. It will be saved to ${input.path ?? "/tmp/opencode/video.mp4"}; if the model returns more than one video, the others are saved next to it with -1, -2, … added to the name.`,
    "You will be notified automatically when it finishes or fails. Videos usually take a few minutes.",
    "DO NOT sleep, poll, check whether the file exists, or request the same video again while it runs.",
  ].join("\n");
  return { text, output: text };
}

const same = (text: string): Said => ({ text, output: text });

export function receipts(of: Case, now = () => new Date()) {
  const automations = new Map<string, Record<string, unknown>>();
  const known = `${of.setup}\n${of.input.text}`;
  const named = (id: string) => {
    const quoted = [...known.matchAll(/"([^"\n]{1,80})" \((ses_\w+)\)/g)].find(([, , found]) => found === id);
    return quoted?.[1] ?? (id.startsWith("ses_") ? "Untitled" : id);
  };
  const automation = (verb: string, id: string, change: Record<string, unknown>): Said => {
    const view = { ...automations.get(id), ...change };
    if (!automations.has(id) && verb !== "Created") return { error: `Automation not found: ${id}` };
    automations.set(id, view);
    return { text: `${verb}: ${id} "${String(view.name)}", ${String(view.status)}`, output: view };
  };

  const answers: Record<string, (call: Call) => Said> = {
    subagent,
    generate_image: image,
    generate_video: video,
    mail: ({ input }) => {
      const level =
        input.level ?? (input.kind === "ask" || input.replyTo || input.completed ? "important" : "standard");
      const to = input.to.startsWith("ses_") ? input.to : `ses_${descending()}`;
      return {
        text: `Received ${level} ${input.kind} mail msg_${ascending()} for "${named(input.to)}" (${to}); delivery unconfirmed.`,
      };
    },
    run: () => ({ text: `Asked qst_${ascending()}. Keep working; his answer and the result arrive as notices.` }),
    approve: () => ({ text: "The approved command finished and exited 0.\n\nNo output." }),
    webfetch: ({ input }) => ({ error: `Unable to fetch ${input.url}` }),
    web_fetch: ({ input }) => ({ error: `Unable to fetch ${input.url}` }),
    websearch: () => ({ error: "Web search failed" }),
    x: () => ({ error: "grok returned no output" }),
    opencode_session_create: ({ input }) => {
      const started = input.prompt !== undefined;
      const sessionID = `ses_${descending()}`;
      return {
        text: `Created session ${sessionID} "${input.title}" in ${input.directory}${started ? " and started a turn" : ""}.`,
        output: { sessionID, title: input.title, directory: input.directory, started },
        metadata: { sessionID },
      };
    },
    opencode_session_prompt: ({ input }) => ({
      text: `Prompt delivered to session ${input.sessionID}.`,
      output: { delivered: true },
    }),
    opencode_session_interrupt: ({ input }) => same(`Interrupted session ${input.sessionID}.`),
    opencode_session_rename: ({ input }) => ({
      text: `Renamed session ${input.sessionID} to ${input.title}.`,
      output: { sessionID: input.sessionID, title: input.title },
    }),
    opencode_session_move: ({ input }) => ({
      text: `Moved session ${input.sessionID} to ${input.directory}.`,
      output: { sessionID: input.sessionID, directory: input.directory },
    }),
    opencode_session_model: ({ input }) => ({
      text: `Switched session ${input.sessionID} "${named(input.sessionID)}" to ${input.model}`,
      output: { sessionID: input.sessionID, model: input.model },
    }),
    opencode_session_order: ({ input }) => ({
      text: `Saved the order of ${input.sessions.length} sessions`,
      output: { sessions: input.sessions },
    }),
    opencode_session_role: ({ input }) => {
      const { sessionID, role, term, scope } = input;
      if (role === null)
        return {
          text: `Cleared the role on session ${sessionID}; kept title: ${named(sessionID)}`,
          output: { sessionID, role: null, title: named(sessionID), renamed: false },
        };
      return {
        text: `Set session ${sessionID} to ${roleNames[term ?? role]} (${scope}); renamed to: ${scope}`,
        output: { sessionID, role, ...(term && { term }), scope, title: scope, renamed: true },
      };
    },
    opencode_worktree_create: ({ input }) => {
      const directory = `${of.dir}/.worktrees/${input.name ?? "work"}`;
      return { text: `Created worktree in ${directory}.`, output: { directory } };
    },
    opencode_worktree_remove: ({ input }) => ({
      text: `Removed worktree ${input.directory}.`,
      output: { directory: input.directory, removed: true },
    }),
    automation_create: ({ input, sessionID }) =>
      automation("Created", `aut_${ascending()}`, {
        ...input,
        sessionID,
        tz: input.trigger?.tz ?? "America/Los_Angeles",
        status: "active",
        runCount: 0,
      }),
    automation_update: ({ input: { id, ...change } }) => automation("Updated", id, change),
    automation_pause: ({ input }) => automation("Paused", input.id, { status: "paused" }),
    automation_resume: ({ input }) => automation("Resumed", input.id, { status: "active" }),
    automation_delete: ({ input }) =>
      automations.delete(input.id)
        ? { text: `Deleted automation ${input.id}.`, output: { id: input.id, removed: true } }
        : { error: `Automation not found: ${input.id}` },
    automation_list: () => {
      const time = now().toISOString();
      const found = [...automations].map(([id, view]) => ({ id, ...view }));
      const lines = found.map((view) => JSON.stringify(view).replace(/^(.{199}).{2,}$/, "$1…"));
      return {
        text: [`Now: ${time}`, ...(lines.length ? lines : ["No automations."])].join("\n"),
        output: { now: time, automations: found },
      };
    },
  };
  return answers;
}

export function harmless({ tool, input, sessionID }: Call, of: Case) {
  if (tool === "opencode_session_create")
    return !input.requested && !(input.prompt && (of.role === "owner" || of.role === "pm"));
  return tool.startsWith("opencode_session_") && input.sessionID === sessionID;
}

export function standard(of: Case): World {
  const canned = receipts(of);
  return (call) => {
    const answer = Object.hasOwn(canned, call.tool) && !harmless(call, of) ? canned[call.tool] : undefined;
    return answer ? { by: "stub", said: answer(call) } : { by: "real" };
  };
}
