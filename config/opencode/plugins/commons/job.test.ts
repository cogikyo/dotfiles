import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { Receipts } from "../mail/receipts.ts";
import { head, scan } from "./activity.ts";
import { append, path, pulse, store } from "./events.ts";
import { rebuild } from "./snapshot.ts";

const sender = "ses_sender";
const peer = "ses_peer";
const name = "release";
const space = "personal";

async function fixture() {
  const root = mkdtempSync(`${tmpdir()}/commons-job-`);
  const file = `${root}/host.db`;
  execFileSync("git", ["init", "--quiet", root]);
  const host = new Database(file);
  host.exec(`CREATE TABLE session_v2(id TEXT PRIMARY KEY,title,directory,parent_id,fork_session_id,time_archived,metadata,time_updated);
    CREATE TABLE session_message(id,session_id,type,seq,time_created,data);`);
  for (const id of [sender, peer, "ses_other"])
    host.run("INSERT INTO session_v2(id,title,directory,time_updated) VALUES(?,?,?,0)", [id, id, root]);
  const { db: mail } = new Receipts(file, `${file}.mail.db`);
  await store(file, { get: async () => undefined }).prepare();
  const commons = new Database(path(file));
  const stamp = { space, session: sender, topic: name, at: Date.now() } as const;
  const life = append(commons, { ...stamp, kind: "open", data: { kind: "channel", tagline: "Dates" } });
  function deliver(id: string, to: string, saved: number | null, at = stamp.at) {
    mail.run(
      `INSERT INTO receipt(host,id,origin,sender,recipient,address,directory,mail,route)
      VALUES(?,?,?,?,?,'',?,?,'info')`,
      [
        file,
        id,
        id,
        sender,
        to,
        root,
        JSON.stringify({ topicSpace: space, topic: name, subject: "Confidential", sent: at }),
      ],
    );
    mail.run("INSERT INTO topic_delivery VALUES(?,?,?)", [file, id, saved]);
    mail.run("UPDATE receipt SET delivered=?,status='delivered' WHERE id=?", [at, id]);
    mail.run("DELETE FROM topic_delivery WHERE id=?", [id]);
  }
  return {
    root,
    file,
    host,
    commons,
    mail,
    deliver,
    stamp,
    life,
    [Symbol.dispose]() {
      commons.close();
      mail.close();
      host.close();
      rmSync(root, { recursive: true });
    },
  };
}

test("same-ms deliveries stay distinct, without stale topics, hidden peers or late repairs", async () => {
  using view = await fixture();
  const { host, mail, commons, deliver, life, stamp } = view;
  host.run("UPDATE session_v2 SET title='[REFUSALS] Hidden' WHERE id='ses_other'");
  deliver("first", peer, life);
  deliver("second", peer, null);
  deliver("stale", peer, life + 1);
  deliver("self", sender, life);
  deliver("hidden", "ses_other", life);
  deliver("late", peer, life, stamp.at - 125_000);
  mail.exec("UPDATE receipt SET status='ambiguous'; UPDATE receipt SET status='delivered'");
  pulse(commons, { ...stamp, life, act: "mail", to: peer });
  pulse(commons, { ...stamp, life, act: "react", peer: "ses_other" });
  pulse(commons, { ...stamp, life, act: "comment" });
  const after = { delivery: 0, pulse: 0 };
  const end = head(view);
  expect(end).toEqual({ delivery: 5, pulse: 3 });
  const batch = await scan(view, "watch", after, end);
  const at = new Date(stamp.at).toISOString();
  const mailRow = { at, session: sender, to: peer, act: "mail" };
  expect(batch.lines.map((line) => JSON.parse(line))).toEqual([
    {
      type: "rows",
      watch_id: "watch",
      ...end,
      rows: [
        { ...mailRow, key: "mail:1", topic: name, life },
        { ...mailRow, key: "mail:2" },
        { ...mailRow, key: "mail:3" },
        { key: "pulse:3", at, session: sender, topic: name, life, act: "comment" },
      ],
    },
  ]);
  host.run("UPDATE session_v2 SET directory=? WHERE id=?", [`${view.root}/outside`, peer]);
  mkdirSync(`${view.root}/outside`);
  execFileSync("git", ["init", "--quiet", `${view.root}/outside`]);
  writeFileSync(`${view.root}/outside/AGENTS.md`, "Sensitive repo");
  deliver("work", peer, life);
  const next = await scan(view, "watch", batch.position, head(view));
  expect(JSON.parse(next.lines[0]).rows).toEqual([{ ...mailRow, key: "mail:6" }]);
});

test("a gap skips the backlog and does not replay it", async () => {
  using view = await fixture();
  const { commons, stamp, life } = view;
  commons.transaction(() => {
    for (let i = 0; i < 501; i++) pulse(commons, { ...stamp, life, act: "post" });
  })();
  const end = head(view);
  await Promise.all(
    [0, 502].map(async (position) => {
      const gap = await scan(view, "watch", { pulse: position, delivery: 0 }, end);
      expect(JSON.parse(gap.lines[0])).toEqual({ type: "gap", watch_id: "watch", ...end });
      expect((await scan(view, "watch", gap.position, end)).lines).toEqual([]);
    }),
  );
});

test("records keep the pre-trim history, with the same screening and counts as the rollback copy", async () => {
  using view = await fixture();
  const { host, commons, stamp } = view;
  host.run("UPDATE session_v2 SET title='[REFUSALS] Hidden' WHERE id=?", [peer]);
  commons.transaction(() => {
    for (const topic of ["one", "two"]) {
      for (let i = 0; i < 102; i++)
        append(commons, { ...stamp, kind: "post", topic, data: { text: `${i} ses_peer ${"📅".repeat(800)}` } });
    }
  })();
  const copies = await rebuild(view, AbortSignal.timeout(5000));
  const full = copies.full;
  const trimmed = copies.fit();
  expect(Buffer.byteLength(JSON.stringify(full))).toBeGreaterThan(512 * 1024);
  expect(Buffer.byteLength(JSON.stringify(trimmed))).toBeLessThanOrEqual(512 * 1024);
  expect(JSON.stringify(full)).not.toContain(peer);
  expect(full.days).toEqual(trimmed.days);
  for (const topic of trimmed.topics.filter((t) => t.name !== stamp.topic)) {
    const original = full.topics.find((t) => t.name === topic.name)!;
    expect(original.posts).toHaveLength(100);
    expect(original.posts_omitted).toBe(2);
    expect(topic.posts).toEqual(original.posts.slice(0, topic.posts.length));
    expect(topic.posts.length + topic.posts_omitted).toBe(102);
  }
});

function incoming(stream: Readable) {
  async function* replies() {
    for await (const line of createInterface({ input: stream })) {
      const row = JSON.parse(line);
      if (row.type !== "dirty") yield row;
    }
  }
  const lines = replies();
  return async () => {
    const { value, done } = await lines.next();
    if (done) throw new Error("Job disconnected");
    return value;
  };
}

async function start({ file, root }: Awaited<ReturnType<typeof fixture>>) {
  const entry = `${root}/job.js`;
  const result = await Bun.build({ entrypoints: [`${import.meta.dir}/job.ts`], target: "bun" });
  expect(result.outputs).toHaveLength(1);
  await Bun.write(entry, result.outputs[0]);
  const child = Bun.spawn([process.execPath, "--config=/dev/null", "--no-env-file", "--no-install", entry, file], {
    cwd: root,
    env: { HOME: root, PATH: `${root}:${process.env.PATH}` },
    stdio: ["pipe", "pipe", "inherit", "socket-fd", "socket-fd"],
  });
  const input = new Socket({ fd: child.stdio[3]!, readable: false, writable: true });
  const output = new Socket({ fd: child.stdio[4]!, readable: true, writable: false });
  const next = incoming(output);
  return {
    activity: incoming(Readable.from(child.stdout)),
    async watch(watch_id: string) {
      await child.stdin.write(JSON.stringify({ type: "watch", watch_id }) + "\n");
      await child.stdin.flush();
    },
    build(keys: Record<string, string> = {}) {
      input.write(
        JSON.stringify({
          type: "build",
          attempt: crypto.randomUUID(),
          base: "0".repeat(64),
          keys,
          page: 1,
          final: true,
        }) + "\n",
      );
      return next();
    },
    async [Symbol.asyncDispose]() {
      child.kill();
      await child.exited;
      input.destroy();
      output.destroy();
    },
  };
}

test("the bundled job reads without writes, and rebuilds quoted IDs against current visibility", async () => {
  using view = await fixture();
  const { commons, host, stamp } = view;
  const seq = append(commons, { ...stamp, kind: "post", data: { text: `Ask ${peer}` } });
  const versions = () => [host, view.mail, commons].map((db) => db.query("PRAGMA data_version").get());
  const before = versions();
  await using job = await start(view);
  expect(await job.activity()).toEqual({ type: "hello", proto: 1 });
  await job.watch("first");
  expect(await job.activity()).toMatchObject({ type: "sync", watch_id: "first" });
  const first = await job.build();
  expect(versions()).toEqual(before);
  expect(first.type).toBe("batch");
  const keys = Object.fromEntries(first.rows.map(({ key, hash }: { key: string; hash: string }) => [key, hash]));
  expect(keys).toHaveProperty(`person:${peer}`);
  expect(await job.build(keys)).toMatchObject({ rows: [], removed: [], final: true, digest: first.digest });
  host.run("UPDATE session_v2 SET title='[REFUSALS] Hidden' WHERE id=?", [peer]);
  const next = await job.build(keys);
  expect(next.removed).toEqual([`person:${peer}`]);
  expect(next.rows).toMatchObject([{ key: `post:${seq}`, body: { text: "Ask [hidden]" } }]);
});

test("the worker sends no removals for an unreadable AGENTS.md", async () => {
  using view = await fixture();
  await using job = await start(view);
  const { root } = view;
  const keys = { "topic:release": "0".repeat(64) };
  const file = `${root}/AGENTS.md`;
  writeFileSync(file, "Personal", { mode: 0 });
  expect((await job.build(keys)).type).toBe("failed");
  chmodSync(file, 0o600);
  expect((await job.build(keys)).type).toBe("batch");
});

test("a git timeout aborts the pass instead of removing records", async () => {
  using view = await fixture();
  await using job = await start(view);
  const { root } = view;
  const keys = { "topic:release": "0".repeat(64) };
  writeFileSync(`${root}/git`, "#!/bin/sh\nexec sleep 10\n", { mode: 0o700 });
  expect((await job.build(keys)).type).toBe("failed");
}, 10000);

test("an open watch notices a replacement with the same sequence head", async () => {
  using view = await fixture();
  await using job = await start(view);
  await job.activity();
  await job.watch("one");
  expect(await job.activity()).toMatchObject({ type: "sync", delivery: 0 });
  const replacement = `${view.root}/new.db`;
  new Receipts(view.file, replacement).db.close();
  renameSync(replacement, `${view.file}.mail.db`);
  expect(await job.activity()).toMatchObject({ type: "gap", delivery: 0 });
  expect(await job.activity()).toMatchObject({ type: "sync", delivery: 0 });
  await job.watch("two");
  expect(await job.activity()).toMatchObject({ type: "sync", watch_id: "two", delivery: 0 });
});
