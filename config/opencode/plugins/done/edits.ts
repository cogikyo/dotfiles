import { Schema } from "effect";
import { createHash } from "node:crypto";

export const Edit = Schema.Struct({
  from: Schema.String,
  to: Schema.String,
  lost: Schema.Int,
  total: Schema.Int,
  other: Schema.Int,
});
export type Edit = typeof Edit.Type;
export type Found = { edit: Edit; same: string; files: string[]; gone: number; sample: string[] };

export class Unlanded extends Error {}

type Git = (...args: string[]) => Promise<string>;
type Commit = { hash: string; merge: boolean; time: string; identity: string };
type Change = { file: string; text: string };

async function read(git: Git, ...revisions: string[]): Promise<Commit[]> {
  const format = "--format=%H%x00%P%x00%at%x00%an%x00%ae%x00%B";
  const fields = (await git("log", "-z", format, ...revisions, "--")).split("\0");
  if (fields.pop() || fields.length % 6) throw new Error("Unreadable commits");
  return Array.from({ length: fields.length / 6 }, (_, i) => {
    const [hash, parents, time, ...rest] = fields.slice(i * 6, (i + 1) * 6);
    return { hash, merge: parents.includes(" "), time, identity: [time, ...rest].join("\0") };
  });
}

function requireDiff(ok: unknown): asserts ok {
  if (!ok) throw new Error("Unreadable diff");
}

function entries(output: string) {
  const entry = /:(\d{6}) (\d{6}) ([0-9a-f]+) ([0-9a-f]+) ([ADMT])\0([^\0]+)\0/uy;
  const files = [];
  let end = 0;
  for (let match = entry.exec(output); match; match = entry.exec(output)) {
    const [, before, after, from, to, status, file] = match;
    files.push({ before, after, from, to, status, file });
    end = entry.lastIndex;
  }
  requireDiff(files.length ? output[end] === "\0" : !output);
  return { files, lines: output.slice(end + 1).split("\n") };
}

const hunk = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/u;

function transition(before: string, after: string) {
  if (!Number(before)) return `created ${after}`;
  return Number(after) ? `mode ${before} to ${after}` : "deleted";
}

function parse(output: string) {
  const { files, lines } = entries(output);
  const result: Change[] = [];
  let at = 0;
  const next = (pattern: RegExp) => {
    const match = at < lines.length ? pattern.exec(lines[at]) : null;
    if (match) at++;
    return match;
  };
  for (const { before, after, from, to, status, file } of files) {
    const add = (text: string) => result.push({ file, text });
    if (before !== after) add(transition(before, after));
    const none = "0".repeat(from.length);
    const patches =
      status === "T"
        ? [
            [from, none],
            [none, to],
          ]
        : [[from, to]];
    for (const [old, now] of patches) {
      requireDiff(next(/^diff --git /u));
      while (next(/^(?:old|new|deleted file|new file) mode \d{6}$/u)) continue;
      if (old === now) continue;
      const index = next(/^index ([0-9a-f]+)\.\.([0-9a-f]+)(?: \d{6})?$/u);
      requireDiff(index?.[1] === old && index[2] === now);
      if (next(/^Binary files .+ differ$/u)) {
        add(`binary ${now}`);
        continue;
      }
      if (next(/^--- /u)) requireDiff(next(/^\+{3} /u));
      for (let range = next(hunk); range; range = next(hunk)) {
        const [, removed = "1", added = "1"] = range;
        const signs = "-".repeat(Number(removed)) + "+".repeat(Number(added));
        for (const sign of signs) {
          const line = lines[at++];
          requireDiff(line?.startsWith(sign));
          add(next(/^\\ /u) ? `${line}\n` : line);
        }
      }
    }
  }
  requireDiff(!files.length || at === lines.length);
  return result;
}

async function changes(git: Git, hash: string) {
  const options = ["--root", "--no-commit-id", "-r", "-z", "--raw", "-p", "-U0", "--full-index"];
  const plain = ["--no-renames", "--no-ext-diff", "--no-textconv"];
  return parse(await git("diff-tree", ...options, ...plain, hash, "--", ":(exclude)*_templ.go", ":(exclude)*.min.css"));
}

const key = ({ file, text }: Change) => `${file}\0${text}`;

function missing(original: Change[], landed: Change[]) {
  const left = new Map<string, number>();
  for (const change of landed) left.set(key(change), (left.get(key(change)) ?? 0) + 1);
  return original.filter((change) => {
    const count = left.get(key(change)) ?? 0;
    left.set(key(change), count - 1);
    return count < 1;
  });
}

const clip = (bytes: string) => {
  const text = Buffer.from(bytes, "latin1")
    .toString()
    .replace(/\p{Cc}/gu, " ")
    .trimEnd();
  return text.length > 120 ? `${text.slice(0, 119)}…` : text;
};
const isLine = ({ text }: Change) => /^[+-]/u.test(text);

function pair(commit: Commit, { walk, landed, place }: { walk: Commit[]; landed: Commit[]; place: string }) {
  const { hash, merge, identity } = commit;
  const refuse = (why: string) => new Unlanded(`Verify ${hash} landed on ${place}. ${why}`);
  if (merge) throw refuse("It is a merge commit, which Done cannot compare.");
  const same = (other: Commit) => other.identity === identity;
  const matches = landed.filter(same);
  const who = "the same author, author time and message";
  if (!matches.length)
    throw refuse(`No commit on its first-parent line has ${who}. Integrate or refresh the ref before retrying.`);
  const twins = matches.length > 1 ? matches : walk.filter(same);
  const names = twins.slice(0, 4).map((twin) => twin.hash);
  if (twins.length > 1)
    throw refuse(`${twins.length} commits share ${who}, so Done cannot pair them: ${names.join(", ")}.`);
  const [match] = matches;
  if (match.merge) throw refuse(`Its match ${match.hash} is a merge commit, which Done cannot compare.`);
  return { from: hash, to: match.hash };
}

export async function compare(
  git: Git,
  { tip, target, place }: { tip: string; target: string; place: string },
  replaced: (hash: string) => boolean,
): Promise<Found[]> {
  const walk = (await read(git, "--reverse", tip, `^${target}`)).filter(({ hash }) => !replaced(hash));
  const times = new Set(walk.map(({ time }) => time));
  const dated = (await git("log", "--first-parent", "--format=%H %at", target, `^${tip}`, "--"))
    .split("\n")
    .flatMap((row) => {
      const [hash, time] = row.split(" ");
      return times.has(time) ? [hash] : [];
    });
  const landed = dated.length ? await read(git, "--no-walk=unsorted", ...dated) : [];
  const pairs = walk.map((commit) => pair(commit, { walk, landed, place }));
  const found = await Array.fromAsync(pairs, async ({ from, to }) => {
    const original = await changes(git, from);
    const gone = missing(original, await changes(git, to));
    if (!gone.length) return [];
    const lost = gone.filter(isLine).length;
    const other = new Set(gone.filter((change) => !isLine(change)).map(({ file }) => file)).size;
    const edit = { from, to, lost, total: original.filter(isLine).length, other };
    const files = [...new Set(gone.map(({ file }) => clip(file)))];
    const sample = gone.slice(0, 6).map(({ file, text }) => `${clip(file)}: ${clip(text)}`);
    const same = createHash("sha256")
      .update(JSON.stringify([to, edit.total, ...gone.map(key).toSorted()]))
      .digest("hex");
    return [{ edit, same, files, gone: gone.length, sample }];
  });
  return found.flat();
}

export function measure({ lost, total, other }: Edit) {
  const lines = `${lost} of ${total} changed lines differ`;
  return other ? `${lines}, plus ${other} file-level change${other > 1 ? "s" : ""}` : lines;
}

const short = (hash: string) => hash.slice(0, 12);

function details({ files, gone, sample }: Found) {
  const more = files.length > 5 ? ` and ${files.length - 5} more` : "";
  const lines = [`  Files: ${files.slice(0, 5).join(", ")}${more}`, ...sample.map((text) => `  ${text}`)];
  if (gone > sample.length) lines.push(`  … and ${gone - sample.length} more`);
  return lines.join("\n");
}

function listing(found: Found[]) {
  let room = 6000;
  let cut = 0;
  const shown = found.slice(0, 40).map((item) => {
    const { edit } = item;
    const head = `- ${short(edit.from)} landed as ${short(edit.to)}: ${measure(edit)}.`;
    const text = details(item);
    if (text.length > room) {
      cut++;
      return head;
    }
    room -= text.length;
    return `${head}\n${text}`;
  });
  if (cut) shown.push(`Samples cut for ${cut} commits.`);
  if (found.length > 40) shown.push(`${found.length - 40} more edited commits not listed.`);
  return shown.join("\n");
}

export function explained(found: Found[], reasons: readonly { commit: string }[]) {
  const named = new Set<string>();
  const problems = reasons.flatMap(({ commit }) => {
    const matches = [...new Set(found.map(({ edit }) => edit.from).filter((hash) => hash.startsWith(commit)))];
    if (!matches.length) return [`Remove ${commit} from edits: Done found no edited commit by that hash.`];
    if (matches.length > 1) return [`Use a longer hash than ${commit} in edits: it matches ${matches.join(" and ")}.`];
    if (named.has(matches[0])) return [`Name ${commit} once in edits.`];
    named.add(matches[0]);
    return [];
  });
  const open = found.filter(({ edit }) => !named.has(edit.from));
  if (open.length)
    problems.push(
      `These commits landed with some of their changes missing:\n${listing(open)}\nCompare each with its landed commit through git show. If the landed version is right, call done again with edits: one { commit, why } for every edited commit. If work was lost, land it first.`,
    );
  if (problems.length) throw new Error(problems.join(" "));
}
