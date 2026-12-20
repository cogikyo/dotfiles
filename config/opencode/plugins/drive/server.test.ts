import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import plugin, { driveKey, line } from "./server.ts";

type ContextEvent = {
  sessionID: string;
  agent: string;
  system: Array<{ type: string; text: string }>;
};

type ToolDef = {
  name: string;
  execute: (input: Record<string, unknown>, context: { sessionID: string }) => Promise<{ content: string }>;
};

type RpcHandler = (input: unknown, context: unknown) => Promise<unknown>;

function emptyEvents() {
  return {
    async *[Symbol.asyncIterator]() {},
  };
}

async function createDriveHarness(kv = new Map<string, unknown>()) {
  const hooks = { beforeWrite: async () => {}, beforeEmit: () => {} };
  const commands: unknown[] = [];
  const emitted: Array<{ name: string; data: unknown }> = [];
  const synthetics: unknown[] = [];
  const sessions = new Map<string, { id: string; parentID?: string }>([
    ["ses_root", { id: "ses_root" }],
    ["ses_other", { id: "ses_other" }],
    ["ses_decider", { id: "ses_decider", parentID: "ses_root" }],
    ["ses_worker", { id: "ses_worker", parentID: "ses_root" }],
    ["ses_grandchild", { id: "ses_grandchild", parentID: "ses_worker" }],
    ["ses_broken_kv", { id: "ses_broken_kv" }],
    ["ses_decider_broken", { id: "ses_decider_broken", parentID: "ses_broken_kv" }],
  ]);

  let contextHook: ((event: ContextEvent) => Promise<void>) | undefined;
  let tool: ToolDef | undefined;
  let handlers: Record<string, RpcHandler> | undefined;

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
        : { get: async () => ({ status: "active" }) },
    {
      register: async (_definition: unknown, map: Record<string, RpcHandler>) => {
        handlers = map;
        return {
          dispose: async () => undefined,
          events: {
            emit: async (name: string, data: unknown) => {
              hooks.beforeEmit();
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
        if (key === driveKey("ses_broken_kv")) throw new Error("kv read failed");
        return kv.get(key);
      },
      set: async (key: string, value: unknown) => {
        await hooks.beforeWrite();
        kv.set(key, value);
      },
      remove: async (key: string) => {
        kv.delete(key);
      },
      scan: async () => ({ entries: [] }),
    },
    session: {
      get: async ({ sessionID }: { sessionID: string }) => {
        const found = sessions.get(sessionID);
        if (!found) throw new Error(`missing ${sessionID}`);
        return found;
      },
      hook: async (name: string, fn: (event: ContextEvent) => Promise<void>) => {
        if (name === "context") contextHook = fn;
        return { dispose: async () => undefined };
      },
      command: async (command: unknown) => commands.push(command),
      synthetic: async (payload: unknown) => {
        synthetics.push(payload);
      },
    },
    tool: {
      transform: async (fn: (editor: { add: (def: ToolDef) => void }) => void) => {
        fn({ add: (def) => void (tool = def) });
        return { dispose: async () => undefined };
      },
    },
    event: {
      subscribe: emptyEvents,
    },
  };

  const cleanup = await Effect.runPromise(Effect.promise(() => Promise.resolve(plugin.setup(ctx as never))));

  const atOf = (id: string) => {
    const entry = kv.get(driveKey(id));
    if (typeof entry === "object" && entry !== null && "at" in entry && typeof entry.at === "string") return entry.at;
    throw new Error(`missing drive timestamp for ${id}`);
  };

  return {
    hooks,
    commands,
    kv,
    atOf,
    emitted,
    synthetics,
    context: async (sessionID: string, agent: string) => {
      const event: ContextEvent = { sessionID, agent, system: [] };
      await contextHook!(event);
      return event.system.map((part) => part.text);
    },
    set: (sessionID: string, on: boolean) => handlers!.set({ sessionID, on }, { signal: new AbortController().signal }),
    enable: (sessionID: string) => handlers!.enableIfUnset({ sessionID }, {}),
    driveOff: (sessionID: string) => tool!.execute({}, { sessionID }),
    close: async () => {
      await cleanup?.();
    },
  };
}

describe("drive.enableIfUnset", () => {
  const id = "ses_root";
  const key = driveKey(id);
  const at = "2026-12-10T12:00:00Z";

  test.each([
    [null, "unavailable"],
    [{ on: false }, "unavailable"],
    [{ on: true, at: "bad" }, "unavailable"],
    [{ on: "yes", at }, "unavailable"],
    [{ on: true, at }, "preserved"],
    [{ on: false, at }, "preserved"],
  ] as const)("leaves the raw record %j alone", async (record, result) => {
    const h = await createDriveHarness();
    try {
      h.kv.set(key, record);
      expect(await h.enable(id)).toBe(result);
      expect(h.kv.get(key)).toBe(record);
      expect(h.emitted).toEqual([]);
    } finally {
      await h.close();
    }
  });

  test("only an absent root record can be enabled", async () => {
    const h = await createDriveHarness();
    try {
      expect(await h.enable("ses_worker")).toBe("unavailable");
      expect(await h.enable("ses_broken_kv")).toBe("unavailable");
      expect(h.kv.size).toBe(0);
      expect(h.emitted).toEqual([]);
      expect(await Promise.all([h.enable(id), h.enable(id)])).toEqual(["enabled", "preserved"]);
      expect(h.kv.get(key)).toEqual({ on: true, at: h.atOf(id) });
      expect(h.emitted).toEqual([{ name: "changed", data: { root: id, on: true } }]);
      expect(h.commands).toEqual([]);
    } finally {
      await h.close();
    }
  });

  test("a failed write or a lost event cannot certify Drive off", async () => {
    const h = await createDriveHarness();
    try {
      h.hooks.beforeWrite = async () => {
        throw new Error("write");
      };
      expect(await h.enable(id)).toBe("uncertain");
      expect(h.kv.has(key)).toBeFalse();
      h.hooks.beforeWrite = async () => {};
      h.hooks.beforeEmit = () => {
        throw new Error("emit");
      };
      expect(await h.enable(id)).toBe("uncertain");
      expect(h.kv.get(key)).toEqual({ on: true, at: h.atOf(id) });
      expect(await h.enable(id)).toBe("preserved");
    } finally {
      await h.close();
    }
  });

  test.each(["set", "drive_off"])("%s waits for an in-flight enable across plugin instances", async (method) => {
    const first = await createDriveHarness();
    const second = await createDriveHarness(first.kv);
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    first.hooks.beforeWrite = () => {
      started.resolve();
      return release.promise;
    };
    try {
      const enable = first.enable(id);
      await started.promise;
      const stop = method === "set" ? second.set("ses_worker", false) : second.driveOff(id);
      await second.set("ses_other", false);
      release.resolve();
      expect(await enable).toBe("enabled");
      expect(await stop).toEqual(method === "set" ? { root: id, on: false } : { content: "Drive turned off." });
      expect(first.kv.get(key)).toEqual({ on: false, at: first.atOf(id) });
      expect(second.emitted).toEqual([{ name: "changed", data: { root: id, on: false } }]);
      expect(second.commands).toEqual([{ sessionID: id, name: "goal", text: "pause" }]);
      expect(await first.enable(id)).toBe("preserved");
    } finally {
      release.resolve();
      await first.close();
      await second.close();
    }
  });
});

describe("drive line formatting", () => {
  const at = "2026-12-10T12:00:00Z";

  test("distinguishes root on, decider on, and off override while keeping Drive is prefix", () => {
    const rootOn = line({ on: true, at });
    expect(rootOn).toBe(`Drive is on since ${at}. Load the drive skill and follow Driven runs.`);
    expect(line({ on: true, at }, false)).toBe(rootOn);

    const deciderOn = line({ on: true, at }, true);
    expect(deciderOn).toBe(`Drive is on since ${at}.`);

    const off = `Drive is off since ${at}. Drive was turned OFF: earlier drive skill rules and verify/decide packets no longer authorize anything.`;
    expect(line({ on: false, at })).toBe(off);
    expect(line({ on: false, at }, true)).toBe(off);

    for (const text of [rootOn, deciderOn, off]) {
      expect(text.startsWith("Drive is ")).toBe(true);
    }
  });
});

describe("drive context hook", () => {
  test("injects distinct lines for root vs verify/decide across never-on, on, turned-off, and error", async () => {
    const h = await createDriveHarness();
    try {
      expect(await h.context("ses_root", "collab")).toEqual(["Drive is off."]);
      expect(await h.context("ses_decider", "verify/decide")).toEqual(["Drive is off."]);
      expect(await h.context("ses_worker", "build/general")).toEqual([]);
      expect(await h.context("ses_grandchild", "verify/decide")).toEqual([]);

      await h.set("ses_root", true);
      const onAt = h.atOf("ses_root");
      expect(await h.context("ses_root", "collab")).toEqual([
        `Drive is on since ${onAt}. Load the drive skill and follow Driven runs.`,
      ]);
      expect(await h.context("ses_root", "verify/decide")).toEqual([`Drive is on since ${onAt}.`]);
      expect(await h.context("ses_decider", "verify/decide")).toEqual([`Drive is on since ${onAt}.`]);
      expect(await h.context("ses_worker", "build/general")).toEqual([]);

      await h.set("ses_root", false);
      const offAt = h.atOf("ses_root");
      const expectedOff = `Drive is off since ${offAt}. Drive was turned OFF: earlier drive skill rules and verify/decide packets no longer authorize anything.`;
      expect(await h.context("ses_root", "collab")).toEqual([expectedOff]);
      expect(await h.context("ses_root", "verify/decide")).toEqual([expectedOff]);
      expect(await h.context("ses_decider", "verify/decide")).toEqual([expectedOff]);
      expect(h.synthetics).toEqual([]);

      expect(await h.context("ses_broken_kv", "collab")).toEqual(["Drive state is unavailable; treat drive as off."]);
      expect(await h.context("ses_decider_broken", "verify/decide")).toEqual([
        "Drive state is unavailable; treat drive as off.",
      ]);
      expect(await h.context("ses_missing", "collab")).toEqual(["Drive state is unavailable; treat drive as off."]);
    } finally {
      await h.close();
    }
  });
});

describe("drive_off tool", () => {
  test("turns drive off on root, reports already off, rejects children, and injects no synthetic", async () => {
    const h = await createDriveHarness();
    try {
      expect(await h.driveOff("ses_root")).toEqual({ content: "Drive was already off." });

      await h.set("ses_root", true);
      expect(await h.driveOff("ses_root")).toEqual({ content: "Drive turned off." });
      expect(await h.driveOff("ses_root")).toEqual({ content: "Drive was already off." });
      expect(h.synthetics).toEqual([]);

      const childError = await h.driveOff("ses_worker").then(
        () => undefined,
        (error: unknown) => (error instanceof Error ? error.message : String(error)),
      );
      expect(childError).toContain("only the root session can turn drive off");
    } finally {
      await h.close();
    }
  });
});
