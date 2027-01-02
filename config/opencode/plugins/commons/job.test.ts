import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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
  host.exec(`CREATE TABLE session_v2(id TEXT PRIMARY KEY,title,directory,parent_id,fork_session_id,time_archived,metadata,time_updated,workspace_id,time_created);
    CREATE TABLE session_inbox(session_id,type,payload);
    CREATE TABLE session_message(id,session_id,type,seq,time_created,data);`);
  for (const id of [sender, peer, "ses_other"])
    host.run("INSERT INTO session_v2(id,title,directory,time_updated) VALUES(?,?,?,0)", [id, id, root]);
  const box = new Receipts(file, `${file}.mail.db`);
  const mail = box.db;
  await store(file, { get: async () => undefined }).prepare();
  const commons = new Database(path(file));
  const stamp = { space, session: sender, topic: name, at: Date.now() } as const;
  const life = append(commons, { ...stamp, kind: "open", data: { kind: "channel", tagline: "Dates" } });
  function deliver(id: string, to: string, saved: number | null, at = stamp.at) {
    const letter = JSON.stringify({ topicSpace: space, topic: name, subject: "Confidential", sent: at });
    mail.run(
      `INSERT INTO receipt(host,id,origin,sender,recipient,address,directory,mail,route)
      VALUES(?,?,?,?,?,'',?,?,'info')`,
      [file, id, id, sender, to, root, letter],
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
    box,
    mail,
    deliver,
    stamp,
    life,
    checkout(id: string) {
      const dir = `${root}/${id}`;
      execFileSync("git", ["init", "--quiet", dir]);
      host.run("UPDATE session_v2 SET directory=? WHERE id=?", [dir, id]);
      return dir;
    },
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
  writeFileSync(`${view.checkout(peer)}/AGENTS.md`, "Sensitive repo");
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
    build(keys: Record<string, string> = {}, base = "0".repeat(64)) {
      const request = { type: "build", attempt: crypto.randomUUID(), base, keys, page: 1, final: true };
      input.write(JSON.stringify(request) + "\n");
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

const keysOf = (rows: { key: string; hash: string }[]) => Object.fromEntries(rows.map(({ key, hash }) => [key, hash]));
const body = (rows: { key: string; body: unknown }[], key: string) => rows.find((row) => row.key === key)?.body;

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
  const keys = keysOf(first.rows);
  expect(keys).toHaveProperty(`person:${peer}`);
  expect(await job.build(keys)).toMatchObject({ rows: [], removed: [], final: true, digest: first.digest });
  host.run("UPDATE session_v2 SET title='[REFUSALS] Hidden' WHERE id=?", [peer]);
  const next = await job.build(keys);
  expect(next.removed).toEqual([`person:${peer}`]);
  expect(next.rows).toMatchObject([{ key: `post:${seq}`, body: { text: "Ask [hidden]" } }]);
});

const held = { [`person:${sender}`]: "0".repeat(64) };

for (const [pass, keys] of Object.entries({ "first fill": {}, refresh: held })) {
  test(`an unreadable AGENTS.md for a personal writer blocks the ${pass}`, async () => {
    using view = await fixture();
    const file = `${view.root}/AGENTS.md`;
    writeFileSync(file, "Personal", { mode: 0 });
    await using job = await start(view);
    expect((await job.build(keys)).type).toBe("failed");
    chmodSync(file, 0o600);
    expect(keysOf((await job.build(keys)).rows)).toHaveProperty(`topic:${name}`);
  });
}

test("a handoff cannot remove a topic before Lab knows its new keeper", async () => {
  using view = await fixture();
  const rules = `${view.checkout(peer)}/AGENTS.md`;
  await using job = await start(view);
  const { rows, digest } = await job.build();
  const keys = keysOf(rows);
  expect(body(rows, `topic:${name}`)).toMatchObject({ keeper: sender });
  expect(keys).not.toHaveProperty(`person:${peer}`);
  append(view.commons, { ...view.stamp, kind: "keep", data: { to: peer } });
  writeFileSync(rules, "Personal", { mode: 0 });
  expect(await job.build(keys, digest)).toEqual({ type: "failed", attempt: expect.any(String) });
  chmodSync(rules, 0o600);
  const next = await job.build(keys, digest);
  expect(next).toMatchObject({ base: digest, removed: [] });
  expect(body(next.rows, `topic:${name}`)).toMatchObject({ keeper: peer });
});

test("a reminder to a closed keeper's owner cannot disappear when the owner's folder check fails", async () => {
  using view = await fixture();
  const { host, commons, stamp, box } = view;
  const directory = view.checkout(peer);
  const data = { text: "Review", source: "PM", until: stamp.at + 600_000, repos: [] };
  const note = append(commons, { ...stamp, kind: "note", data });
  host.run("UPDATE session_v2 SET time_archived=1 WHERE id=?", [sender]);
  box.recheck(note, peer, { directory, space }, { topic: name, body: "Review" });
  await using job = await start(view);
  const { rows, digest } = await job.build();
  const keys = keysOf(rows);
  expect(body(rows, `topic:${name}`)).toHaveProperty("recheck");
  expect(keys).not.toHaveProperty(`person:${peer}`);
  writeFileSync(`${directory}/AGENTS.md`, "Personal", { mode: 0 });
  expect((await job.build(keys, digest)).type).toBe("failed");
  host.run("UPDATE session_v2 SET time_archived=NULL WHERE id=?", [sender]);
  append(commons, { ...stamp, kind: "note", data });
  expect((await job.build(keys, digest)).type).toBe("batch");
});

test("a channel still depends on its archived opener after a keeper handoff", async () => {
  using view = await fixture();
  const { host, commons, stamp } = view;
  const dir = view.checkout(peer);
  host.run("UPDATE session_v2 SET time_archived=1 WHERE id=?", [peer]);
  const sessionRole = { role: "coordinator", root: sender, scope: "Urgent" };
  host.run("UPDATE session_v2 SET metadata=? WHERE id=?", [JSON.stringify({ sessionRole }), sender]);
  const urgent = { ...stamp, topic: "urgent" };
  append(commons, { ...urgent, session: peer, kind: "open", data: { kind: "channel", tagline: "Priorities" } });
  append(commons, { ...urgent, session: peer, kind: "keep", data: { to: sender } });
  append(commons, {
    ...urgent,
    kind: "note",
    data: { text: "Current rank", source: "PM", until: stamp.at + 3_600_000, repos: [], rank: ["ses_other"] },
  });
  await using job = await start(view);
  const first = await job.build();
  const keys = keysOf(first.rows);
  expect(keys).not.toHaveProperty(`person:${peer}`);
  const note = { rank: ["ses_other"] };
  expect(body(first.rows, "topic:urgent")).toMatchObject({ kind: "channel", tagline: "Priorities", note });
  writeFileSync(`${dir}/AGENTS.md`, "Personal", { mode: 0 });
  expect((await job.build(keys)).type).toBe("failed");
  append(commons, { ...urgent, kind: "close", data: {} });
  append(commons, { ...urgent, kind: "open", data: { kind: "channel", tagline: "New priorities" } });
  expect((await job.build(keys)).type).toBe("batch");
});

test("a failed guard inventory cannot remove an existing person", async () => {
  using view = await fixture();
  const dir = `${view.root}/repo`;
  execFileSync("git", ["init", "--quiet", dir]);
  view.host.run("UPDATE session_v2 SET directory=?", [dir]);
  await using job = await start(view);
  expect((await job.build(held)).type).toBe("batch");
  chmodSync(view.root, 0o300);
  try {
    expect((await job.build(held)).type).toBe("failed");
  } finally {
    chmodSync(view.root, 0o700);
  }
});

for (const folder of ["bare", ".git", ".ssh"]) {
  test(`an archived session in ${folder} stays out without blocking other topics`, async () => {
    using view = await fixture();
    const { root, host, commons, stamp } = view;
    append(commons, { ...stamp, kind: "post", data: { text: `Ask ${peer}`, to: [peer] } });
    const dir = `${root}/${folder}`;
    if (folder === "bare") execFileSync("git", ["init", "--bare", "--quiet", dir]);
    if (folder === ".ssh") mkdirSync(dir);
    host.run("UPDATE session_v2 SET directory=?,time_archived=1 WHERE id=?", [dir, peer]);
    await using job = await start(view);
    const batch = await job.build(held);
    expect(batch.type).toBe("batch");
    expect(body(batch.rows, "post:2")).toMatchObject({ text: "Ask [hidden]" });
    expect(body(batch.rows, "post:2")).not.toHaveProperty("to");
  });
}

test("a failed folder check hides a new mail recipient but cannot remove a published one", async () => {
  using view = await fixture();
  const { commons, stamp, life } = view;
  const rules = `${view.checkout(peer)}/AGENTS.md`;
  append(commons, { ...stamp, kind: "post", data: { text: `Ask ${peer}` } });
  pulse(commons, { ...stamp, life, act: "mail", to: peer });
  await using job = await start(view);
  writeFileSync(rules, "Personal", { mode: 0 });
  const first = await job.build(held);
  expect(first.type).toBe("batch");
  expect(JSON.stringify(first.rows)).not.toContain(peer);
  chmodSync(rules, 0o600);
  const keys = keysOf(first.rows);
  const next = await job.build(keys);
  expect(body(next.rows, "post:2")).toMatchObject({ text: `Ask ${peer}` });
  expect(body(next.rows, "pulse:1")).toMatchObject({ to: peer });
  const added = keysOf(next.rows);
  expect(added).toHaveProperty(`person:${peer}`);
  chmodSync(rules, 0);
  expect((await job.build({ ...keys, ...added })).type).toBe("failed");
});

test("Git warnings with a successful checkout do not hide personal sessions", async () => {
  using view = await fixture();
  writeFileSync(`${view.root}/git`, '#!/bin/sh\necho warning >&2\nexec /usr/bin/git "$@"\n', { mode: 0o700 });
  await using job = await start(view);
  expect((await job.build(held)).rows).toContainEqual(expect.objectContaining({ key: `person:${sender}` }));
});

test("definite folder exclusions remove a previously published person", async () => {
  using view = await fixture();
  const { root, host } = view;
  await using job = await start(view);
  const removed = async () => expect((await job.build(held)).removed).toEqual(Object.keys(held));
  writeFileSync(`${root}/AGENTS.md`, "Sensitive repo");
  await removed();
  renameSync(`${root}/AGENTS.md`, `${root}/rules`);
  symlinkSync("rules", `${root}/AGENTS.md`);
  await removed();
  renameSync(`${root}/AGENTS.md`, `${root}/link`);
  renameSync(`${root}/.git`, `${root}/unused`);
  await removed();
  writeFileSync(`${root}/.git`, "gitdir: ../absent/.git/worktrees/topic\n");
  await removed();
  host.run("UPDATE session_v2 SET directory=?", [`${root}/rules`]);
  await removed();
});

test("inaccessible Git metadata is not proof of a non-repository", async () => {
  using view = await fixture();
  await using job = await start(view);
  chmodSync(`${view.root}/.git`, 0);
  try {
    expect((await job.build(held)).type).toBe("failed");
  } finally {
    chmodSync(`${view.root}/.git`, 0o700);
  }
});

test("a path redirected during the Git check aborts the pass", async () => {
  using view = await fixture();
  const { root, host } = view;
  mkdirSync(`${root}/other`);
  symlinkSync(root, `${root}/link`);
  host.run("UPDATE session_v2 SET directory=?", [`${root}/link`]);
  writeFileSync(`${root}/git`, `#!/bin/sh\nln -snf "$HOME/other" "$HOME/link"\nexec /usr/bin/git "$@"\n`, {
    mode: 0o700,
  });
  await using job = await start(view);
  expect((await job.build(held)).type).toBe("failed");
});

test("a failed or inconsistent git check cannot remove records", async () => {
  using view = await fixture();
  await using job = await start(view);
  const git = `${view.root}/git`;
  const attempt = async (command: string) => {
    writeFileSync(git, `#!/bin/sh\n${command}\n`, { mode: 0o700 });
    expect((await job.build(held)).type).toBe("failed");
  };
  await attempt("kill -KILL $$");
  await attempt("echo nonsense");
  await attempt(
    "echo 'fatal: not a git repository (or any of the parent directories): .git' >&2; echo 'Permission denied' >&2; exit 128",
  );
  await attempt("echo 'fatal: not a git repository: /absent' >&2; exit 128");
});

test("a git timeout aborts the pass instead of removing records", async () => {
  using view = await fixture();
  await using job = await start(view);
  writeFileSync(`${view.root}/git`, "#!/bin/sh\nexec sleep 10\n", { mode: 0o700 });
  expect((await job.build(held)).type).toBe("failed");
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
