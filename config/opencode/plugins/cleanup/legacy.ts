import { Schema } from "effect";
import { lstatSync } from "node:fs";
import { type Launch, literalLaunches, literalPath, options } from "../guard/shell.ts";
import { read } from "../mail/mail.ts";
import { opened } from "../mail/store.ts";
import { ancestors, below, content, flagged } from "../sessions/query.ts";
import { maintainer, recover } from "../sessions/roles.ts";
import { branchLog, check, digest, headLog, oid, ref, type Target } from "./git.ts";
import { conflicts, type Copy, fingerprint, occupants, roster, type Visit } from "./owners.ts";
import { eligible } from "./remove.ts";
import { snapshot, type Snapshot } from "./snapshot.ts";
import type { Input } from "./tool.ts";

type Call = {
  session: string;
  directory: string;
  id: string;
  created: number;
  ran: number;
  completed: number;
  command: string;
  output: string | null;
};

function calls(file: string, message: string) {
  return opened(file, (db) => {
    const rows = db
      .query<Call, [string]>(`
      SELECT s.id AS session, m.time_created AS created, coalesce(p.value ->> '$.state.input.workdir', s.directory) AS directory,
        p.value ->> '$.id' AS id, p.value ->> '$.time.ran' AS ran, p.value ->> '$.time.completed' AS completed,
        p.value ->> '$.state.input.command' AS command,
        CASE WHEN json_array_length(p.value,'$.state.content')=1 AND p.value ->> '$.state.content[0].type'='text'
          THEN p.value ->> '$.state.content[0].text' END AS output
      FROM session_message m JOIN session_v2 s ON s.id=m.session_id, json_each(${content("m")}) p
      WHERE m.id=?1 AND m.type='assistant' AND p.value ->> '$.type'='tool' AND p.value ->> '$.name'='shell'
        AND p.value ->> '$.state.status'='completed' AND ran >= s.time_created AND completed >= ran
        AND p.value ->> '$.state.metadata.status'='completed' AND p.value ->> '$.state.metadata.exit'=0
        AND json_type(p.value,'$.state.metadata.truncated')='false'`)
      .all(message);
    check(rows.length, "Need the original successful, untruncated shell call.");
    const links = ancestors(db, [rows[0].session]);
    check(!links.some(flagged), "Cannot verify a hidden session.");
    const tree = new Map(links.map((link) => [link.id, link]));
    let link = tree.get(rows[0].session);
    while (link) {
      if (!link.parent) return { rows, root: link.id };
      tree.delete(link.id);
      link = tree.get(link.parent);
    }
    throw new Error("Missing creator root.");
  });
}

function literalAdd(
  { command: words, dir }: Launch,
  { repo, branch, checkout }: Target,
  start: string,
  source: string,
) {
  const at = words[1] === "-C" ? 3 : 1;
  if ((at === 3 ? literalPath(words[2], dir) : dir) !== repo || words[at] !== "worktree" || words[at + 1] !== "add")
    return false;
  const { found, next } = options(words, at + 2, { short: "b", long: [] });
  const flags = found.filter(({ flag }) => flag !== "q" && flag !== "quiet");
  if (flags.length !== 1 || flags[0].flag !== "b" || flags[0].value !== branch) return false;
  const [dest, base, ...extra] = words.slice(next);
  if (extra.length || dest !== checkout) return false;
  if (base === "$()")
    return (
      oid.test(start) && new RegExp(`${RegExp.escape(dest)}\\s+"\\$\\(git rev-parse [\\w./-]+\\)"`, "u").test(source)
    );
  return (base ?? "HEAD") === start;
}

function succeeded({ command, output }: Call, runs: Launch[], { repo, branch, checkout }: Target, base: string) {
  if (runs.length === 1 && !/[;&|<>]/u.test(command)) return true;
  if (!output || /^(?:fatal|error|warning|git|zsh):/imu.test(output)) return false;
  const lines = output.split("\n");
  const preparing = lines.indexOf(`Preparing worktree (new branch '${branch}')`);
  if (preparing >= 0) {
    const head = /^HEAD is now at ([a-f0-9]{7,40}) /u.exec(lines[preparing + 1]);
    return !!head && base.startsWith(head[1]) && !command.includes("Preparing worktree");
  }
  const chain =
    /^(?:cd\s+\S+\s*;\s*)?git\s+worktree\s+add\s+(?:-q|--quiet)\s+[^|&;<>\n]+&&\s+cd\s+(\S+)\s+&&\s+\S+/u.exec(command);
  return (
    !!chain &&
    literalPath(chain[1], repo) === checkout &&
    runs.some(({ dir, command: words }) => dir === checkout && words.join(" ") === "git diff --stat") &&
    /^(?: [^\n]+\| +\d+[ +-]*\n)+ \d+ files? changed,/u.test(output)
  );
}

function created(call: Call, target: Target, start: string, base: string) {
  const { command, directory } = call;
  if (!command || /\bGIT_(?:DIR|WORK_TREE|COMMON_DIR|CONFIG\w*)\b/u.test(command)) return false;
  if (!/(?:^|[;\n])\s*git\s+(?:-C\s+\S+\s+)?worktree\s+add\s/u.test(command)) return false;
  const runs = literalLaunches(command, directory, false);
  const adds = runs.filter(
    ({ command: words }) => words[0] === "git" && words.includes("worktree") && words.includes("add"),
  );
  if (adds.length !== 1 || adds[0].words?.[0] !== "git" || !adds[0].dir) return false;
  if (runs.some(({ command: [name], guess }) => !name || guess)) return false;
  for (const {
    command: [name, arg],
    dir,
  } of runs.slice(0, runs.indexOf(adds[0]))) {
    if (name === "cd" && arg && literalPath(arg, dir) === target.repo) continue;
    if (!["git", "set", "test", "grep", "fi", "exit"].includes(name)) return false;
  }
  return literalAdd(adds[0], target, start, command) && succeeded(call, runs, target, base);
}

type Letter = { message: string; ran: number; completed: number; metadata: string };

const Draft = Schema.Struct({ kind: Schema.String, subject: Schema.String, body: Schema.String });
const releaseSubject = "Checkout release";
const releasePattern =
  /^I release ((?:\/[\w.-]+)+\/\.worktrees\/([\w-][\w.-]*)) at ([a-f0-9]{40})(, keep| and) branch ([a-zA-Z0-9][\w./-]*)\.$/u;

function releaseLine(mail: typeof Draft.Type) {
  if (mail.kind !== "info" || mail.subject !== releaseSubject) return;
  const match = releasePattern.exec(mail.body);
  if (!match) return;
  const [, checkout, folder, tip, scope, branch] = match;
  return { checkout, folder, tip, branch, both: scope === " and" };
}

export function releaseError(input: unknown) {
  if (!Schema.is(Draft)(input) || input.subject.trim() !== releaseSubject || releaseLine(input)) return;
  return [
    "Nothing sent. To withdraw or discuss a release, mail the recipient under another subject.",
    "Checkout release requires unconditional info mail. Use one line as the entire body, without extra whitespace:",
    "I release PATH at FULLTIP, keep branch BRANCH.",
    "I release PATH at FULLTIP and branch BRANCH.",
    "Use the absolute checkout path, full 40-character commit ID and local branch name.",
    "Send notes or Look into: in an earlier assistant message.",
    "In the same assistant message or later, other mail to this recipient cancels the release unless it releases an unrelated checkout and branch.",
    "Mail to anyone else naming the folder or branch also cancels it.",
  ].join("\n");
}

function outbound(file: string, creator: string, since: string | number) {
  const bound =
    typeof since === "string"
      ? "m.seq >= (SELECT seq FROM session_message WHERE session_id=?1 AND id=?2)"
      : "m.time_created >= ?2";
  return opened(file, (db) =>
    db
      .query<Letter, [string, string | number]>(`
    SELECT m.id AS message, p.value ->> '$.time.ran' AS ran, p.value ->> '$.time.completed' AS completed,
      p.value -> '$.state.metadata' AS metadata
    FROM session_message m CROSS JOIN json_each(${content("m")}) p
    WHERE m.session_id=?1 AND m.type='assistant' AND ${bound}
      AND (instr(m.data,'"mail"') OR EXISTS (
        SELECT 1 FROM session_part part WHERE part.message_id=m.id AND instr(part.data,'"mail"')))
      AND p.value ->> '$.type'='tool' AND p.value ->> '$.name'='mail' AND p.value ->> '$.state.status'='completed'`)
      .all(creator, since),
  ).map((row) => {
    const mail = read(JSON.parse(row.metadata));
    check(mail && mail.from === creator, "Cannot verify creator mail.");
    return Object.assign(row, { mail, release: releaseLine(mail) });
  });
}

function handed(
  file: string,
  { target, owner, handoff }: Claim,
  { creator, created: since }: ReturnType<typeof original>,
  tip: string,
) {
  const { checkout, branch } = target;
  const letters = outbound(file, creator, handoff ?? since);
  if (!handoff) {
    check(
      !letters.some(({ mail }) => mail.subject === releaseSubject && mail.body.startsWith(`I release ${checkout} at `)),
      "The creator already handed off this checkout.",
    );
    return;
  }
  const grant = letters.find(
    ({ message, mail, release }) =>
      message === handoff &&
      mail.to === owner &&
      release?.tip === tip &&
      release.checkout === checkout &&
      release.branch === branch,
  );
  check(
    grant?.release &&
      Number.isSafeInteger(grant.ran) &&
      grant.mail.sent >= grant.ran &&
      grant.mail.sent <= grant.completed,
    "Need the creator’s exact Checkout release to this root.",
  );
  const { mail } = grant;
  const basename = checkout!.split("/").pop()!;
  const names = new RegExp(`(?<![\\w.-])(?:${RegExp.escape(basename)}|${RegExp.escape(branch)})(?![\\w-]|\\.\\w)`, "u");
  check(
    letters.every((row) => {
      if (row === grant) return true;
      const next = row.mail;
      if (next.to !== owner) return !names.test(next.subject) && !names.test(next.body);
      const other = row.release;
      return !!other && !names.test(other.folder) && !names.test(other.branch);
    }),
    "Other creator mail supersedes this handoff.",
  );
  return {
    message: handoff,
    id: mail.id,
    line: mail.body,
    at: mail.sent,
    both: grant.release.both,
    call: digest(grant.metadata),
  };
}

function continuous(admin: string, base: string, tip: string, call: Call) {
  const { changes } = headLog(admin);
  const [first] = changes;
  check(
    first &&
      /^0+$/u.test(first.from) &&
      first.to === base &&
      first.at >= Math.floor(call.ran / 1000) * 1000 &&
      first.at <= call.completed &&
      changes.at(-1)?.to === tip &&
      changes.every(({ from, action }, i) => !action.startsWith("checkout:") && (!i || from === changes[i - 1].to)),
    "Checkout HEAD switched or its history is incomplete.",
  );
}

function original(file: string, creation: string, target: Target, snap: Snapshot) {
  check(target.checkout && snap.admin, "Missing checkout proof.");
  const log = branchLog(target);
  const first = log.changes[0];
  const start = first?.action.match(/^branch: Created from (.+)$/u)?.[1];
  check(
    start &&
      log.first &&
      log.id &&
      /^0+$/u.test(first.from) &&
      log.changes.at(-1)?.to === snap.tip &&
      log.changes.every(({ from }, i) => !i || from === log.changes[i - 1].to),
    "Need the original branch creation and continuous reflog.",
  );
  const { rows, root: creator } = calls(file, creation);
  const matches = rows.filter(
    (row) =>
      Math.floor(row.ran / 1000) * 1000 <= first.at &&
      row.completed >= first.at &&
      created(row, target, start, first.to),
  );
  check(matches.length === 1, "Need one verified creation call.");
  const [call] = matches;
  continuous(snap.admin, first.to, snap.tip, call);
  const files = [target.checkout, `${target.checkout}/.git`, snap.admin, `${snap.admin}/gitdir`];
  if (log.changes.length === 1 && snap.looseID) files.push(`${target.repo}/.git/${ref(target.branch)}`);
  for (const dir of files) {
    const born = Math.floor(lstatSync(dir).birthtimeMs);
    check(born >= call.ran && born <= call.completed, "Checkout or registration not born during creation.");
  }
  return {
    creator,
    created: call.created,
    at: call.ran,
    base: first.to,
    completed: call.completed,
    proof: {
      creation,
      call: digest(call),
      line: log.first,
      log: log.id,
      merged: snap.merged,
      version: fingerprint(snap),
    },
  };
}

type Claim = { target: Target; owner: string; creation: string; handoff?: string };
function verify(file: string, claim: Claim, snap: Snapshot) {
  const origin = original(file, claim.creation, claim.target, snap);
  const { creator, at, base, completed, proof } = origin;
  check((creator === claim.owner) === !claim.handoff, "Only the creator or the recipient of its release can register.");
  const mail = handed(file, claim, origin, snap.tip);
  check(!mail || mail.at >= completed, "Handoff predates creation.");
  return { creator, at, base, legacy: { ...proof, handoff: mail } };
}

export type Legacy = ReturnType<typeof verify>["legacy"];

export function report(file: string, users: Visit[]) {
  if (!users.length) return [];
  const roots = users.map(({ root }) => root);
  const links = opened(file, (db) => ancestors(db, roots));
  const titles = new Map(links.map(({ id, title }) => [id, title]));
  const privateRoots = links.filter(
    (link) => flagged(link) || [link.parent, link.fork].some((id) => id !== null && !titles.has(id)),
  );
  const hidden = below(
    links,
    privateRoots.map(({ id }) => id),
  );
  return users.map((use) =>
    titles.has(use.root) && !hidden.has(use.root) ? { ...use, title: titles.get(use.root) } : { hidden: true },
  );
}

export async function register(file: string, owner: string, items: Copy[], input: Input) {
  const { repo, branch, checkout, creation, what, handoff } = input;
  check(repo && branch && checkout && creation, "Pass repo, branch, checkout and the creation message ID.");
  check(what === "checkout" || what === "both" || (!what && !handoff), "Choose checkout or both.");
  const target = { repo, branch, checkout };
  check(!conflicts(items, target).length, "Already recorded. Check review first.");
  const snap = await snapshot(target);
  const { creator, at, base, legacy } = verify(file, { target, owner, creation, handoff }, snap);
  const item: Copy = {
    id: crypto.randomUUID(),
    target,
    base,
    main: snap.main,
    generation: snap.generation,
    looseID: snap.looseID,
    creator,
    owner,
    at,
    legacy,
    keep: what === "both" ? [] : ["branch"],
    transfers: [],
  };
  if (legacy.handoff) {
    const when = legacy.handoff.at;
    item.transfers.push({ by: creator, to: owner, at: when, accepted: when, version: legacy.version });
  }
  eligible(item, snap);
  return { item, tip: snap.tip, visitors: report(file, occupants(item, roster(file))) };
}

export function authorizeRegistered(file: string, item: Copy, snap: Snapshot, input: Input) {
  check(!input.decision && !input.reason, "Registered copies cannot use draft decisions.");
  const { to } = input;
  if (to) {
    check(snap.merged, "Only merged copies can be deferred.");
    const row = opened(file, (db) =>
      db.query<{ metadata: string }, [string]>("SELECT metadata FROM session_v2 WHERE id=?").get(to),
    );
    check(row?.metadata && maintainer(recover({ id: to, metadata: JSON.parse(row.metadata) })), "Name a Maintainer.");
  }
  const { target, creator, legacy } = item;
  const handoff = legacy!.handoff;
  const keep = item.keep.includes("branch");
  const source = handoff ? ` ${creator} (${handoff.message}): ${handoff.line}` : "";
  return `Remove ${target.checkout} at ${snap.tip}; ${keep ? "keep" : "remove"} branch ${target.branch}.${source}`;
}

export function verifyRegistered(file: string, item: Copy, snap: Snapshot) {
  const { target, owner, legacy, creator } = item;
  const { creation, handoff } = legacy!;
  const current = verify(file, { target, owner, creation, handoff: handoff?.message }, snap);
  check(current.creator === creator && digest(current.legacy) === digest(legacy), "Creation or handoff changed.");
}
