import { isUtf8 } from "node:buffer";
import { constants } from "node:fs";
import { open, readFile, readlink, realpath, stat } from "node:fs/promises";
import path from "node:path";
import type { Plugin } from "@opencode/plugin";
import type { PermissionEvaluation } from "@opencode/plugin/promise/permission";
import { Agent } from "@opencode/schema/agent";
import { Session } from "@opencode/schema/session";
import { SessionMessage } from "@opencode/schema/session-message";
import { Tool } from "@opencode/schema/tool";
import { Effect } from "effect";
import { confine, within } from "../guard/paths.ts";
import { credential, shellDenied } from "../guard/policy.ts";
import { review } from "../guard/review.ts";
import { needs, type Need } from "./calls.ts";

export type Finished = {
  tool: "read" | "edit";
  path: string;
  real: string;
  lane: { session: string; agent: string; directory: string };
  granted: Need[];
  source: { type: "tool"; messageID: string; id: string };
};

type Host = Pick<Plugin.Context, "tool" | "permission">;
type Settle = (request: PermissionEvaluation) => Promise<PermissionEvaluation["effect"]>;

const SETTLES = Symbol.for("opencode.agy.settles");
const deadline = 20_000;
const largest = 64 * 1024;
const claudeOff = ["OPENCODE_DISABLE_CLAUDE_CODE", "OPENCODE_DISABLE_CLAUDE_CODE_PROMPT"].some((name) =>
  /^(?:1|true)$/i.test(process.env[name] ?? ""),
);
const names = claudeOff ? ["AGENTS.md"] : ["AGENTS.md", "CLAUDE.md"];
const changed =
  "This file changed after your edit, so its text may differ from what you wrote. Read it again before you edit the same lines.";
const told = new Map<string, Set<string>>();

function settles(): Map<string, Settle> {
  const host = globalThis as typeof globalThis & { [SETTLES]?: Map<string, Settle> };
  return (host[SETTLES] ??= new Map());
}

export function settling({ sessionID, source }: PermissionEvaluation) {
  return source && settles().get(`${sessionID} ${source.messageID} ${source.id}`);
}

export function forget(conversation: string) {
  told.delete(conversation);
}

export async function finish(host: Host, call: Finished, conversation: string, signal: AbortSignal) {
  const limit = AbortSignal.any([signal, AbortSignal.timeout(deadline)]);
  limit.throwIfAborted();
  if (call.tool === "edit") return Promise.race([format(host, call, limit), expiry(limit)]);
  const found = await Promise.race([rules(host, call, told.get(conversation)), expiry(limit)]);
  limit.throwIfAborted();
  const heard = told.get(conversation) ?? new Set();
  told.set(conversation, heard);
  const fresh = found.filter(({ file }) => !heard.has(file));
  for (const { file } of fresh) heard.add(file);
  return fresh.map(({ file, text }) => `Instructions from: ${file}\n${text}`).join("\n\n");
}

function expiry(signal: AbortSignal) {
  const { promise, reject } = Promise.withResolvers<never>();
  signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  return promise;
}

async function intact(call: Finished) {
  return (await realpath(call.path)) === call.real && (await stat(call.real)).isFile();
}

async function format(host: Host, call: Finished, signal: AbortSignal) {
  const { session, agent, directory } = call.lane;
  if (shellDenied(agent) || !(await intact(call))) return "";
  if (!(await permits(host, call, [{ action: "shell", resources: ["*"], save: [] }]))) return "";
  if ("problem" in (await review({ tool: "edit", input: { path: call.path }, agent, directory }))) return "";
  const before = await readFile(call.path);
  if (!isUtf8(before)) return "";
  const write = (await host.tool.list()).find((tool) => tool.id === "write");
  if (!write) throw new Error("OpenCode has no `write` tool");
  const current = async () => (await intact(call)) && before.equals(await readFile(call.path)) && !signal.aborted;
  await settled(call, current, () =>
    write.execute(
      { path: call.path, content: before.toString() },
      {
        sessionID: Session.ID.make(session),
        agent: Agent.ID.make(agent),
        messageID: SessionMessage.ID.make(call.source.messageID),
        id: Tool.CallID.make(call.source.id),
        progress: async () => {},
        signal,
        tool: { call: () => Effect.fail(new Tool.Error({ message: "`write` cannot call other tools here" })) },
      },
    ),
  );
  return before.equals(await readFile(call.path)) ? "" : changed;
}

async function rules(host: Host, call: Finished, heard: ReadonlySet<string> | undefined) {
  const found: { file: string; text: string }[] = [];
  if (call.granted.some(({ action }) => action === "external_directory") || !(await intact(call))) return found;
  const root = await realpath(call.lane.directory);
  for (let dir = path.dirname(call.real); !within(root, dir); dir = path.dirname(dir)) {
    if (path.join(dir, names[0]) === call.real) continue;
    for (const file of names.map((name) => path.join(dir, name)).filter((item) => item !== call.real)) {
      if (heard?.has(file)) break;
      const text = await load(host, call, file).catch(() => undefined);
      if (text === undefined) continue;
      found.push({ file, text });
      break;
    }
  }
  return found;
}

async function load(host: Host, call: Finished, file: string) {
  const handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const real = await readlink(`/proc/self/fd/${handle.fd}`);
    if ((await confine(file, "/", false)) !== real || (credential(file) ?? credential(real))) return undefined;
    const reads = [file, real].flatMap((item) => needs("read", { path: item }, call.lane));
    if (!(await permits(host, call, reads))) return undefined;
    const info = await handle.stat();
    if (!info.isFile() || info.size > largest) return undefined;
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(info.size), 0, info.size, 0);
    return buffer.toString("utf8", 0, bytesRead);
  } finally {
    await handle.close();
  }
}

async function permits(host: Host, call: Finished, wanted: Need[]) {
  const { session, agent } = call.lane;
  const asks = () =>
    wanted.reduce(
      (chain, { action, resources }) =>
        chain.then(() => host.permission.assert({ sessionID: session, agent, action, resources, source: call.source })),
      Promise.resolve(),
    );
  return settled({ ...call, granted: [] }, async () => true, asks).then(
    () => true,
    () => false,
  );
}

async function settled<T>(call: Finished, current: () => Promise<boolean>, work: () => Promise<T>) {
  const key = `${call.lane.session} ${call.source.messageID} ${call.source.id}`;
  settles().set(key, async ({ action, resources, effect }) => {
    const granted = call.granted.some(
      (need) => need.action === action && Bun.deepEquals(need.resources, [...resources]),
    );
    return (effect === "allow" || (effect === "ask" && granted)) && (await current()) ? "allow" : "deny";
  });
  try {
    return await work();
  } finally {
    settles().delete(key);
  }
}
