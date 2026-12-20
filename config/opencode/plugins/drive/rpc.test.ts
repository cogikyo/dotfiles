import { expect, test } from "bun:test";
import type { StandardSchemaV1 } from "@standard-schema/spec";
import { Effect } from "effect";
import { api, MAX_ROOT_IDS } from "./rpc.ts";
import plugin, { driveKey, readDriveStates } from "./server.ts";

function validate<T>(schema: StandardSchemaV1<unknown, T>, value: unknown) {
  const result = schema["~standard"].validate(value);
  if (result instanceof Promise) throw new Error("expected synchronous schema validation");
  return result;
}

function expectValid<T>(schema: StandardSchemaV1<unknown, T>, value: unknown): T {
  const result = validate(schema, value);
  expect(result.issues).toBeUndefined();
  if (result.issues) throw new Error(result.issues.map((issue) => issue.message).join("; "));
  return result.value;
}

test("drive.states input schema screens rootIDs and enforces the 100-ID bound", () => {
  expectValid(api.methods.states.input, { rootIDs: [] });
  expectValid(api.methods.states.input, {
    rootIDs: Array.from({ length: MAX_ROOT_IDS }, (_, index) => `ses_root_${index}`),
  });
  expectValid(api.methods.states.input, { rootIDs: ["ses_0123456789abcdefghijklmnop"] });

  expect(
    validate(api.methods.states.input, {
      rootIDs: Array.from({ length: MAX_ROOT_IDS + 1 }, (_, index) => `ses_root_${index}`),
    }).issues,
  ).toBeDefined();
  for (const bad of ["", "root_1", "ses_", "ses_../escape", "ses_a/b", "ses_a b", `ses_${"a".repeat(61)}`]) {
    expect(validate(api.methods.states.input, { rootIDs: [bad] }).issues).toBeDefined();
  }
});

test("readDriveStates distinguishes on, explicit off, absent off, and unavailable without reading unscreened input", async () => {
  const store = new Map<string, unknown>([
    [driveKey("ses_on"), { on: true, at: "2026-12-05T12:00:00Z" }],
    [driveKey("ses_off"), { on: false, at: "2026-12-05T11:30:00Z" }],
    [driveKey("ses_bad_shape"), { on: "yes" }],
    [driveKey("ses_bad_at"), { on: true, at: "not-a-timestamp" }],
    [driveKey("ses_null"), null],
  ]);
  const reads: string[] = [];
  const errors: string[] = [];
  const get = async (key: string) => {
    reads.push(key);
    if (key === driveKey("ses_err")) throw new Error("kv locked");
    return store.get(key);
  };

  const output = expectValid(
    api.methods.states.output,
    await readDriveStates(
      get,
      ["ses_on", "ses_off", "ses_absent", "ses_bad_shape", "ses_bad_at", "ses_null", "ses_err", "ses_on"],
      (id) => errors.push(id),
    ),
  );

  expect(output).toEqual({
    states: [
      { root: "ses_on", status: "on", at: "2026-12-05T12:00:00Z" },
      { root: "ses_off", status: "off", at: "2026-12-05T11:30:00Z" },
      { root: "ses_absent", status: "off" },
      { root: "ses_bad_shape", status: "unavailable" },
      { root: "ses_bad_at", status: "unavailable" },
      { root: "ses_null", status: "unavailable" },
      { root: "ses_err", status: "unavailable" },
    ],
  });
  expect(reads).toEqual([
    "root/ses_on",
    "root/ses_off",
    "root/ses_absent",
    "root/ses_bad_shape",
    "root/ses_bad_at",
    "root/ses_null",
    "root/ses_err",
  ]);
  expect(errors).toEqual(["ses_err"]);

  const beforeBad = reads.length;
  const rejected = await readDriveStates(get, ["ses_ok", "../bad"]).then(
    () => undefined,
    (error: unknown) => error,
  );
  expect(rejected).toBeInstanceOf(Error);
  expect(reads.length).toBe(beforeBad);
});

type RegisteredHandler = (input: unknown, context: unknown) => Promise<unknown>;

function makeRpcError(type: string, message: string, data?: unknown) {
  return { type, message, data };
}

function emptyEvents() {
  return {
    async *[Symbol.asyncIterator]() {},
  };
}

async function loadDrivePlugin() {
  const kv = new Map<string, unknown>();
  const emitted: Array<{ name: string; data: unknown }> = [];
  let sessionGets = 0;
  let kvWrites = 0;
  let kvRemoves = 0;
  let handlers: Record<string, RegisteredHandler> | undefined;

  const sessions = new Map<string, { id: string; parentID?: string }>([
    ["ses_root", { id: "ses_root" }],
    ["ses_child", { id: "ses_child", parentID: "ses_root" }],
  ]);

  const rpc = Object.assign(
    (definition?: { id?: string }) =>
      definition?.id === "workflow"
        ? {
            drives: async ({ rootIDs }: { rootIDs: readonly string[] }) => ({
              states: rootIDs.map((root) => ({ root, status: "off" as const })),
            }),
            revokeDrive: async () => ({ revoked: false }),
            events: { subscribe: emptyEvents },
          }
        : { get: async () => undefined },
    {
      register: async (_definition: unknown, map: Record<string, RegisteredHandler>) => {
        handlers = map;
        return {
          dispose: async () => undefined,
          events: {
            emit: async (name: string, data: unknown) => {
              emitted.push({ name, data });
            },
          },
        };
      },
    },
  );

  const ctx = {
    rpc,
    storage: {
      get: async (key: string) => {
        if (key === driveKey("ses_broken")) throw new Error("storage offline");
        return kv.get(key);
      },
      set: async (key: string, value: unknown) => {
        kvWrites += 1;
        kv.set(key, value);
      },
      remove: async (key: string) => {
        kvRemoves += 1;
        kv.delete(key);
      },
      scan: async () => ({ entries: [] }),
    },
    session: {
      get: async ({ sessionID }: { sessionID: string }) => {
        sessionGets += 1;
        const found = sessions.get(sessionID);
        if (!found) throw new Error(`missing ${sessionID}`);
        return found;
      },
      hook: async () => ({ dispose: async () => undefined }),
      command: async () => undefined,
    },
    tool: {
      transform: async () => ({ dispose: async () => undefined }),
    },
    event: {
      subscribe: emptyEvents,
    },
  };

  const cleanup = await Effect.runPromise(Effect.promise(() => Promise.resolve(plugin.setup(ctx as never))));
  const call = (name: string, input: unknown) =>
    handlers![name](input, { signal: new AbortController().signal, error: makeRpcError });

  return {
    call,
    emitted,
    counts: () => ({ sessionGets, kvWrites, kvRemoves, events: emitted.length }),
    close: async () => {
      await cleanup?.();
    },
  };
}

test("drive.states reuses drive KV without session lookups or mutations while preserving drive.state and drive.set", async () => {
  const drive = await loadDrivePlugin();
  try {
    expect(expectValid(api.methods.state.output, await drive.call("state", { sessionID: "ses_child" }))).toEqual({
      root: "ses_root",
      on: false,
    });
    expect(expectValid(api.methods.set.output, await drive.call("set", { sessionID: "ses_child", on: true }))).toEqual({
      root: "ses_root",
      on: true,
    });
    expectValid(api.events.changed.schema, drive.emitted.at(-1)?.data);

    const before = drive.counts();
    const batch = expectValid(
      api.methods.states.output,
      await drive.call("states", { rootIDs: ["ses_root", "ses_never", "ses_broken"] }),
    );
    expect(drive.counts()).toEqual(before);

    expect(batch.states[0]?.root).toBe("ses_root");
    expect(batch.states[0]?.status).toBe("on");
    expect(batch.states[0]?.at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    expect(batch.states[1]).toEqual({ root: "ses_never", status: "off" });
    expect(batch.states[2]).toEqual({ root: "ses_broken", status: "unavailable" });

    await drive.call("set", { sessionID: "ses_root", on: false });
    const afterOff = expectValid(api.methods.states.output, await drive.call("states", { rootIDs: ["ses_root"] }));
    expect(afterOff.states[0]?.status).toBe("off");
    expect(afterOff.states[0]?.at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
  } finally {
    await drive.close();
  }
});
