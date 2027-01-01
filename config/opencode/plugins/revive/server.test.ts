import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import type { CredentialSwitched, SessionExecutionFailed, SessionStepEnded } from "@opencode/client/promise";
import type { Plugin } from "@opencode/plugin";
import { mkdirSync, mkdtempSync, rmdirSync, unlinkSync } from "node:fs";
import { ended } from "./jobs.ts";
import { attach } from "./server.ts";

const root = "ses_root";
const model = { providerID: "openai", id: "gpt-6.3-astra", variant: "xhigh" };
const auth = { type: "provider.auth", status: 401, message: "Unauthorized" };
const tool = { type: "tool", name: "shell", state: { status: "completed" } };
const base = Date.UTC(2026, 10, 1);
const durable = (aggregateID: string, seq: number) => ({ aggregateID, seq, version: 1 as const });
const scratch = "/tmp/opencode/revive";

function time(ms: number) {
  setSystemTime(new Date(base + ms));
  return Date.now();
}

function login(ms = 20, credentialID: string | null = "selected", integrationID = "openai"): CredentialSwitched {
  return {
    id: `evt_login${ms}`,
    created: time(ms),
    type: "credential.switched",
    data: { integrationID, credentialID },
  };
}

function simulation() {
  time(0);
  mkdirSync(scratch, { recursive: true });
  const dir = mkdtempSync(`${scratch}/offline-`);
  const file = `${dir}/fake.db`;
  const db = new Database(file);
  db.run(`
    CREATE TABLE session_v2(id TEXT PRIMARY KEY, parent_id, fork_session_id, title, directory, workspace_id,
      model, agent, metadata, time_archived, revert, idle_outcome, time_suspended, time_compacting, time_busy, time_idle, time_updated, doorbell DEFAULT 0);
    CREATE TABLE session_message(id TEXT PRIMARY KEY, session_id, seq, type, time_created, data, UNIQUE(session_id,seq));
    CREATE TABLE session_part(message_id, ordinal, data);
    CREATE TABLE session_inbox(session_id, id, type, payload, delivery, wake_on_restart, enqueued_seq, time_created);
    CREATE TABLE kv(key TEXT PRIMARY KEY, value);
  `);
  const messages = db.query("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?)");
  const add = (session: string, seq: number, type: string, data: unknown) =>
    messages.run(`msg_${session}_${seq}`, session, seq, type, Date.now(), JSON.stringify(data));
  const part = (seq: number, data: unknown) =>
    db.query("INSERT INTO session_part VALUES (?, 0, ?)").run(`msg_${root}_${seq}`, JSON.stringify(data));
  const fail = (
    sessionID = root,
    error: SessionExecutionFailed["data"]["error"] = auth,
    seq = 5,
  ): SessionExecutionFailed => {
    const at = time(seq + 5);
    db.query(`INSERT OR REPLACE INTO session_v2(id, title, directory, model, agent, idle_outcome, time_busy, time_idle, time_updated)
      VALUES (?, 'Example', '/repo', ?, 'collab', 'failed', ?, ?, ?)`).run(
      sessionID,
      JSON.stringify(model),
      at - 4,
      at,
      at - 1,
    );
    add(sessionID, seq - 3, "user", {});
    add(sessionID, seq - 2, "assistant", { agent: "collab", model, time: { completed: at - 2 }, content: [tool] });
    add(sessionID, seq - 1, "assistant", { agent: "collab", model, time: { completed: at - 1 }, error, content: [] });
    add(sessionID, seq, "idle", { outcome: "failed", error });
    return {
      id: `evt_${sessionID}_${seq}`,
      created: at,
      type: "session.execution.failed",
      durable: durable(sessionID, seq),
      data: { sessionID, error },
    };
  };
  const step = (
    start: number,
    end: number,
    providerID = "openai",
    finish: SessionStepEnded["data"]["finish"] = "stop",
  ): SessionStepEnded => {
    const sessionID = "ses_other";
    const created = time(end);
    messages.run(
      `msg_${sessionID}_${end}`,
      sessionID,
      end,
      "assistant",
      base + start,
      JSON.stringify({ model: { ...model, providerID }, time: { created: base + start, completed: created }, finish }),
    );
    return {
      id: `evt_step${end}`,
      type: "session.step.ended",
      created,
      durable: durable(sessionID, end),
      data: {
        sessionID,
        assistantMessageID: `msg_${sessionID}_${end}`,
        finish,
        cost: 0,
        tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
      },
    };
  };
  return { db, file, dir, add, part, fail, step };
}

function harness() {
  const sim = simulation();
  const kv = new Map<string, unknown>();
  const probes: unknown[] = [];
  const sent: Record<string, unknown>[] = [];
  const listeners: ReturnType<typeof attach>[] = [];
  const state = {
    errors: 0,
    form: false,
    permission: false,
    workflow: "",
    goal: false,
    crash: false,
    noClaim: false,
    warm: (_directory: string) => {},
    inspect: (_directory: string) => false,
    deliver: () => {},
    generate: async () => "OK",
    claim: () => {},
  };
  const flow = async () => {
    if (!state.workflow) return {};
    return { flow: { status: "active", source: state.workflow, marks: {} } };
  };
  const connect = (directory = "/repo") => {
    const ctx = {
      location: { directory },
      storage: {
        get: async (key: string) => structuredClone(kv.get(key)),
        set: async (key: string, value: unknown) => {
          if (JSON.stringify(value).includes('"claimed":true')) {
            if (state.noClaim) throw new Error("storage unavailable");
            state.claim();
          }
          kv.set(key, structuredClone(value));
        },
      },
      rpc: () => ({
        state: flow,
        get: async () => (state.goal ? { status: "paused" } : null),
        probe: async (input: unknown, { signal }: { signal: AbortSignal }) => {
          probes.push(input);
          const text = await state.generate();
          signal.throwIfAborted();
          return text;
        },
      }),
      permission: { list: async () => (state.permission || state.inspect(directory) ? [{}] : []) },
      session: {
        form: {
          list: async () => {
            state.warm(directory);
            return state.form ? [{}] : [];
          },
        },
        synthetic: async (input: Record<string, unknown>) => {
          sent.push(input);
          state.deliver();
          if (state.crash) throw new Error("unknown delivery");
        },
      },
    } as unknown as Plugin.Context;
    const listener = attach(ctx, sim.file, () => {
      state.errors++;
    });
    listeners.push(listener);
    return listener;
  };
  const initial = connect();
  const cleanup = async () => {
    await Promise.all(listeners.map((listener) => listener.close()));
    sim.db.close();
    unlinkSync(sim.file);
    rmdirSync(sim.dir);
    setSystemTime();
  };
  return { ...sim, ...initial, kv, sent, probes, connect, state, cleanup };
}

let h: ReturnType<typeof harness>;
beforeEach(() => {
  h = harness();
});
afterEach(async () => {
  await h.cleanup();
});

test("one guarded check, one continuation per failure across locations and duplicate events", async () => {
  h.state.workflow = "Build\n1 self: Fix: implement changes";
  const other = h.connect("/other");
  const duplicate = h.connect();
  const a = h.fail();
  await Promise.all([h.receive(a), duplicate.receive(a)]);
  const b = h.fail("ses_second");
  h.db.run("UPDATE session_v2 SET directory = '/other' WHERE id = 'ses_second'");
  await other.receive(b);
  const event = login();
  await Promise.all([h.receive(event), duplicate.receive(event), other.receive(event)]);
  await h.receive(a);
  await h.receive(login(22));
  expect(h.state.errors).toBe(0);
  expect(h.probes).toEqual([{ sessionID: root, modelID: model.id }]);
  expect(h.sent.map((item) => item.sessionID)).toEqual([root, "ses_second"]);
  expect(h.sent[0]).toMatchObject({
    id: "msg_revive_msg_ses_root_5",
    delivery: "queue",
    metadata: { source: "revive" },
  });
  expect(JSON.stringify([...h.kv.values()])).not.toMatch(/selected|Unauthorized/);
});

test("a ready user workflow step blocks automatic continuation", async () => {
  h.state.workflow = "Build\n1 you: Approve: review changes";
  await h.receive(h.fail());
  await h.receive(login());
  expect(h.probes).toHaveLength(0);
  expect(h.state.errors).toBe(0);
});

test("disposing the location during a probe never delivers through a reloaded listener", async () => {
  await h.receive(h.fail());
  const replacement = h.connect();
  h.state.generate = async () => {
    void replacement.close();
    return "OK";
  };
  const event = login();
  await h.receive(event);
  await h.receive(event);
  expect(h.sent).toHaveLength(0);
  expect(h.probes).toHaveLength(1);
  h.state.generate = async () => "OK";
  await h.receive(login(21));
  expect(h.sent).toHaveLength(1);
});

test("a later user request can arm a separate incident in the same session", async () => {
  await h.receive(h.fail());
  await h.receive(login());
  await h.receive(h.fail(root, auth, 26));
  await h.receive(login(34));
  expect(h.sent.map(({ id }) => id)).toEqual(["msg_revive_msg_ses_root_5", "msg_revive_msg_ses_root_26"]);
});

test("pre-stream failure requires an explicit OpenAI selection; completed tools stay intact", async () => {
  const event = h.fail(root, {
    type: "provider.auth",
    message: "Your access token has expired. Please sign in again.",
  });
  h.db.run("DELETE FROM session_message WHERE seq = 4");
  await h.receive(event);
  await h.receive(login());
  expect(h.sent).toHaveLength(1);
  expect(h.db.query("SELECT count(*) AS n FROM session_message").get()).toEqual({ n: 3 });
});

test("only a fresh independent OpenAI step can prompt a fallback probe after restart", async () => {
  await h.receive(h.fail());
  await h.close();
  const copy = h.connect();
  expect(h.sent).toHaveLength(0);
  await copy.receive(h.step(8, 21));
  await copy.receive(h.step(10, 22));
  await copy.receive(h.step(14, 23, "other"));
  await copy.receive(h.step(15, 24, "openai", "content-filter"));
  const missing = h.step(16, 25);
  h.db.run("DELETE FROM session_message WHERE seq = 25");
  await copy.receive(missing);
  expect(h.sent).toHaveLength(0);
  expect(h.probes).toHaveLength(0);
  await copy.receive(h.step(17, 26));
  expect(h.sent).toHaveLength(1);
  expect(h.probes).toHaveLength(1);
});

test("only a future observed failure arms a wake; no startup scan, expiry at 24h", async () => {
  const old = h.fail();
  await h.close();
  time(15);
  const copy = h.connect();
  await copy.receive(old);
  await copy.receive(login());
  await copy.receive(h.step(21, 25));
  expect(h.probes).toHaveLength(0);
  expect(h.sent).toHaveLength(0);
  await copy.receive(h.fail("ses_late", auth, 30));
  await copy.receive(login(86_400_035));
  expect(h.probes).toHaveLength(0);
});

test("failed, malformed, stale and unrelated proofs never wake; new selection may succeed", async () => {
  await h.receive(h.fail());
  await h.receive({ ...login(10), created: base + 9 });
  await h.receive(login(11, null));
  await h.receive(login(12, "selected", "other"));
  expect(h.probes).toHaveLength(0);
  h.state.generate = async () => {
    throw new Error("offline");
  };
  await h.receive(login(13));
  await h.receive(login(13));
  h.state.generate = async () => "refused";
  await h.receive(login(14));
  await h.receive(h.step(12, 16));
  expect(h.sent).toHaveLength(0);
  expect(h.probes).toHaveLength(4);
  h.state.generate = async () => "OK";
  await h.receive(login(19));
  expect(h.sent).toHaveLength(1);
});

test("failed login probes leave the first independent step free to trigger a fresh probe", async () => {
  await h.receive(h.fail());
  h.state.generate = async () => {
    throw new Error("still reloading");
  };
  await h.receive(login());
  expect(h.probes).toHaveLength(2);
  expect(h.sent).toHaveLength(0);
  h.state.generate = async () => "OK";
  await h.receive(h.step(5_000, 10_000));
  expect(h.probes).toHaveLength(3);
  expect(h.sent.map((item) => item.sessionID)).toEqual([root]);
});

test("a reused socket cannot prove access; throttle and cap fallback probes across restart", async () => {
  await h.receive(h.fail());
  h.state.generate = async () => {
    throw new Error("offline");
  };
  const hint = h.step(11, 12);
  await h.receive(hint);
  await h.receive(hint);
  await h.receive(h.step(13, 14));
  await h.close();
  const copy = h.connect();
  await copy.receive(h.step(15, 16));
  expect(h.probes).toHaveLength(1);
  await copy.receive(h.step(700_000, 700_001));
  await copy.receive(h.step(1_400_000, 1_400_001));
  await copy.receive(h.step(2_100_000, 2_100_001));
  expect(h.probes).toHaveLength(3);
  expect(h.sent).toHaveLength(0);
  h.state.generate = async () => "OK";
  await copy.receive(login(2_100_010));
  expect(h.sent).toHaveLength(1);
});

test("one delayed recheck tolerates provider reload, not an endless retry", async () => {
  await h.receive(h.fail());
  h.state.generate = async () => {
    if (h.probes.length === 1) throw new Error("loading");
    return " ok. ";
  };
  await h.receive(login());
  expect(h.probes).toHaveLength(2);
  expect(h.sent).toHaveLength(1);
});

test("probe the incident model, once per model, without variant", async () => {
  const first = h.fail();
  h.db.run(`UPDATE session_v2 SET model=json_set(model,'$.id','another');
    UPDATE session_message SET data=json_set(data,'$.model.id','another') WHERE type='assistant'`);
  await h.receive(first);
  await h.receive(h.fail("ses_second"));
  h.state.generate = async () => "Ok!";
  await h.receive(login());
  expect(h.probes).toEqual([
    { sessionID: root, modelID: "another" },
    { sessionID: "ses_second", modelID: model.id },
  ]);
  expect(h.sent).toHaveLength(2);
});

for (const hold of [true, false])
  test(`warm a missing location and check its permissions, held = ${hold}`, async () => {
    await h.receive(h.fail());
    await h.close();
    const other = h.connect("/other");
    h.state.warm = (directory) => {
      if (directory === "/other") setTimeout(() => h.connect("/repo"), 1);
    };
    h.state.inspect = (directory) => directory === "/repo" && hold;
    await other.receive(login());
    expect(h.state.errors).toBe(0);
    expect(h.sent).toHaveLength(hold ? 0 : 1);
    expect(h.probes).toHaveLength(hold ? 0 : 1);
  });

test("a probe owner closing leaves its session pending but another location can verify", async () => {
  const other = h.connect("/other");
  await h.receive(h.fail());
  const second = h.fail("ses_other");
  h.db.run("UPDATE session_v2 SET directory='/other' WHERE id='ses_other'");
  await other.receive(second);
  h.state.generate = async () => {
    if (h.probes.length === 1) void h.close();
    return "OK";
  };
  const event = login();
  await Promise.all([h.receive(event), other.receive(event)]);
  expect(h.sent.map((item) => item.sessionID)).toEqual(["ses_other"]);
  const replacement = h.connect();
  await replacement.receive(login(21));
  expect(h.sent.map((item) => item.sessionID)).toEqual(["ses_other", root]);
});

test("a switch between deliveries does not claim the unsent session", async () => {
  await h.receive(h.fail());
  await h.receive(h.fail("ses_second"));
  h.state.deliver = () => {
    void h.receive(login(21, null));
  };
  await h.receive(login());
  expect(h.sent).toHaveLength(1);
  await h.receive(login(22));
  expect(h.sent.map((item) => item.sessionID)).toEqual([root, "ses_second"]);
});

test("transient inspection failures preserve pending incidents", async () => {
  await h.receive(h.fail());
  h.state.inspect = () => {
    throw new Error("temporarily unavailable");
  };
  await h.receive(login());
  expect(h.probes).toHaveLength(0);
  h.state.inspect = () => false;
  await h.receive(login(22));
  expect(h.sent).toHaveLength(1);
  expect(h.state.errors).toBe(1);
});

test("transient failure after a claim releases it only before delivery", async () => {
  await h.receive(h.fail());
  h.state.claim = () => {
    h.state.inspect = () => {
      throw new Error("RPC unavailable");
    };
  };
  await h.receive(login());
  expect(h.sent).toHaveLength(0);
  h.state.claim = () => {};
  h.state.inspect = () => false;
  await h.receive(login(22));
  expect(h.sent).toHaveLength(1);
});

test("a failed location warm never falls back to the wrong permission list", async () => {
  await h.receive(h.fail());
  await h.close();
  const other = h.connect("/other");
  h.state.warm = () => {
    throw new Error("unavailable");
  };
  await other.receive(login());
  expect(h.probes).toHaveLength(0);
  expect(h.sent).toHaveLength(0);
  h.state.warm = () => {};
  const restored = h.connect();
  await restored.receive(login(22));
  expect(h.sent).toHaveLength(1);
});

test("an intervening disconnect invalidates even a successful in-flight probe", async () => {
  await h.receive(h.fail());
  h.state.generate = async () => {
    void h.receive(login(21, null));
    return "OK";
  };
  await h.receive(login());
  expect(h.probes).toHaveLength(1);
  expect(h.sent).toHaveLength(0);
});

test("failed delivery stays claimed across restart, without relying on message reconciliation", async () => {
  h.state.crash = true;
  await h.receive(h.fail());
  await h.receive(login());
  await h.close();
  const copy = h.connect();
  await copy.receive(login(22));
  await copy.receive(h.step(25, 26));
  expect(h.state.errors).toBe(1);
  expect(h.sent).toHaveLength(1);
  expect(h.probes).toHaveLength(1);
});

test("no delivery if the durable claim fails", async () => {
  await h.receive(h.fail());
  h.state.noClaim = true;
  await h.receive(login());
  expect(h.state.errors).toBe(1);
  expect(h.sent).toHaveLength(0);
});

test("a failed recovery cannot arm another recovery, even with a later child report in its turn", async () => {
  await h.receive(h.fail());
  await h.receive(login());
  const again = h.fail(root, auth, 25);
  h.db.run(
    `UPDATE session_message SET type='synthetic', data='{"metadata":{"source":"subagent","state":"error"}}' WHERE seq=22`,
  );
  h.add(root, 21, "synthetic", { metadata: { source: "revive" } });
  await h.receive(again);
  await h.receive(login(32));
  expect(h.sent).toHaveLength(1);
  expect(h.probes).toHaveLength(1);
});

for (const error of [
  { ...auth, status: 403, message: "token has expired" },
  { ...auth, message: "Usage limit" },
  { ...auth, type: "provider.quota", status: 429 },
  { type: "provider.auth", message: "unknown" },
  { type: "provider.auth", message: "Some other token has expired" },
  { type: "provider.unknown", message: "expired token" },
  { type: "provider.content-filter", message: "Your authentication token has expired. Please try refreshing it." },
])
  test(`ignore ${JSON.stringify(error)}`, async () => {
    await h.receive(h.fail(root, error));
    await h.receive(login());
    expect(h.probes).toHaveLength(0);
  });

test("explicit pre-stream refresh ignores background title update", async () => {
  const event = h.fail(root, { type: "provider.auth", message: "Request failed: 401" });
  h.db.run("DELETE FROM session_message WHERE type='assistant'");
  await h.receive(event);
  h.db.run("UPDATE session_v2 SET title='Background title', time_updated=time_idle+500");
  await h.receive(login(600));
  expect(h.sent).toHaveLength(1);
});

test("implicit Collab with attested OpenAI step revives", async () => {
  const event = h.fail(root, {
    type: "provider.unknown",
    message: "Your authentication token has expired. Please try refreshing it.",
  });
  h.db.run("UPDATE session_v2 SET agent=NULL");
  await h.receive(event);
  await h.receive(login());
  expect(h.sent).toHaveLength(1);
});

test("no implicit Collab without a matching failed step", async () => {
  const event = h.fail();
  h.db.run("UPDATE session_v2 SET agent=NULL; DELETE FROM session_message WHERE seq=4");
  await h.receive(event);
  await h.receive(login());
  expect(h.probes).toHaveLength(0);
});

test("a settled read failure and a finished approval do not block continuation", async () => {
  const event = h.fail();
  h.db.run(`UPDATE session_message SET data=json_set(data,'$.content[0].name','read',
    '$.content[0].state.status','error','$.content[0].state.error.type','tool.execution') WHERE seq=3`);
  h.part(3, { type: "tool", name: "approve", state: { status: "completed", metadata: { outcome: "done" } } });
  await h.receive(event);
  await h.receive(login());
  expect(h.sent).toHaveLength(1);
});

for (const outcome of ["denied", undefined])
  test(`hold approval outcome ${outcome}`, async () => {
    const event = h.fail();
    h.part(3, { type: "tool", name: "approve", state: { status: "completed", metadata: { outcome } } });
    await h.receive(event);
    await h.receive(login());
    expect(h.probes).toHaveLength(0);
  });

for (const condition of [
  "parent_id='ses_parent'",
  "agent='worker'",
  `model='{"providerID":"other","id":"gpt-6.3-astra"}'`,
  "time_archived=2",
  "time_suspended=2",
  "time_compacting=2",
  "time_busy=time_idle+1",
  "revert='{}'",
  "title='[CLOSED] Done'",
  "title='[REFUSALS] Hidden'",
  `metadata='{"closed":true}'`,
  `metadata='{"park":{}}'`,
])
  test(`not eligible: ${condition}`, async () => {
    const event = h.fail();
    h.db.run(`UPDATE session_v2 SET ${condition}`);
    await h.receive(event);
    await h.receive(login());
    expect(h.probes).toHaveLength(0);
    expect(h.state.errors).toBe(0);
  });

for (const statement of [
  "INSERT INTO session_inbox(session_id) VALUES ('ses_root')",
  "INSERT INTO session_v2(id,parent_id,time_suspended) VALUES ('child','ses_root',1)",
  "INSERT INTO session_v2(id,title) VALUES ('fork','[REFUSALS] ancestor'); UPDATE session_v2 SET fork_session_id='fork' WHERE id='ses_root'",
  `UPDATE session_message SET data='{"metadata":{"automation":{}}}' WHERE type='user'`,
  `UPDATE session_message SET type='synthetic', data='{"metadata":{"source":"question","state":"dismissed"}}' WHERE type='user'`,
  `UPDATE session_message SET data=json_set(data,'$.model.providerID','other') WHERE seq=4`,
  `UPDATE session_message SET data=json_set(data,'$.content[0].name','question') WHERE seq=3`,
  `UPDATE session_message SET data=json_set(data,'$.content[0].state.status','error') WHERE seq=3`,
  `UPDATE session_message SET data=json_set(data,'$.content[0].state.metadata.choice','manual') WHERE seq=3`,
  `UPDATE session_message SET data=json_set(data,'$.content[0].name','mcp_opencode_approve','$.content[0].native.metadata.outcome','expired') WHERE seq=3`,
  `UPDATE session_message SET data=json_set(data,'$.content[0].name','read','$.content[0].state.status','error','$.content[0].state.error.type','permission.rejected') WHERE seq=3`,
])
  test(`hold before reconnect: ${statement}`, async () => {
    await h.receive(h.fail());
    h.db.run(statement);
    await h.receive(login());
    expect(h.probes).toHaveLength(0);
    expect(h.state.errors).toBe(0);
  });

for (const held of ["form", "permission", "goal"] as const)
  test(`skip ${held}`, async () => {
    await h.receive(h.fail());
    h.state[held] = true;
    await h.receive(login());
    expect(h.probes).toHaveLength(0);
  });

for (const part of [tool, { type: "text", text: "partial" }])
  test(`reject split part in failed step: ${JSON.stringify(part)}`, async () => {
    const event = h.fail();
    h.part(4, part);
    await h.receive(event);
    await h.receive(login());
    expect(h.probes).toHaveLength(0);
  });

for (const change of [
  () => {
    h.add(root, 6, "user", {});
  },
  () => {
    h.db.run("INSERT INTO session_inbox(session_id) VALUES ('ses_root')");
  },
  () => {
    h.db.run("UPDATE session_v2 SET model=json_set(model, '$.variant', 'low')");
  },
  () => {
    h.db.run("UPDATE session_v2 SET idle_outcome='interrupted'");
  },
  () => {
    h.state.permission = true;
  },
])
  test(`check again after claim: ${change.toString()}`, async () => {
    await h.receive(h.fail());
    h.state.claim = change;
    await h.receive(login());
    expect(h.probes).toHaveLength(1);
    expect(h.sent).toHaveLength(0);
  });

const idle = (id: string, parent: string | null, title: string, metadata?: unknown) =>
  h.db.run(
    `INSERT INTO session_v2(id, parent_id, title, directory, metadata, idle_outcome, time_busy, time_idle)
     VALUES (?, ?, ?, ?, ?, 'succeeded', 1, 2)`,
    [id, parent, title, parent ? "/helper" : "/repo", metadata === undefined ? null : JSON.stringify(metadata)],
  );

const notice = (session: string, at: number) =>
  h.db.run("INSERT INTO session_inbox VALUES (?, ?, 'synthetic', ?, 'steer', 0, ?, ?)", [
    session,
    `msg_${session}_${at}`,
    JSON.stringify({ text: "Cancelled: make deploy", metadata: { source: "shell", jobID: `sh_${at}` } }),
    at,
    Math.ceil(performance.timeOrigin) + at,
  ]);

const turn = async (sessionID: string) => {
  h.db.run("DELETE FROM session_inbox WHERE session_id = ?", [sessionID]);
  await h.look(sessionID);
};

describe("job notices left in an idle helper", () => {
  beforeEach(() => {
    globalThis.reviveTold?.clear();
    idle(root, null, "Lead");
  });

  test("give its idle root one turn that names every affected helper and quotes no job", async () => {
    idle("ses_a", root, "Build the parser");
    idle("ses_b", root, "Check the docs");
    notice("ses_a", 1);
    notice("ses_b", 2);
    notice(root, 3);
    await h.start();
    expect(h.state.errors).toBe(0);
    expect(h.sent.map(({ sessionID }) => sessionID)).toEqual([root]);
    expect(h.sent[0].text).toContain('"Build the parser" (ses_a)');
    expect(h.sent[0].text).toContain('"Check the docs" (ses_b)');
    expect(JSON.stringify(h.sent)).not.toContain("make deploy");
  });

  test("wait while the root is held, then reach it when its next turn ends", async () => {
    await h.start();
    idle("ses_a", root, "Build the parser");
    notice("ses_a", 1);
    h.state.permission = true;
    await h.look("ses_a", ended);
    await turn(root);
    expect(h.sent).toHaveLength(0);
    h.state.permission = false;
    await h.look("ses_a");
    expect(h.sent).toHaveLength(0);
    await turn(root);
    expect(h.sent.map(({ sessionID }) => sessionID)).toEqual([root]);
  });

  test("never repeat after later turns or a reload, while a late one still gets through", async () => {
    idle("ses_a", root, "Build the parser");
    idle("ses_b", root, "Check the docs");
    notice("ses_a", 1);
    notice("ses_a", 2);
    await h.start();
    await turn(root);
    h.db.run("DELETE FROM session_inbox WHERE id = 'msg_ses_a_2'");
    await turn(root);
    await h.close();
    const reloaded = h.connect();
    await reloaded.start();
    expect(h.sent).toHaveLength(1);
    notice("ses_b", 3);
    await reloaded.look("ses_b", ended);
    expect(h.sent).toHaveLength(2);
    expect(h.sent[1].text).toContain("ses_b");
    expect(h.sent[1].text).not.toContain("ses_a");
  });

  for (const [reason, change] of [
    ["Code Mode", `metadata='{"codemodeAgent":{"childID":"ses_a","structured":false}}'`],
    ["closed", `metadata='{"closed":true}'`],
    ["interrupted", "idle_outcome='interrupted'"],
    ["about to run", "doorbell=1"],
    ["nested", "parent_id='ses_b'"],
  ])
    test(`stay quiet for a helper that is ${reason}`, async () => {
      idle("ses_a", root, "Build the parser");
      idle("ses_b", root, "Check the docs");
      notice("ses_a", 1);
      h.db.run(`UPDATE session_v2 SET ${change} WHERE id='ses_a'`);
      await h.start();
      await h.look("ses_a", ended);
      await turn(root);
      expect(h.sent).toHaveLength(0);
      expect(h.state.errors).toBe(0);
    });

  test("stay quiet for an automation run, which reports to no one", async () => {
    idle("ses_aut_1", root, "Nightly check");
    notice("ses_aut_1", 1);
    await h.start();
    await h.look("ses_aut_1", ended);
    expect(h.sent).toHaveLength(0);
    expect(h.state.errors).toBe(0);
  });

  test("count a helper whose Code Mode marker was inherited from its parent", async () => {
    idle("ses_a", root, "Build the parser", { codemodeAgent: { childID: "ses_other", structured: false } });
    notice("ses_a", 1);
    await h.start();
    expect(h.sent).toHaveLength(1);
  });
});
