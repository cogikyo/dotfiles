import { Plugin } from "@opencode/plugin";
import { Goal } from "@opencode/schema/goal";
import { Effect, Fiber, Schema } from "effect";
import { reconcileDrive } from "../agy/turn.ts";
import { api as workflow, type WorkflowDriveState } from "../workflow/rpc.ts";
import { api, DriveAt, MAX_ROOT_IDS, RootID, type DriveState, type EnableResult, type StatesOutput } from "./rpc.ts";

const PREFIX = "root/";
const DECIDER = "verify/decide";

const Drive = Schema.Struct({ on: Schema.Boolean, at: Schema.String });
type Drive = typeof Drive.Type;
const valid = Schema.is(Drive);
const isRootID = Schema.is(RootID);
const isDriveAt = Schema.is(DriveAt);
const stored = (value: unknown): value is Drive =>
  valid(value) && isDriveAt(value.at) && Number.isFinite(Date.parse(value.at));

const queues = new Map<string, Promise<unknown>>();

function serial<T>(id: string, work: () => Promise<T>) {
  const run = (queues.get(id) ?? Promise.resolve()).then(work);
  const tail = run.catch(() => undefined);
  queues.set(id, tail);
  void tail.finally(() => {
    if (queues.get(id) === tail) queues.delete(id);
  });
  return run;
}

function nowUTC() {
  return new Date().toISOString().replace(/\.\d+Z$/, "Z");
}

export function line(drive: Drive, decider = false) {
  if (drive.on) {
    return decider
      ? `Drive is on since ${drive.at}.`
      : `Drive is on since ${drive.at}. Load the drive skill and follow Driven runs.`;
  }
  return `Drive is off since ${drive.at}. Drive was turned OFF: earlier drive skill rules and verify/decide packets no longer authorize anything.`;
}

export function workflowLine(
  grant: { readonly at: string; readonly approval: string; readonly rev: number },
  decider = false,
) {
  const scope = `Drive is on since ${grant.at}. Scope: this approved workflow run only (approval ${grant.approval}, rev ${grant.rev}); it turns off automatically when this workflow completes, ends, or is replaced, or if turned off manually.`;
  return decider
    ? `${scope} Limit driven authority to this approved workflow run only; new or revised workflows, user steps, and nondelegable decisions stay with the user.`
    : `${scope} Load the drive skill and follow Driven runs within this run only; new or revised workflows, user steps, and nondelegable decisions still stay with the user.`;
}

export function expiredLine(at: string) {
  return `Drive is off since ${at}. Workflow drive ended: earlier drive skill rules and verify/decide packets no longer authorize anything.`;
}

export function driveKey(rootID: string) {
  return PREFIX + rootID;
}

export type TemporaryDrive = (rootIDs: readonly string[]) => Promise<ReadonlyMap<string, WorkflowDriveState>>;

export async function readDriveStates(
  get: (key: string) => Promise<unknown>,
  rootIDs: readonly string[],
  onError?: (rootID: string, error: unknown) => void,
  temporary?: TemporaryDrive,
): Promise<StatesOutput> {
  if (rootIDs.length > MAX_ROOT_IDS || !rootIDs.every(isRootID)) {
    throw new Error(`drive: invalid rootIDs batch (max ${MAX_ROOT_IDS})`);
  }
  const unique = [...new Set(rootIDs)];
  const states = await Promise.all(
    unique.map(async (id): Promise<DriveState> => {
      let value: unknown;
      try {
        value = await get(driveKey(id));
      } catch (error) {
        onError?.(id, error);
        return { root: id, status: "unavailable" };
      }
      if (value === undefined) return { root: id, status: "off" };
      if (!stored(value)) return { root: id, status: "unavailable" };
      return { root: id, status: value.on ? "on" : "off", at: value.at };
    }),
  );
  const check = temporary ? states.filter((entry) => entry.status === "off").map((entry) => entry.root) : [];
  if (!check.length || !temporary) return { states };
  let temp: ReadonlyMap<string, WorkflowDriveState>;
  try {
    temp = await temporary(check);
  } catch (error) {
    for (const id of check) onError?.(id, error);
    return {
      states: states.map((entry) => (entry.status === "off" ? { root: entry.root, status: "unavailable" } : entry)),
    };
  }
  return {
    states: states.map((entry) => {
      if (entry.status !== "off") return entry;
      const found = temp.get(entry.root);
      if (!found || found.status === "unavailable") return { root: entry.root, status: "unavailable" };
      if (found.status === "on" && found.at) return { root: entry.root, status: "on", at: found.at };
      return entry;
    }),
  };
}

function explain(error: unknown) {
  return error instanceof Error ? error.message : JSON.stringify(error);
}

const missing = Schema.is(Schema.Struct({ _tag: Schema.Literal("Session.NotFoundError") }));

async function sweep(
  ctx: Plugin.Context,
  forget: (sessionID: string) => Promise<unknown>,
  fail: (what: string, error: unknown) => unknown,
  after?: string,
) {
  const page = await ctx.storage.scan({ prefix: PREFIX, after, limit: 100 });
  const ids = page.entries.map(({ key }) => key.slice(PREFIX.length));
  const gone = await Promise.all(
    ids.map((sessionID) =>
      ctx.session.get({ sessionID }).then(
        () => undefined,
        (error: unknown) => {
          if (missing(error)) return sessionID;
          fail(`sweep lookup of ${sessionID}`, error);
          return undefined;
        },
      ),
    ),
  );
  await Promise.all(gone.filter((id) => id !== undefined).map(forget));
  if (page.next) await sweep(ctx, forget, fail, page.next);
}

async function pause(ctx: Plugin.Context, sessionID: string) {
  const goal = await ctx.rpc(Goal.Definition).get({ sessionID });
  if (goal?.status === "active") await ctx.session.command({ sessionID, name: "goal", text: "pause" });
}

export default Plugin.define({
  id: "drive",
  async setup(ctx) {
    const fiber = Fiber.getCurrent();
    if (!fiber) throw new Error("drive: setup started outside the plugin fiber");
    const log = Effect.runForkWith(fiber.context);
    const fail = (what: string, error: unknown) =>
      log(Effect.logError(`drive: ${what} failed`, { error: explain(error) }));

    const read = async (root: string) => {
      const value = await ctx.storage.get(driveKey(root));
      return valid(value) ? value : undefined;
    };

    const root = async (sessionID: string): Promise<string> => {
      const session = await ctx.session.get({ sessionID });
      return session.parentID ? root(session.parentID) : session.id;
    };

    const reader = async (sessionID: string, agent: string) => {
      const session = await ctx.session.get({ sessionID });
      if (!session.parentID) return { root: session.id, decider: agent === DECIDER };
      if (agent !== DECIDER) return;
      const parent = await ctx.session.get({ sessionID: session.parentID });
      return parent.parentID ? undefined : { root: parent.id, decider: true };
    };

    const workflowDrives: TemporaryDrive = async (rootIDs) => {
      const { states } = await ctx.rpc(workflow).drives({ rootIDs });
      return new Map(states.map((entry) => [entry.root, entry]));
    };

    const effectiveOn = async (id: string) => {
      if ((await read(id))?.on) return true;
      const entry = (await workflowDrives([id])).get(id);
      if (!entry || entry.status === "unavailable") throw new Error(`workflow drive unavailable for ${id}`);
      return entry.status === "on";
    };

    const contextLine = async (id: string, decider: boolean) => {
      const drive = await read(id);
      if (drive?.on) return line(drive, decider);
      const temp = (await workflowDrives([id])).get(id);
      if (!temp || temp.status === "unavailable") return "Drive state is unavailable; treat drive as off.";
      if (temp.status === "on") {
        if (!temp.at || !temp.approval || !temp.rev) return "Drive state is unavailable; treat drive as off.";
        return workflowLine({ at: temp.at, approval: temp.approval, rev: temp.rev }, decider);
      }
      if (drive) return line(drive, decider);
      if (temp.expired) return expiredLine(temp.expired);
      return "Drive is off.";
    };

    const rpc = await ctx.rpc.register(api, {
      state: async ({ sessionID }) => {
        const id = await root(sessionID);
        return { root: id, on: await effectiveOn(id) };
      },
      set: async ({ sessionID, on }) => {
        const id = await root(sessionID);
        await set(id, on);
        return { root: id, on };
      },
      enableIfUnset: ({ sessionID }) =>
        serial<typeof EnableResult.Type>(sessionID, async () => {
          try {
            const session = await ctx.session.get({ sessionID });
            if (session.id !== sessionID || session.parentID) return "unavailable";
            const value = await ctx.storage.get(driveKey(sessionID));
            if (value !== undefined) return stored(value) ? "preserved" : "unavailable";
          } catch (error) {
            fail("conditional lookup", error);
            return "unavailable";
          }
          try {
            await write(sessionID, true);
            return "enabled";
          } catch (error) {
            fail("conditional enable", error);
            return "uncertain";
          }
        }),
      states: ({ rootIDs }) =>
        readDriveStates(
          (key) => ctx.storage.get(key),
          rootIDs,
          (id, error) => fail(`states lookup of ${id}`, error),
          workflowDrives,
        ),
    });

    const write = async (
      id: string,
      on: boolean,
      options?: { readonly at?: string; readonly pauseGoal?: boolean; readonly emit?: boolean },
    ) => {
      const next = { on, at: options?.at ?? nowUTC() };
      await ctx.storage.set(driveKey(id), next);
      if (options?.emit !== false) await rpc.events.emit("changed", { root: id, on });
      if (!on && options?.pauseGoal !== false) pause(ctx, id).catch((error: unknown) => fail("goal pause", error));
    };

    const set = (id: string, on: boolean) =>
      serial(id, async () => {
        const before = (await read(id))?.on ?? false;
        if (on) {
          if (before) return false;
          await write(id, true);
          return true;
        }
        const at = nowUTC();
        let revoked = false;
        let revokeError: unknown;
        try {
          revoked = (await ctx.rpc(workflow).revokeDrive({ root: id, at })).revoked;
        } catch (error) {
          revokeError = error;
        }
        if (before) {
          await write(id, false, { at, pauseGoal: true, emit: revokeError === undefined });
          if (revokeError) throw revokeError;
          return true;
        }
        if (revokeError) throw revokeError;
        if (!revoked) return false;
        await write(id, false, { at, pauseGoal: false });
        return true;
      });

    await ctx.session.hook("context", async (event) => {
      let text: string;
      try {
        const target = await reader(event.sessionID, event.agent);
        if (!target) return;
        text = await contextLine(target.root, target.decider);
      } catch (error) {
        fail("context", error);
        text = "Drive state is unavailable; treat drive as off.";
      }
      event.system.push({ type: "text", text });
      await reconcileDrive(event.sessionID, text);
    });

    await ctx.tool.transform((editor) =>
      editor.add({
        name: "drive_off",
        description:
          "Turn drive off for this session tree when the user says to stop driving. Only the root session may call it.",
        input: Schema.Struct({}),
        options: { codemode: false },
        execute: async (_input, context) => {
          const session = await ctx.session.get({ sessionID: context.sessionID });
          if (session.parentID) throw new Error("drive_off: only the root session can turn drive off");
          const changed = await set(session.id, false);
          return { content: changed ? "Drive turned off." : "Drive was already off." };
        },
      }),
    );

    const forget = (sessionID: string) =>
      ctx.storage.remove(PREFIX + sessionID).catch((error: unknown) => fail("forget deleted session", error));

    const controller = new AbortController();
    const syncWorkflow = (id: string) =>
      serial(id, async () => {
        if ((await read(id))?.on) return;
        const on = await effectiveOn(id);
        await rpc.events.emit("changed", { root: id, on });
      });

    const watch = async () => {
      for await (const event of ctx.event.subscribe({ types: ["session.deleted"], signal: controller.signal }))
        await forget(event.data.sessionID);
    };
    const watchWorkflow = async () => {
      for await (const event of ctx.rpc(workflow).events.subscribe("changed", { signal: controller.signal })) {
        if (event.data.drive === undefined) continue;
        await syncWorkflow(event.data.root).catch((error: unknown) =>
          fail(`sync workflow drive for ${event.data.root}`, error),
        );
      }
    };
    watch().catch((error: unknown) => {
      if (!controller.signal.aborted) fail("event stream", error);
    });
    watchWorkflow().catch((error: unknown) => {
      if (!controller.signal.aborted) fail("workflow event stream", error);
    });
    sweep(ctx, forget, fail).catch((error: unknown) => fail("sweep deleted sessions", error));

    return () => controller.abort();
  },
});
