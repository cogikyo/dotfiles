import type { Plugin } from "@opencode/plugin/effect";
import { Effect, Schema } from "effect";
import { isDeepStrictEqual } from "node:util";
import { tilde } from "../guard/paths.ts";
import { opened } from "../mail/store.ts";
import { api as question, Ask, id, type Row } from "../question/rpc.ts";
import { committed, type Git } from "./worktree.ts";

const evidence = `
  WITH tools AS MATERIALIZED (
    SELECT m.seq, p.data ->> '$.id' AS call, p.data ->> '$.name' AS name,
      p.data ->> '$.time.ran' AS started, p.data ->> '$.time.completed' AS finished,
      p.data ->> '$.state.input' AS input, p.data ->> '$.state.content[0].text' AS output
    FROM session_message m CROSS JOIN session_part p ON p.session_id = m.session_id AND p.message_id = m.id
    WHERE m.session_id = ?1 AND m.seq >= ?2 AND m.type = 'assistant' AND m.data ->> '$.agent' = 'collab'
      AND p.type = 'tool' AND p.data ->> '$.executed' = 0 AND p.data ->> '$.state.status' = 'completed'
      AND p.data ->> '$.state.metadata.truncated' = 0 AND p.data ->> '$.state.content[0].type' = 'text'
      AND ((p.data ->> '$.name' = 'questions' AND p.data ->> '$.state.input.ask[0].approval' = 1)
        OR (p.data ->> '$.name' = 'shell' AND p.data ->> '$.state.metadata.status' = 'completed'
          AND p.data ->> '$.state.metadata.exit' = 0 AND (p.data ->> '$.id' = ?3
            OR instr(p.data ->> '$.state.input.command', ?4) > 0)))
  )
  SELECT n.data ->> '$.metadata.id' AS id, n.data ->> '$.metadata.via' AS via, n.data ->> '$.time.created' AS answered,
    c.input ->> '$.command' AS command, c.output AS commitOutput, a.input ->> '$.ask[0]' AS ask, a.started, a.finished,
    r.input ->> '$.command' AS removal, r.output, r.call
  FROM session_message n
    JOIN tools a ON a.name = 'questions' AND a.seq < n.seq
    JOIN tools r ON r.name = 'shell' AND r.seq > n.seq AND r.started > n.data ->> '$.time.created'
      AND r.input ->> '$.workdir' = ?5
    JOIN tools c ON c.seq = ?2 AND c.call = ?3 AND c.name = 'shell' AND c.seq < a.seq AND c.finished < a.started
  WHERE n.session_id = ?1 AND n.type = 'synthetic' AND n.seq > ?2 AND n.data ->> '$.metadata.source' = 'question'
    AND n.data ->> '$.metadata.state' = 'answered' AND n.data ->> '$.metadata.by' = 'user'
    AND a.finished < n.data ->> '$.time.created' AND r.finished >= r.started
    AND json_array_length(a.input, '$.ask') = 1 AND instr(a.output, 'Asked ' || (n.data ->> '$.metadata.id') || ' ') = 1
    AND NOT EXISTS (SELECT 1 FROM session_message m WHERE m.session_id = n.session_id AND m.seq > n.seq AND m.seq < r.seq)`;

type Evidence = {
  id: string;
  via: string;
  answered: number;
  command: string;
  commitOutput: string;
  ask: string;
  started: number;
  finished: number;
  removal: string;
  output: string;
  call: string;
};

type Tip = { main: string; source: string; branch: string; hash: string; prefix: string; parents: string };

function choice(card: Row, proof: Evidence) {
  const { settled, header, text, context, options, approval, wait, multiple } = card;
  if (
    settled?.by !== "user" ||
    !settled.via ||
    settled.via !== proof.via ||
    [settled.text, settled.images, settled.why].some((value) => value !== undefined) ||
    settled.choices?.length !== 1 ||
    !(
      proof.started <= card.at &&
      card.at <= proof.finished &&
      proof.finished < settled.at &&
      settled.at <= proof.answered
    )
  )
    return;
  const input: unknown = JSON.parse(proof.ask);
  if (!Schema.is(Ask)(input)) return;
  const ask = { wait: false, multiple: false, ...input };
  if (!isDeepStrictEqual(ask, { header, text, context, options, approval, wait, multiple })) return;
  const [selected] = settled.choices;
  return options.find(({ label }) => label === selected);
}

function binding(context: string, { source, branch, hash, prefix }: Tip) {
  const match = /^(~?\/[\w./-]+) on branch ([\w.-]+) holds one unlanded commit, ([0-9a-f]{7,40})\.(?: |$)/u.exec(
    context,
  );
  if (!match || ![source, tilde(source)].includes(match[1]) || match[2] !== branch) return;
  if (match[3] !== hash && match[3] !== prefix) return;
  return { path: match[1], oid: match[3], rest: context.slice(match[0].length) };
}

function consent(card: Row, proof: Evidence, tip: Tip) {
  const { branch, prefix } = tip;
  const option = choice(card, proof);
  const target = binding(card.context, tip);
  if (!option || !target) return;
  if (
    option.label === `Discard ${prefix} and delete the checkout and branch` &&
    card.text === `Discard ${target.oid} and delete ${target.path} and branch ${branch}?` &&
    !target.rest &&
    (!option.description ||
      /^Deletes the (?:unlanded )?(?:worktree|checkout)(?: and branch)?\.?$/u.test(option.description))
  )
    return {};
  if (
    option.label !== "Delete the rollback checkout" ||
    !branch.endsWith("-rollback") ||
    !/^Can I delete the unused [\w -]+ rollback checkout\?(?: |$)/u.test(card.text) ||
    option.description?.split(/\.(?: |$)/u)[0] !== `Removes the worktree and the ${branch} branch`
  )
    return;
  const retained = /^That commit's files exactly match ([0-9a-f]{7,40})(?:, |\.|$)/u.exec(target.rest)?.[1];
  if (retained) return { retained };
}

const report =
  /^git (?:worktree list|branch --list|status|rev-parse)(?: [\w./-]+| '[\w.*-]+')*(?: \| rg (?:\.|'[\w.-]+') \|\| echo 'no [\w -]+')?$/u;

function steps(command: string) {
  return command
    .trim()
    .split(/;[ \t\n]*|\n/u)
    .map((part) => part.trim().replace(/[ \t]+/gu, " "));
}

function removal(proof: Evidence, { source, branch, hash, prefix }: Tip, retained?: string) {
  const commands = steps(proof.removal);
  if (commands.shift() !== "set -eu") return false;
  if (commands[0] === `git -C .worktrees/${branch} status --porcelain -uall | head -3`) commands.shift();
  if (commands.shift() !== `test "$(git rev-parse ${branch})" = ${hash}`) return false;
  const short = retained?.slice(0, 8);
  const diff = `git diff --quiet ${retained} ${branch} && echo 'tree equals ${short}'`;
  if (retained && commands[0] === diff) commands.shift();
  if (commands.shift() !== `git worktree remove -- ${source}` || commands.shift() !== `git branch -D -- ${branch}`)
    return false;
  if (!commands.every((command) => report.test(command))) return false;
  const deleted = proof.output.split("\n").filter((line) => line.startsWith("Deleted branch "));
  return isDeepStrictEqual(deleted, [`Deleted branch ${branch} (was ${prefix}).`]);
}

function recordedCommit(proof: Evidence, { branch, hash, prefix }: Tip, retained?: string) {
  let command = proof.command;
  const [body, tail, extra] = command.split("\nEOF\n");
  if (extra !== undefined) return false;
  if (retained && tail) {
    const checks = steps(tail);
    if (checks.shift() !== "git rev-parse HEAD") return false;
    if (checks[0] === `git diff --quiet ${retained} HEAD && echo 'tree equals ${retained.slice(0, 8)}'`) checks.shift();
    if (!checks.every((check) => report.test(check))) return false;
    if (!proof.commitOutput.split("\n").includes(hash)) return false;
    command = `${body}\nEOF`;
  }
  const recorded = committed(command, proof.commitOutput);
  return recorded?.branch === branch && recorded.prefix === prefix;
}

function eligible(card: Row, session: string) {
  return (
    card.root === session &&
    card.asker === session &&
    !card.parent &&
    id.test(card.id) &&
    card.approval &&
    card.state === "answered" &&
    !card.terminal &&
    !card.check &&
    !card.multiple &&
    !card.reopened &&
    !card.reraises
  );
}

export async function approved(
  { signal, git, ctx, file }: { signal: AbortSignal; git: Git; ctx: Plugin.Context; file: string },
  row: { session: string; seq: number; call: string; finished: number },
  tip: Tip,
  refs: string[],
) {
  const { session, seq, call, finished } = row;
  const { main, hash, prefix, parents } = tip;
  const proofs = opened(file, (db) =>
    db.query<Evidence, [string, number, string, string, string]>(evidence).all(session, seq, call, tip.source, main),
  );
  if (proofs.length !== 1) return;
  const [proof] = proofs;
  const { questions, omitted } = await Effect.runPromise(ctx.rpc(question).list({ session, since: finished }), {
    signal,
  });
  if (omitted) return;
  const matches = questions.filter((card) => proof.id === card.id);
  if (matches.length !== 1 || !eligible(matches[0], session)) return;
  const match = consent(matches[0], proof, tip);
  if (!match || (await git(main, "rev-parse", `--disambiguate=${prefix}`)) !== hash) return;
  const { retained: original } = match;
  const retained = original && (await git(main, "rev-parse", `--disambiguate=${original}`));
  if (original) {
    if (!retained || !/^[0-9a-f]{40}$/u.test(retained)) return;
    await git(main, "merge-base", "--is-ancestor", retained, parents);
    if ((await git(main, "rev-parse", `${retained}^{tree}`)) !== (await git(main, "rev-parse", `${hash}^{tree}`)))
      return;
  }
  if (!recordedCommit(proof, tip, retained) || !removal(proof, tip, retained)) return;
  const targets = await Promise.all(
    refs.map(async (ref) => {
      const target = await git(main, "rev-parse", "--verify", `${ref}^{commit}`);
      if ((await git(main, "rev-list", "--max-count=2", hash, `^${target}`, "--")) === hash) return target;
    }),
  );
  if (targets.some((target) => !target)) return;
  return { id: proof.id, call: proof.call, hash, refs, targets };
}
