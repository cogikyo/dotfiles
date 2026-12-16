import { expect, test } from "bun:test";
import type { StandardSchemaV1 } from "@standard-schema/spec";
import { Effect } from "effect";
import { active, icon, propose, recover, roles } from "./roles.ts";
import type { api, RoleResult } from "./rpc.ts";
import plugin from "./server.ts";

type Change = StandardSchemaV1.InferOutput<typeof api.methods.setRole.input>;
type Save = (change: Change) => Promise<RoleResult>;
const sessionID = "ses_here";
const title = "Plain Notes";
const owner = propose(sessionID, "owner", title);
const coordinator = propose(sessionID, "coordinator", title);
const change: Change = { sessionID, title, current: null, next: owner, enableDrive: true };

async function harness() {
  const session = {
    id: sessionID,
    title,
    time: {} as { archived?: number },
    parentID: undefined as string | undefined,
    metadata: { other: true } as Record<string, unknown>,
  };
  const calls: string[] = [];
  const failure = { update: false, drive: false };
  let save!: Save;
  const ctx = {
    app: { channel: "dev" },
    rpc: Object.assign(
      () => ({
        enableIfUnset: async (input: unknown) => {
          calls.push("drive");
          expect(input).toEqual({ sessionID });
          if (failure.drive) throw new Error("RPC unavailable");
          return "enabled";
        },
      }),
      {
        register: async (_api: unknown, handlers: { setRole: Save }) => {
          save = handlers.setRole;
        },
      },
    ),
    session: {
      get: async () => session,
      update: async (input: { title?: string; metadata: Record<string, unknown> }) => {
        calls.push("update");
        if (input.title !== undefined) session.title = input.title;
        if (failure.update) throw new Error("Metadata write failed");
        session.metadata = input.metadata;
      },
      hook: async () => {},
    },
    tool: { transform: async () => {} },
    event: { async *subscribe() {} },
  };
  const close = await Effect.runPromise(Effect.promise(() => Promise.resolve(plugin.setup(ctx as never))));
  return {
    save,
    session,
    calls,
    failure,
    [Symbol.asyncDispose]: async () => {
      await close?.();
    },
  };
}

test("a closed root keeps its historical role icon without activating the mode", () => {
  const session = { id: sessionID, title, time: {}, metadata: { sessionRole: owner } };
  expect(active(session)).toEqual(owner);
  expect(icon(session)).toBe(roles.owner.icon);
  session.title = "[CLOSED] Old";
  expect(active(session)).toBeUndefined();
  expect(icon(session)).toBe(roles.owner.icon);
});

test("stale identity, title, role, closed and child sessions cannot save or enable", async () => {
  await using h = await harness();
  expect(await h.save({ ...change, sessionID: "ses_other" })).toBe("stale");
  expect(await h.save({ ...change, next: { ...owner, root: "ses_other" } })).toBe("stale");
  expect(await h.save({ ...change, next: propose(sessionID, "owner", "123") })).toBe("stale");
  expect(await h.save({ ...change, title: "Earlier" })).toBe("stale");
  expect(await h.save({ ...change, current: coordinator })).toBe("stale");
  h.session.parentID = "ses_parent";
  expect(await h.save(change)).toBe("stale");
  h.session.parentID = undefined;
  h.session.time.archived = 1;
  expect(await h.save(change)).toBe("stale");
  delete h.session.time.archived;
  h.session.metadata.closed = true;
  expect(await h.save(change)).toBe("stale");
  delete h.session.metadata.closed;
  h.session.title = "[CLOSED] Notes";
  expect(await h.save({ ...change, title: h.session.title })).toBe("stale");
  expect(h.calls).toEqual([]);
});

test("fork metadata cannot authorize a change on behalf of the original root", async () => {
  await using h = await harness();
  const inherited = { ...owner, root: "ses_original" };
  h.session.metadata.sessionRole = inherited;
  expect(recover(h.session)).toBeUndefined();
  expect(await h.save({ ...change, current: inherited })).toBe("stale");
  expect(await h.save(change)).toBe("enabled");
  expect(recover(h.session)).toEqual(owner);
  expect(h.calls).toEqual(["update", "drive"]);
});

test.each([
  null,
  propose(sessionID, "task", "New task"),
  propose(sessionID, "ongoing", "Desk"),
  propose(sessionID, "owner", "Other"),
])("only a new Owner or Coordinator can request Drive: %j", async (next) => {
  await using h = await harness();
  h.session.metadata.sessionRole = owner;
  const edit = { ...change, current: owner, next };
  expect(await h.save(edit)).toBe("stale");
  expect(h.calls).toEqual([]);
  expect(await h.save({ ...edit, enableDrive: false })).toBe("saved");
  expect(h.calls).toEqual(["update"]);
  expect(h.session.metadata).toEqual(next ? { other: true, sessionRole: next } : { other: true });
  if (!next) expect(h.session.title).toBe(title);
});

test("declining Drive leaves it alone and a different appointment can opt in", async () => {
  await using h = await harness();
  expect(await h.save({ ...change, enableDrive: false })).toBe("saved");
  expect(h.calls).toEqual(["update"]);
  const edit = { ...change, current: owner, next: coordinator, title: h.session.title };
  expect(await Promise.all([h.save(edit), h.save(edit)])).toEqual(["enabled", "stale"]);
  expect(h.calls).toEqual(["update", "update", "drive"]);
});

test("a partial title update stops before Drive, a lost Drive reply leaves the role saved", async () => {
  await using h = await harness();
  h.failure.update = true;
  expect(await h.save(change)).toBe("unconfirmed");
  expect(h.session.title).toBe("PLAINNOTES");
  expect(h.calls).toEqual(["update"]);
  h.failure.update = false;
  h.failure.drive = true;
  expect(await h.save({ ...change, title: h.session.title })).toBe("uncertain");
  expect(recover(h.session)).toEqual(owner);
  expect(h.calls).toEqual(["update", "update", "drive"]);
});
