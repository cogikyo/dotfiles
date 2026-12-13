import { Plugin } from "@opencode/plugin";
import { Goal } from "@opencode/schema/goal";
import { Effect, Fiber, Schema } from "effect";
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

export function line(drive: Drive, decider = false) {
  if (drive.on) {
    return decider
      ? `Drive is on since ${drive.at}.`
      : `Drive is on since ${drive.at}. Load the drive skill and follow Driven runs.`;
  }
  return `Drive is off since ${drive.at}. Drive was turned OFF: earlier drive skill rules and verify/decide packets no longer authorize anything.`;
}

export function driveKey(rootID: string) {
  return PREFIX + rootID;
}

export async function readDriveStates(
  get: (key: string) => Promise<unknown>,
  rootIDs: readonly string[],
  onError?: (rootID: string, error: unknown) => void,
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
  return { states };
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

    const rpc = await ctx.rpc.register(api, {
      state: async ({ sessionID }) => {
        const id = await root(sessionID);
        return { root: id, on: (await read(id))?.on ?? false };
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
        ),
    });

    const write = async (id: string, on: boolean) => {
      const next = { on, at: new Date().toISOString().replace(/\.\d+Z$/, "Z") };
      await ctx.storage.set(driveKey(id), next);
      await rpc.events.emit("changed", { root: id, on });
      if (!on) pause(ctx, id).catch((error: unknown) => fail("goal pause", error));
    };

    const set = (id: string, on: boolean) =>
      serial(id, async () => {
        if (((await read(id))?.on ?? false) === on) return false;
        await write(id, on);
        return true;
      });

    await ctx.session.hook("context", async (event) => {
      try {
        const target = await reader(event.sessionID, event.agent);
        if (!target) return;
        const drive = await read(target.root);
        event.system.push({ type: "text", text: drive ? line(drive, target.decider) : "Drive is off." });
      } catch (error) {
        fail("context", error);
        event.system.push({ type: "text", text: "Drive state is unavailable; treat drive as off." });
      }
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
    const watch = async () => {
      for await (const event of ctx.event.subscribe({ types: ["session.deleted"], signal: controller.signal }))
        await forget(event.data.sessionID);
    };
    watch().catch((error: unknown) => {
      if (!controller.signal.aborted) fail("event stream", error);
    });
    sweep(ctx, forget, fail).catch((error: unknown) => fail("sweep deleted sessions", error));

    return () => controller.abort();
  },
});
