import { expect, onTestFinished, setSystemTime, test } from "bun:test";
import type { SessionPrompt } from "@opencode/plugin/effect/session";
import { SessionMessage } from "@opencode/schema/session-message";
import { Effect, Exit, Schema } from "effect";
import { rejects } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { env } from "../guard/release.ts";
import { check } from "./check.ts";
import { awaiting, dropped, lasting, registration, standing, strayed, valid } from "./history.ts";
import { invalidate, offers, registerOffer, reply, unanswered } from "./pending.ts";
import { Call, destination, form, ordinary } from "./offer.ts";
import { fixture, host, open, snooze, words } from "./testdata/session.ts";
import { prompt, yes } from "./yes.ts";
import { submit, withdraw } from "./restore.ts";
import { finish } from "./review.ts";
import { namespace } from "../sessions/snooze/key.ts";
import { status } from "../sessions/snooze/ledger.ts";
import { reviewKey, reviewing } from "../workflow/review.ts";

test("a queued Publish survives a notice, a reload and later background work on the same open card", () => {
  const { db, sessionID, entry, call, append, idle, enqueue } = fixture();
  const notice = { metadata: { source: "subagent" } };
  enqueue("synthetic", notice);
  expect(registration(entry)).toBe("busy");
  expect(valid(entry)).toBeFalse();
  db.run("DELETE FROM session_inbox");
  append("synthetic", notice);
  append("assistant", { content: [{ type: "tool", name: "read" }] });
  idle();
  expect(registration(entry)).toBe("idle");
  expect(valid(entry)).toBeTrue();
  entry.form = form(
    entry.context,
    entry.rows.map(({ item }) => item),
  );
  entry.confirmed = true;
  db.run("UPDATE session_v2 SET time_busy=time_idle+1");
  append("synthetic", { metadata: { source: "mail" } });
  expect(registration(entry)).toBe("busy");
  expect(awaiting(sessionID, 6, entry.context.messageID, call)).toBeTrue();
  expect(standing(entry)).toBeTrue();
  expect(registerOffer({ ...entry })).toBeFalse();
  expect(offers.get(sessionID)).toBe(entry);
  idle("failed");
  expect(standing(entry)).toBeTrue();
  expect(unanswered(entry)).toBeTrue();
  reply(entry, entry.form.id, 10);
  expect(unanswered(entry)).toBeFalse();
});

test.each(["failed", "interrupted"])("the offering execution was %s even if a later one succeeded", (outcome) => {
  const { entry, idle, append } = fixture();
  idle(outcome);
  append("synthetic", { metadata: { source: "mail" } });
  idle();
  expect(dropped(entry)).toBeTrue();
  expect(valid(entry)).toBeFalse();
  expect(lasting(entry)).toBe(outcome === "failed");
});

test.each(["before idle", "after failure"])("just send it still approves a queued set %s", async (when) => {
  const { entry, sessionID, append, idle } = fixture();
  const { run, saved, emit, notices } = host(entry);
  if (when === "after failure") {
    idle("failed");
    await emit("session.execution.failed", {});
    expect(offers.has(sessionID)).toBeFalse();
    expect(notices[0]).toContain("the turn that offered it failed");
  }
  const messageID = SessionMessage.ID.create();
  const body = { text: "just send it" };
  await Effect.runPromise(prompt(run, { sessionID, messageID, delivery: "steer", prompt: body }));
  expect(run.proofs.has(sessionID)).toBeFalse();
  const typed = run.typed.get(messageID);
  expect(typed).toEqual({ sessionID, callID: entry.context.id });
  append("user", body, messageID);
  if (when === "before idle") {
    invalidate(entry, "session");
    await Effect.runPromise(finish(run, entry));
  }
  expect(await Effect.runPromise(submit(run, { ...typed!, messageID, at: Date.now() }))).toBeUndefined();
  expect(saved).toMatchObject([{ said: messageID, callID: entry.context.id }]);
});

test.each(["enqueue", "append"] as const)(
  "guest input at %s invalidates open and queued offers, including the shortcut",
  (write) => {
    for (const metadata of [
      { origin: "lab-guest" },
      { sender: { kind: "guest", device: "phone" } },
      { sender: { kind: "owner", device: "shared", grant: "guest" } },
      { sender: { kind: "owner", device: "unknown" } },
      { sender: null },
    ]) {
      const queued = fixture();
      queued[write]("user", { metadata, text: "wait" });
      expect(dropped(queued.entry)).toBeTrue();
      expect(lasting(queued.entry)).toBeFalse();
      const card = open();
      card[write]("user", { metadata, text: "wait" });
      expect(strayed(card.entry)).toBe("a guest message reached this session");
      expect(dropped(card.entry)).toBeTrue();
      expect(valid(card.entry)).toBeFalse();
      expect(standing(card.entry)).toBeFalse();
      expect(lasting(card.entry)).toBeFalse();
    }
  },
);

test("only automatic input can cross a Publish review", () => {
  const { db, entry, enqueue, idle, append } = fixture();
  idle();
  for (const [type, data] of [
    ["user", { text: "wait" }],
    ["move", {}],
  ] as const) {
    enqueue(type, data);
    expect(dropped(entry)).toBeTrue();
    expect(valid(entry)).toBeFalse();
    db.run("DELETE FROM session_inbox");
  }
  append("user", { metadata: { origin: "lab" }, text: "wait" });
  expect(valid(entry)).toBeFalse();
  append("location-switched", {});
  expect(lasting(entry)).toBeFalse();
});

test("background work cannot hide a later tool in the offering response or a changed stored call", () => {
  const { db, entry, append, idle, call } = fixture();
  append("assistant", { content: [{ type: "tool", name: "read" }] });
  append("synthetic", { metadata: { source: "mail" } });
  idle();
  expect(valid(entry)).toBeFalse();
  db.run("DELETE FROM session_message WHERE seq=3");
  expect(valid(entry)).toBeTrue();
  db.run("UPDATE session_part SET data=?", [
    JSON.stringify({ ...call, state: { ...call.state, input: { withdraw: true } } }),
  ]);
  expect(valid(entry)).toBeFalse();
});

test("fresh cards ignore automatic enqueues and later failed executions until withdrawn", async () => {
  const { sessionID, entry, run, emit, enqueue, db, idle, context } = open();
  const message = { metadata: { source: "mail" } };
  enqueue("synthetic", message);
  await emit("session.inbox.enqueued", { inboxID: "msg_next", item: { type: "synthetic", payload: message } });
  expect(offers.get(sessionID)).toBe(entry);
  db.run("DELETE FROM session_inbox");
  idle("failed");
  entry.worker = true;
  await emit("session.execution.failed", {});
  expect(unanswered(entry)).toBeTrue();
  entry.worker = false;
  await Effect.runPromise(withdraw(run, context));
  expect(offers.has(sessionID)).toBeFalse();
  expect(await Effect.runPromise(run.saves.lost(sessionID))).toBeUndefined();
});

test.each(["desk", "lab"])(
  "%s: a whole owner steer approves the bound set once, not automatically or by excerpt",
  async (client) => {
    const { sessionID, run, context, event, saved, admit } = open();
    if (client === "lab") event.metadata = { ...event.metadata, origin: "lab", seen_at: Date.now() - 1_800_000 };
    expect(Schema.is(Call)({ yes: words })).toBeTrue();
    expect(Schema.is(Call)({ yes: words, withdraw: true })).toBeFalse();
    await admit();
    expect(offers.has(sessionID)).toBeFalse();
    expect(saved).toHaveLength(0);
    expect(Exit.isFailure(await Effect.runPromiseExit(yes(run, context, "ship it, yes.")))).toBeTrue();
    expect(saved).toHaveLength(0);
    await Effect.runPromise(yes(run, context, words));
    expect(saved).toMatchObject([
      { said: event.messageID, callID: "call_offer", rows: [{ state: "waiting" }, { state: "waiting" }] },
    ]);
    expect(Exit.isFailure(await Effect.runPromiseExit(yes(run, context, words)))).toBeTrue();
    expect(saved).toHaveLength(1);
  },
);

test("the bare shortcut still uses its own admission path", async () => {
  const { run, event, sessionID } = open();
  await Effect.runPromise(prompt(run, { ...event, metadata: undefined, prompt: { text: "Just send it!" } }));
  expect(run.typed.get(event.messageID)).toEqual({ sessionID, callID: "call_offer" });
  expect(run.proofs.has(sessionID)).toBeFalse();
});

test.each(["phone", "desktop", "shared"])("owner sender on %s can confirm the open set", async (device) => {
  const { run, context, event, saved, admit } = open();
  event.metadata = { ...event.metadata, origin: "lab", seen_at: Date.now() - 50, sender: { kind: "owner", device } };
  await admit();
  await Effect.runPromise(yes(run, context, words));
  expect(saved).toHaveLength(1);
});

test.each(["mail", "subagent"])("%s in the inbox or the current response does not eclipse approval", async (source) => {
  const { run, context, admit, enqueue, append, saved } = open();
  const notice = { metadata: { source } };
  enqueue("synthetic", notice);
  await admit();
  append("synthetic", notice);
  await Effect.runPromise(yes(run, context, words));
  expect(saved).toHaveLength(1);
});

test.each(["open", "settling", "settled"])("%s workflow review and Publish approval", async (state) => {
  const { run, context, db, event, sessionID, entry, saved, admit } = open();
  const identity = {
    sessionID,
    messageID: event.messageID,
    fenceID: event.messageID,
    sequence: 1,
    callID: "call_plan",
    formID: entry.form!.id,
    notice: SessionMessage.ID.create(),
    directory: entry.directory,
  };
  const review =
    state === "settled"
      ? { ...identity, state: "approved", delivery: "admitted" }
      : {
          ...identity,
          state: state === "open" ? "pending" : "starting",
          source: "release",
          busy: 1,
          input: { propose: "release" },
        };
  db.run("INSERT INTO kv VALUES(?,?)", [namespace("workflow") + reviewKey(sessionID), JSON.stringify(review)]);
  expect(reviewing(run.file, sessionID)).toBe(state === "settled" ? undefined : state);
  await admit();
  const result = await Effect.runPromiseExit(yes(run, context, words));
  expect(Exit.isSuccess(result)).toBe(state === "settled");
  expect(saved).toHaveLength(state === "settled" ? 1 : 0);
});

test.each(["old Lab", "restored card"])("%s: unbound ordinary chat stays chat", async (client) => {
  const { event, entry, sessionID, run, saved, admit, context } = open();
  event.metadata = { origin: "lab", seen_at: Date.now() - 10, ...(client === "restored card" && event.metadata) };
  if (client === "restored card")
    entry.form = form(
      entry.context,
      entry.rows.map(({ item }) => item),
    );
  await admit();
  expect(run.proofs.has(sessionID)).toBeFalse();
  expect(Exit.isFailure(await Effect.runPromiseExit(yes(run, context, words)))).toBeTrue();
  expect(saved).toHaveLength(0);
});

test("a marker alone, queued text, guests and an ineligible view never establish chat authority", async () => {
  const { run, event, post, entry, sessionID, db } = open();
  for (const overrides of [
    { metadata: undefined },
    { metadata: { origin: "lab", post } },
    { metadata: { post, seen_at: entry.openedAt } },
    { metadata: { post: { ...post, form: "frm_other" } } },
    { metadata: { post: { ...post, digest: "other" } } },
    { metadata: { post, plan: "frm_plan" } },
    { metadata: { post, origin: "lab-guest" } },
    { metadata: { post, sender: { kind: "guest" } } },
    { metadata: { post, sender: { kind: "guest", device: "phone" } } },
    { metadata: { post, sender: { kind: "owner", device: "phone", grant: "guest" } } },
    { metadata: { post, sender: { kind: "owner", device: "unknown" } } },
    { metadata: { post, sender: { kind: "owner" } } },
    { metadata: { post, sender: null } },
    { metadata: { post, source: "mail" } },
    { delivery: "queue" },
    { prompt: { text: words, files: [{ uri: "file:///file" }] } },
  ] satisfies Partial<SessionPrompt>[]) {
    Effect.runSync(prompt(run, { ...event, ...overrides }));
    expect(run.proofs.has(sessionID)).toBeFalse();
  }
  db.run("INSERT INTO kv VALUES(?,?)", [
    namespace("guests") + "limited/" + sessionID,
    JSON.stringify({ project: "proj", roots: ["/tmp"], writers: ["grant_ana"] }),
  ]);
  await Effect.runPromise(prompt(run, event));
  expect(run.proofs.has(sessionID)).toBeFalse();
  db.run("DELETE FROM kv");
  entry.confirmed = false;
  await Effect.runPromise(prompt(run, event));
  expect(run.proofs.has(sessionID)).toBeFalse();
});

test.each([
  ["new input", "append", "user", { text: "hold" }],
  ["queued user", "enqueue", "user", { text: "hold" }],
  ["publish notice", "append", "synthetic", { metadata: { source: "publish", state: "withdrawn" } }],
  ["queued move", "enqueue", "move", {}],
  ["queued answer", "enqueue", "synthetic", { metadata: { source: "question", state: "answered", by: "user" } }],
  ["queued Publish answer", "enqueue", "synthetic", { metadata: { source: "publish", state: "answered" } }],
  ["card answer", "append", "synthetic", { metadata: { source: "question", state: "answered" } }],
  ["idle", "append", "idle", { outcome: "succeeded" }],
  ["compaction", "append", "compaction", {}],
  ["agent switch", "append", "agent-switched", {}],
  ["another assistant", "append", "assistant", { agent: "collab" }],
] as const)("the current chat approval ends at %s", async (_, write, type, data) => {
  const session = open();
  const { run, context, sessionID, admit, saved } = session;
  await admit();
  expect(run.proofs.get(sessionID)?.admitted).toBeTrue();
  session[write](type, data);
  expect(Exit.isFailure(await Effect.runPromiseExit(yes(run, context, words)))).toBeTrue();
  expect(saved).toHaveLength(0);
});

test.each([
  "Stop",
  "snooze",
  "hold",
  "requeued",
  "different caller",
  "moved",
  "replacement",
  "expired",
  "withdrawn",
  "changed text",
  "no admission",
])("a bound steer cannot authorize the set after %s", async (change) => {
  const { run, event, context, sessionID, admit, db, saved, emit } = open();
  await admit();
  expect(run.proofs.get(sessionID)?.admitted).toBeTrue();
  switch (change) {
    case "Stop":
      db.run("UPDATE session_v2 SET metadata=?", [
        JSON.stringify({ workflowStop: { by: sessionID, at: Date.now(), queued: [], seq: 15, form: "frm_stop" } }),
      ]);
      break;
    case "snooze":
      snooze(db, sessionID);
      expect(status(run.file, sessionID).held).toBeTrue();
      break;
    case "hold":
      db.run("UPDATE session_v2 SET metadata=?", [JSON.stringify({ parkHold: { by: sessionID, seq: 5 } })]);
      break;
    case "requeued":
      await emit("session.inbox.delivery.changed", { inboxID: event.messageID, delivery: "queue" });
      break;
    case "different caller":
      Object.assign(run.ctx, { location: { directory: "/elsewhere" } });
      break;
    case "moved":
      db.run("UPDATE session_v2 SET directory='/elsewhere'");
      break;
    case "replacement":
      await Effect.runPromise(
        run.ctx.storage.set(`card/${sessionID}`, { messageID: "msg_offer", callID: "call_offer", formID: "frm_new" }),
      );
      break;
    case "expired":
      setSystemTime(Date.now() + 601_000);
      onTestFinished(() => setSystemTime());
      break;
    case "withdrawn":
      await Effect.runPromise(withdraw(run, context));
      break;
    case "changed text":
      db.run("UPDATE session_message SET data=json_set(data,'$.text','wait') WHERE id=?", [event.messageID]);
      break;
    case "no admission":
      run.proofs.clear();
      break;
  }
  expect(Exit.isFailure(await Effect.runPromiseExit(yes(run, context, words)))).toBeTrue();
  expect(saved).toHaveLength(0);
});

test("a landing and push qualify together, but any card-only or sensitive item blocks the entire set", () => {
  const deploy = {
    id: "i1",
    kind: "deploy",
    target: destination,
    body: `master ${"b".repeat(40)}\ntopic ${"a".repeat(40)}\nPackage: Branch\nLand this\n\nSteps:\n- Land\n\nRisks: none known\n\nDetails:\ntopic`,
    ask: false,
  } as const;
  const push = {
    id: "i2",
    kind: "push",
    target: "main",
    ask: false,
    body: `Ship: Push\nUpdate main\n\nSteps:\n- Push\n\nRisks: none known\n\nDetails:\n/repo origin main ${"a".repeat(40)}`,
  } as const;
  expect(ordinary([deploy, push])).toBeTrue();
  for (const item of [
    { ...push, ask: true },
    { ...push, body: push.body + " force" },
    { ...deploy, kind: "buy" },
    { ...deploy, kind: "post" },
  ] as const)
    expect(ordinary([deploy, item])).toBeFalse();
});

test.each(["unchanged", "changed"])("chat approval for an open card with a %s Git push URL", async (target) => {
  const h = fixture();
  const { directory } = h.entry;
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", directory, "-c", "core.hooksPath=/dev/null", ...args], {
      encoding: "utf8",
      env: { ...env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
    }).trim();
  git("init", "-q", "--template=", "--initial-branch=main", "--object-format=sha1");
  git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "fixture", "--allow-empty");
  git("remote", "add", "origin", "https://github.com/cogikyo/publish-fixture.git");
  const body = `Ship: Push\nUpdate main\n\nSteps:\n- Push\n\nRisks: none known\n\nDetails:\n${directory} origin main ${git("rev-parse", "HEAD")}`;
  h.entry.input = { effects: [{ type: "push", target: "main", body }] };
  h.entry.rows = (await Effect.runPromise(check(h.entry.input))).rows;
  h.db.run("UPDATE session_part SET data=json_set(data,'$.state.input',json(?))", [JSON.stringify(h.entry.input)]);
  const { run, context, saved, admit, sessionID } = open(h);
  await admit();
  expect(run.proofs.get(sessionID)?.admitted).toBeTrue();
  if (target === "changed") {
    git("remote", "set-url", "origin", "https://github.com/cogikyo/other-fixture.git");
    await rejects(Effect.runPromise(yes(run, context, words)), /commits or destinations changed/u);
    expect(saved).toHaveLength(0);
  } else {
    await Effect.runPromise(yes(run, context, words));
    expect(saved).toHaveLength(1);
  }
});
