export type Found = { from: string; to: string; gone: string[] };

export class Unlanded extends Error {}

type Git = (...args: string[]) => Promise<string>;
type Commit = { hash: string; merge: boolean; identity: string };

async function read(git: Git, ...revisions: string[]): Promise<Commit[]> {
  const log = await git("log", "-z", "--format=%H %P%n%an%n%ae%n%at%n%B", ...revisions, "--");
  return log
    .split("\0")
    .filter(Boolean)
    .map((row) => {
      const end = row.indexOf("\n");
      const [hash, ...parents] = row.slice(0, end).split(" ");
      return { hash, merge: parents.length > 1, identity: row.slice(end) };
    });
}

async function changes(git: Git, hash: string) {
  const options = ["--root", "--no-commit-id", "-r", "-p", "-U0", "--full-index"];
  const plain = ["--no-renames", "--no-ext-diff", "--no-textconv"];
  const skip = [":(exclude)*_templ.go", ":(exclude)*.min.css"];
  const result: string[] = [];
  let file = "";
  let blob = "";
  let body = false;
  for (const line of (await git("diff-tree", ...options, ...plain, hash, "--", ...skip)).split("\n")) {
    if (line.startsWith("diff --git ")) {
      file = line.slice(11, (line.length + 10) / 2);
      body = false;
    } else if (line.startsWith("@@ ")) body = true;
    else if (line.startsWith("\\")) result.push(`${result.pop()}\n`);
    else if (line.startsWith("index ")) blob = line.split(/\.\.| /u)[2];
    else if (line.startsWith("Binary files ")) result.push(`${file}\0binary ${blob}`);
    else if (body ? line : /^(?:old|new|deleted file|new file) mode /u.test(line)) result.push(`${file}\0${line}`);
  }
  return result;
}

function missing(original: string[], landed: string[]) {
  const left = new Map<string, number>();
  for (const change of landed) left.set(change, (left.get(change) ?? 0) + 1);
  return original.filter((change) => {
    const count = left.get(change) ?? 0;
    left.set(change, count - 1);
    return count < 1;
  });
}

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
  const landed = await read(git, "--first-parent", target, `^${tip}`);
  const pairs = walk.map((commit) => pair(commit, { walk, landed, place }));
  const found = await Array.fromAsync(pairs, async ({ from, to }) => {
    const gone = missing(await changes(git, from), await changes(git, to));
    return { from, to, gone };
  });
  return found.filter(({ gone }) => gone.length);
}

const clip = (bytes: string) => {
  const text = Buffer.from(bytes, "latin1")
    .toString()
    .replace(/\p{Cc}/gu, " ");
  return text.length > 200 ? `${text.slice(0, 199)}…` : text;
};

// On globalThis so a plugin reload keeps it, like the pending offers it guards.
const host = globalThis as typeof globalThis & { doneEdits?: Set<string> };
const told = (host.doneEdits ??= new Set());

// Only the refusal of the agent's own call counts as shown, since a recheck's can be dropped unread.
export function report(found: Found[], sessionID: string, called: boolean) {
  const fresh = new Map(found.map((edit) => [`${sessionID} ${edit.from} ${edit.to}`, edit]));
  for (const key of told) fresh.delete(key);
  if (!fresh.size) return;
  const list = [...fresh].slice(0, 10).map(([key, { from, to, gone }]) => {
    if (called) told.add(key);
    const more = gone.length > 6 ? [`… and ${gone.length - 6} more`] : [];
    return [`- ${from} landed as ${to} without:`, ...gone.slice(0, 6).map(clip), ...more].join("\n  ");
  });
  throw new Error(
    `These commits landed with some of their changes missing:\n${list.join("\n")}\nCompare each pair with git show. Land any lost work first. If the landed versions are right, call done again.`,
  );
}
