import { Plugin } from "@opencode/plugin/effect";
import type { Permission } from "@opencode/schema/permission";
import { Tool } from "@opencode/schema/tool";
import { Effect, Option, Schema } from "effect";
import { lstatSync } from "node:fs";
import path from "node:path";
import { creation, trackable } from "../done/worktree.ts";
import { check, fetchPublic, formats, type Request } from "./fetch.ts";
import { forgeRequest, postReason, serverReason, serverWrite } from "./forge.ts";
import { screen, temp } from "./paths.ts";
import { publicWeb, redeemReason, redeemRequest, type WorktreeAdd } from "./policy.ts";
import { guard } from "./release.ts";
import { review, text } from "./review.ts";
import { blocked, hinted, prompts } from "./sudo.ts";

const ttl = 24 * 60 * 60 * 1000;
const pushes = new Map<string, { reason: string; time: number }>();
const fetches = new WeakSet<object>();
const searchLimit = 100;
const searchRounds = 3;
const searchBudget = 30_000;
const checkoutHint =
  "Done only tracks new `.worktrees/` checkouts from a standalone foreground `shell` call. Retry without asking the user: verify the approved repo's main checkout (`git worktree list --porcelain`), set `workdir` to it, run `git worktree add -b <branch> -- <absolute-path> <full-base-OID>` alone in foreground, and run checks in a separate shell call.";

function checkoutProblem(command: string, input: Record<string, unknown>, worktrees: WorktreeAdd[], directory: string) {
  if (!worktrees.some(({ branch, dir }) => trackable(branch, dir))) return undefined;
  const workdir = typeof input.workdir === "string" ? input.workdir : directory;
  const foreground = !input.background && !input.persistent;
  const matched = foreground ? creation(command, workdir) : undefined;
  if (
    matched &&
    matched.main === path.normalize(matched.main) &&
    matched.dir === path.normalize(matched.dir) &&
    !matched.main.endsWith("/") &&
    !matched.dir.endsWith("/") &&
    lstatSync(path.join(matched.main, ".git"), { throwIfNoEntry: false })?.isDirectory()
  ) {
    return undefined;
  }
  return checkoutHint;
}

const FetchInput = Schema.Struct({
  url: Schema.String.annotate({ description: "Public HTTP or HTTPS URL on the default port" }),
  format: Schema.optionalKey(Schema.Literals(formats).annotate({ description: "Defaults to markdown" })),
  timeout: Schema.optionalKey(
    Schema.Finite.check(Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(120)).annotate({
      description: "Timeout in seconds (maximum: 120)",
    }),
  ),
});

const FetchOutput = Schema.Struct({
  url: Schema.String,
  contentType: Schema.String,
  format: Schema.Literals(formats),
  text: Schema.String,
});

const fetchDescription = [
  "Fetch a public HTTP or HTTPS URL and return its text as markdown (the default), plain text, or HTML.",
  "It refuses private, reserved, and local addresses, non-default ports, credentials in the URL, non-text content, and bodies over 5 MiB.",
  "Fetch many pages in one script with `Promise.allSettled`, and return only the excerpts you need.",
].join(" ");

type Assert = (
  input: Pick<Permission.Request, "sessionID" | "action" | "resources" | "save" | "metadata" | "source"> & {
    agent?: Tool.Context["agent"];
  },
) => Effect.Effect<void, Tool.Error>;

function prune(now: number) {
  for (const [key, held] of pushes) if (now - held.time > ttl) pushes.delete(key);
}

function describe(event: { agent: string; tools: Record<string, { description: string }> }) {
  return Effect.sync(() => {
    const { shell, webfetch } = event.tools;
    if (webfetch && publicWeb(event.agent)) {
      const scripts = event.tools.execute
        ? " or one Code Mode script calling `tools.web.fetch` that keeps only excerpts"
        : "";
      webfetch.description = `${webfetch.description} To fetch several URLs, batch them as parallel webfetch calls in one message${scripts}.`;
    }
    if (!shell) return;
    shell.description = `${shell.description} Calls in one message run in parallel, so read a command's output file in a later message. The shell is zsh: an unquoted \`$var\` expands to one word, so pass lists as arrays. Write temporary files under \`${temp}/\`, and delete files with \`trash -- <path>\`; \`rm\` works only on paths inside \`${temp}/\`.`;
  });
}

type Search<T> = {
  count: string;
  noun: string;
  file: (item: T) => string;
  render: (items: T[], directory: string) => string[];
};

const grep: Search<{ entry: { path: string }; line: number; text: string }> = {
  count: "matches",
  noun: "matches",
  file: (match) => match.entry.path,
  render: (matches, directory) => {
    if (matches.length === 0) return ["No matches found"];
    const lines = [`Found ${matches.length} matches`];
    let current = "";
    for (const match of matches) {
      const file = path.resolve(directory, match.entry.path);
      if (file !== current) {
        if (current) lines.push("");
        current = file;
        lines.push(`${file}:`);
      }
      lines.push(`  Line ${match.line}: ${match.text}`);
    }
    return lines;
  },
};

const glob: Search<{ path: string }> = {
  count: "count",
  noun: "files",
  file: (entry) => entry.path,
  render: (entries, directory) =>
    entries.length === 0 ? ["No files found"] : entries.map((entry) => path.resolve(directory, entry.path)),
};

function screened<T>(execute: Tool.Info["execute"], search: Search<T>, directory: string): Tool.Info["execute"] {
  return (input, context) =>
    Effect.gen(function* () {
      const want: number = input.limit ?? searchLimit;
      const hidden = screen();
      const visible = (item: T) => !hidden(path.resolve(directory, search.file(item)));
      const deadline = Date.now() + searchBudget;
      let limit = want + 1;
      let result = yield* execute({ ...input, limit }, context);
      let kept = (result.output as T[]).filter(visible);
      for (let round = 2; round <= searchRounds && kept.length <= want && result.metadata?.truncated; round++) {
        const left = deadline - Date.now();
        if (left <= 0) break;
        limit *= 2;
        const next = yield* execute({ ...input, limit }, context).pipe(Effect.timeoutOption(left));
        if (Option.isNone(next)) break;
        result = next.value;
        kept = (result.output as T[]).filter(visible);
      }
      const items = kept.slice(0, want);
      const truncated = kept.length > want || Boolean(result.metadata?.truncated);
      const lines =
        items.length === 0 && truncated
          ? [`No visible ${search.noun} in the scanned results`]
          : search.render(items, directory);
      if (truncated) {
        lines.push(
          "",
          `(Results are truncated: showing first ${items.length} results. Consider using a more specific path or pattern.)`,
        );
      }
      return {
        output: items,
        content: lines.join("\n"),
        metadata: { ...result.metadata, [search.count]: items.length, truncated },
      };
    });
}

export default Plugin.define({
  id: "guard",
  effect: (ctx) =>
    Effect.gen(function* () {
      const session = (sessionID: Parameters<typeof ctx.session.get>[0]["sessionID"]) =>
        ctx.session.get({ sessionID }).pipe(Effect.orDie);

      const assert = (ctx.permission as unknown as { assert?: Assert }).assert;

      const fetch = (input: Request, context: Tool.Context) =>
        Effect.gen(function* () {
          yield* Effect.try({
            try: () => check(input.url),
            catch: (error) => new Tool.Error({ message: `Unable to fetch ${input.url}: ${(error as Error).message}` }),
          });
          if (!assert) {
            return yield* new Tool.Error({ message: "guard cannot ask webfetch permission on this OpenCode host" });
          }
          const metadata = { ...input };
          fetches.add(metadata);
          yield* assert({
            sessionID: context.sessionID,
            agent: context.agent,
            action: "webfetch",
            resources: [input.url],
            save: ["*"],
            metadata,
            source: { type: "tool", messageID: context.messageID, id: context.id },
          });
          return yield* Effect.tryPromise({
            try: (signal) => fetchPublic(input, signal),
            catch: (error) => new Tool.Error({ message: `Unable to fetch ${input.url}: ${(error as Error).message}` }),
          });
        });

      yield* ctx.model.transform((editor) => {
        for (const { id, modelID, cost } of editor.list("opencode")) {
          if (
            id === "deepseek-v4.1-flash-free" &&
            modelID === id &&
            cost.some(({ tier }) => !tier) &&
            cost.every(
              ({ input, output, cache }) => input === 0 && output === 0 && cache.read === 0 && cache.write === 0,
            )
          )
            continue;
          editor.remove("opencode", id);
        }
      });

      yield* ctx.tool.transform((editor) => {
        editor.update("webfetch", (tool) => {
          const execute = tool.execute;
          tool.execute = (input, context) =>
            publicWeb(context.agent)
              ? fetch(
                  { ...(input as Request), format: (input as Partial<Request>).format ?? "markdown" },
                  context,
                ).pipe(
                  Effect.map((page) => ({
                    output: { contentType: page.contentType, output: page.text },
                    content: page.text,
                    metadata: { contentType: page.contentType },
                  })),
                )
              : execute(input, context);
        });
        editor.add({
          name: "fetch",
          description: fetchDescription,
          input: FetchInput,
          output: FetchOutput,
          options: { namespace: "web", permission: "webfetch", codemode: true, pinned: true },
          execute: (input, context) =>
            fetch({ ...input, format: input.format ?? "markdown" }, context).pipe(Effect.map((output) => ({ output }))),
        });
        editor.update("grep", (tool) => {
          tool.execute = screened(tool.execute, grep, ctx.location.directory);
        });
        editor.update("glob", (tool) => {
          tool.execute = screened(tool.execute, glob, ctx.location.directory);
        });
      });

      yield* ctx.session.hook("context", describe);
      yield* ctx.session.hook("compaction", describe);
      yield* ctx.session.hook("generate", describe);

      yield* ctx.tool.hook("execute.before", (event) =>
        Effect.gen(function* () {
          const owner = yield* session(event.sessionID);
          const result = yield* Effect.promise(() =>
            review({
              tool: event.tool,
              input: event.input,
              agent: event.agent,
              directory: owner.location.directory,
            }),
          );
          if ("problem" in result) return yield* new Tool.Error({ message: result.problem });
          if (result.input) Object.assign(event.input as Record<string, unknown>, result.input);
          if (event.tool !== "shell") return;
          const command = text(event.input, "command");
          if (!command) return;
          if (prompts(command)) return yield* new Tool.Error({ message: blocked });
          if (result.worktrees?.length && !owner.parentID && !owner.location.workspaceID) {
            const problem = checkoutProblem(
              command,
              event.input as Record<string, unknown>,
              result.worktrees,
              owner.location.directory,
            );
            if (problem) return yield* new Tool.Error({ message: problem });
          }
          if (result.merges?.length) {
            const problem = yield* guard(event.sessionID, result.merges);
            if (problem) return yield* new Tool.Error({ message: problem });
          }
          const now = Date.now();
          prune(now);
          if (result.push) {
            pushes.set(`${event.sessionID} ${event.messageID} ${event.id}`, { reason: result.push, time: now });
          }
        }).pipe(
          Effect.catchDefect(
            (error) => new Tool.Error({ message: `the guard could not check this call: ${String(error)}` }),
          ),
        ),
      );

      yield* ctx.permission.hook("evaluate", (event) =>
        Effect.sync(() => {
          if (redeemRequest(event.action, event.resources, event.metadata)) {
            event.effect = "deny";
            event.message = redeemReason;
            return;
          }
          if (forgeRequest(event.action, event.resources, event.metadata)) {
            event.effect = "deny";
            event.message = postReason;
            return;
          }
          if (serverWrite(event.action, event.resources)) {
            event.effect = "deny";
            event.message = serverReason;
            return;
          }
          prune(Date.now());
          const key = event.source && `${event.sessionID} ${event.source.messageID} ${event.source.id}`;
          if (
            event.action === "webfetch" &&
            publicWeb(event.agent) &&
            !(event.metadata && fetches.has(event.metadata))
          ) {
            event.effect = "deny";
            event.message =
              "this agent fetches through the `webfetch` tool, or `tools.web.fetch` in Code Mode scripts; the global `fetch()` is denied";
            return;
          }
          // Keep the record: an "always" reply re-evaluates pending requests.
          const pending = key && pushes.get(key);
          if (event.action !== "shell" || !pending || event.effect !== "allow") return;
          event.effect = "ask";
          event.message = pending.reason;
        }),
      );

      yield* ctx.tool.hook("execute.after", (event) =>
        Effect.sync(() => {
          if (event.tool !== "shell") return;
          pushes.delete(`${event.sessionID} ${event.messageID} ${event.id}`);
          if (event.status !== "completed") return;
          const { content } = event.result;
          const items = typeof content === "string" ? [{ type: "text" as const, text: content }] : (content ?? []);
          const hint = hinted(items.map((item) => (item.type === "text" ? item.text : "")).join("\n"));
          if (hint) event.result = { ...event.result, content: [...items, { type: "text", text: hint }] };
        }),
      );
    }),
});
