import { Schema } from "effect";
import { spawn } from "node:child_process";
import { isDeepStrictEqual } from "node:util";

export const operations = [
  "issue.create",
  "issue.edit",
  "issue.comment",
  "pr.create",
  "pr.edit",
  "pr.comment",
  "pr.review",
  "release.create",
] as const;
type Operation = (typeof operations)[number];

const line = (text: string) => text.trim() === text && text !== "" && text.isWellFormed() && !/\p{Cc}/u.test(text);
const prose = (text: string) => text.trim() !== "" && text.isWellFormed() && !/(?![\n\t])\p{Cc}/u.test(text);
const Line = Schema.String.check(Schema.makeFilter((text: string) => line(text) || "Give one trimmed line."));
const Prose = Schema.String.check(
  Schema.makeFilter(
    (text: string) => prose(text) || "Give text without control characters other than newline and tab.",
  ),
);
const Ref = Schema.String.check(Schema.isPattern(/^(?:[\w.-]+:)?\w[\w./@+-]*$/u));

export const Post = Schema.Struct({
  type: Schema.Literal("post"),
  forge: Schema.String.check(Schema.isPattern(/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/u)).annotate({
    description: "Forge host, such as github.com or git.linecode.dev.",
  }),
  repo: Schema.String.check(Schema.isPattern(/^[\w.-]+\/[\w.-]+$/u)).annotate({ description: "owner/repo" }),
  operation: Schema.Literals(operations),
  number: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))).annotate({
    description: "The existing issue or PR, for edits, comments and reviews.",
  }),
  title: Schema.optionalKey(Line),
  body: Schema.optionalKey(Prose).annotate({ description: "The exact Markdown, word for word." }),
  head: Schema.optionalKey(Ref).annotate({ description: "A new PR's pushed branch, or owner:branch for a fork." }),
  base: Schema.optionalKey(Ref).annotate({ description: "A new PR's target branch." }),
  draft: Schema.optionalKey(Schema.Boolean),
  verdict: Schema.optionalKey(Schema.Literals(["approve", "request_changes", "comment"])),
  tag: Schema.optionalKey(Ref).annotate({ description: "A release's existing tag." }),
  commit: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[a-f0-9]{40}$/u))).annotate({
    description: "The full commit a release's tag points to.",
  }),
  prerelease: Schema.optionalKey(Schema.Boolean),
  state: Schema.optionalKey(Schema.Literals(["open", "closed"])).annotate({
    description: "For issue.edit or pr.edit: reopen or close it.",
  }),
});
export type Post = typeof Post.Type;

const common = ["type", "forge", "repo", "operation"] as const;
type Shape = { needs: readonly (keyof Post)[]; takes?: readonly (keyof Post)[] };
const edit: Shape = { needs: ["number"], takes: ["title", "body", "state"] };
const shapes: Record<Operation, Shape> = {
  "issue.create": { needs: ["title", "body"] },
  "issue.edit": edit,
  "issue.comment": { needs: ["number", "body"] },
  "pr.create": { needs: ["title", "body", "head", "base"], takes: ["draft"] },
  "pr.edit": edit,
  "pr.comment": { needs: ["number", "body"] },
  "pr.review": { needs: ["number", "verdict"], takes: ["body"] },
  "release.create": { needs: ["tag", "commit", "title", "body"], takes: ["draft", "prerelease"] },
};

export function misshapen(post: Post) {
  const { needs, takes = [] } = shapes[post.operation];
  const missing = needs.filter((key) => post[key] === undefined);
  if (missing.length) return `${post.operation} needs ${missing.join(", ")}.`;
  const extra = (Object.keys(post) as (keyof Post)[]).filter(
    (key) => ![...common, ...needs, ...takes].includes(key as never),
  );
  if (extra.length) return `${post.operation} doesn't take ${extra.join(", ")}.`;
  if (post.operation.endsWith(".edit") && !takes.some((key) => post[key] !== undefined))
    return `${post.operation} needs a title, body or state to change.`;
  if (post.operation === "pr.review" && post.verdict !== "approve" && !post.body) return "This review needs a body.";
  if (
    post.operation === "pr.create" &&
    !github(post) &&
    (post.draft ?? false) !== /^(?:WIP:|\[WIP\])/iu.test(post.title!)
  )
    return "Gitea marks a draft by a title that starts with `WIP:`, so set `draft` to match the title.";
}

const github = ({ forge }: Pick<Post, "forge">) => forge === "github.com";

type Reply = { ok: true; value: any } | { ok: false; status?: number; reason: string };
type Request = { method: "GET" | "POST" | "PATCH"; path: string; payload?: Record<string, unknown> };

const env = { ...process.env, GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1", NO_COLOR: "1" };

function call(post: Pick<Post, "forge">, { method, path, payload }: Request) {
  const [tool, ...args] = github(post)
    ? ["gh", "api", "--hostname", post.forge, "--method", method, path]
    : ["gt", "api", "--host", `https://${post.forge}`, "--method", method, `/${path}`];
  if (payload) args.push("--input", "-");
  return new Promise<Reply>((resolve) => {
    const child = spawn(tool, args, { env, stdio: ["pipe", "pipe", "pipe"], timeout: 60_000 });
    let out = "";
    let err = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    child.stderr.on("data", (chunk) => (err += chunk));
    child.stdin.on("error", () => undefined);
    child.on("error", (error) => resolve({ ok: false, status: 0, reason: error.message }));
    child.on("close", (code) => {
      if (code !== 0) {
        const status = /\bHTTP (\d{3})\b/u.exec(err)?.[1];
        return resolve({
          ok: false,
          ...(status && { status: Number(status) }),
          reason: err.trim().slice(0, 300) || `${tool} exited with ${code}`,
        });
      }
      try {
        resolve({ ok: true, value: JSON.parse(out) });
      } catch {
        resolve({ ok: false, reason: `${tool} answered without JSON` });
      }
    });
    child.stdin.end(payload && JSON.stringify(payload));
  });
}

async function read(post: Post, path: string) {
  const reply = await call(post, { method: "GET", path });
  if (!reply.ok) throw new Error(`${post.forge} ${path}: ${reply.reason}`);
  return reply.value;
}

const defined = (fields: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));
const verdicts = {
  approve: ["APPROVE", "APPROVED"],
  request_changes: ["REQUEST_CHANGES", "REQUEST_CHANGES"],
  comment: ["COMMENT", "COMMENT"],
} as const;
const reviewed = {
  approve: ["APPROVED"],
  request_changes: ["CHANGES_REQUESTED", "REQUEST_CHANGES"],
  comment: ["COMMENTED", "COMMENT"],
} as const satisfies Record<keyof typeof verdicts, readonly string[]>;

export type Sent = { readonly account: string; readonly revision?: string };
export type Prepared = Sent & {
  readonly target: string;
  readonly body: string;
  readonly request: Request;
};

function text(post: Post, facts: readonly (readonly [string, string | boolean | undefined])[]) {
  const head = facts.flatMap(([label, value]) => (value === undefined ? [] : [`${label}: ${String(value)}`]));
  const none = post.operation.endsWith(".edit") ? "Text: unchanged" : "Text: none";
  return post.body === undefined ? [...head, none].join("\n") : `${head.join("\n")}\n\n${post.body}`;
}

async function subject(post: Post): Promise<{ on?: string; base?: string; revision?: string }> {
  const { repo, number, operation } = post;
  if (number === undefined) return {};
  const issue = await read(post, `repos/${repo}/issues/${number}`);
  const pull = !!issue.pull_request;
  if (pull !== operation.startsWith("pr."))
    throw new Error(`${repo}#${number} is ${pull ? "a pull request" : "an issue"}, not what ${operation} posts to.`);
  const found = { on: `#${number} ${String(issue.title)}` };
  if (!pull) return found;
  const { head, base } = await read(post, `repos/${repo}/pulls/${number}`);
  return { ...found, base: base.ref as string, revision: head.sha as string };
}

async function branch(post: Post, name: string) {
  const [owner, ref] = name.includes(":") ? name.split(":") : [undefined, name];
  const repo = owner ? `${owner}/${post.repo.split("/")[1]}` : post.repo;
  const { commit } = await read(post, `repos/${repo}/branches/${encodeURIComponent(ref)}`);
  return (commit.sha ?? commit.id) as string;
}

async function tagged(post: Post) {
  const tag = encodeURIComponent(post.tag!);
  const found = github(post)
    ? (await read(post, `repos/${post.repo}/commits/${encodeURIComponent(`refs/tags/${post.tag}`)}`)).sha
    : (await read(post, `repos/${post.repo}/tags/${tag}`)).commit?.sha;
  if (found !== post.commit) throw new Error(`Tag ${post.tag} points to ${found}, not ${post.commit}.`);
}

function request(post: Post, revision: string | undefined): Request {
  const { repo, number, operation, title, body, head, base, draft, verdict, tag, commit, prerelease, state } = post;
  const at = `repos/${repo}`;
  switch (operation) {
    case "issue.create":
      return { method: "POST", path: `${at}/issues`, payload: { title, body } };
    case "issue.edit":
    case "pr.edit":
      return {
        method: "PATCH",
        path: `${at}/${operation === "pr.edit" ? "pulls" : "issues"}/${number}`,
        payload: defined({ title, body, state }),
      };
    case "issue.comment":
    case "pr.comment":
      return { method: "POST", path: `${at}/issues/${number}/comments`, payload: { body } };
    case "pr.create":
      return {
        method: "POST",
        path: `${at}/pulls`,
        payload: { title, body, head, base, ...(github(post) && { draft: draft ?? false }) },
      };
    case "pr.review":
      return {
        method: "POST",
        path: `${at}/pulls/${number}/reviews`,
        payload: defined({ body, event: verdicts[verdict!][github(post) ? 0 : 1], commit_id: revision }),
      };
    case "release.create":
      return {
        method: "POST",
        path: `${at}/releases`,
        payload: {
          tag_name: tag,
          target_commitish: commit,
          name: title,
          body,
          draft: draft ?? false,
          prerelease: prerelease ?? false,
        },
      };
  }
}

export async function prepare(post: Post): Promise<Prepared> {
  const { forge, repo, number, operation, title, head, base, draft, verdict, tag, commit, prerelease, state } = post;
  const [user, place] = await Promise.all([read(post, "user"), read(post, `repos/${repo}`)]);
  const account = String(user.login);
  if (String(place.full_name).toLowerCase() !== repo.toLowerCase())
    throw new Error(`${repo} is now ${place.full_name}. Name that repo.`);
  const seen = await subject(post);
  const revision = head ? await branch(post, head) : seen.revision;
  if (base) await branch(post, base);
  if (tag) await tagged(post);
  const flags = operation === "pr.create" || operation === "release.create";
  return {
    account,
    ...(revision && { revision }),
    target: `${forge}/${repo}${number === undefined ? "" : `#${number}`} ${operation}`,
    body: text(post, [
      ["As", account],
      ["Seen by", place.visibility ?? (place.private ? "private" : place.internal ? "internal" : "public")],
      ["On", seen.on],
      ["Verdict", verdict],
      ["State", state],
      ["Head", head],
      ["Base", base ?? seen.base],
      ["Revision", revision],
      ["Tag", tag],
      ["Commit", commit],
      ["Draft", flags ? (draft ?? false) : undefined],
      ["Prerelease", operation === "release.create" ? (prerelease ?? false) : undefined],
      ["Title", title],
    ]),
    request: request(post, revision),
  };
}

const same = (a: unknown, b: string) => typeof a === "string" && a.replaceAll("\r\n", "\n").trim() === b.trim();

function from({ repo, head }: Post, source: any) {
  const [owner, ref] = head!.includes(":") ? head!.split(":") : [repo.split("/")[0], head];
  return source?.ref === ref && String(source.repo?.owner?.login).toLowerCase() === owner.toLowerCase();
}

function wrote(post: Post, { account, revision }: Sent, value: any) {
  const { title, body, base, tag, state, verdict } = post;
  const author = value?.user?.login ?? value?.author?.login;
  return (
    !!value?.id &&
    (post.operation.endsWith(".edit") || author === undefined || String(author) === account) &&
    (body === undefined || same(value.body, body)) &&
    (title === undefined || same(value.title ?? value.name, title)) &&
    (tag === undefined || value.tag_name === tag) &&
    (base === undefined || (value.base?.ref === base && from(post, value.head))) &&
    (verdict === undefined ||
      (value.commit_id === revision && reviewed[verdict].some((state) => state === value.state))) &&
    (state === undefined || value.state === state)
  );
}

function listing({ operation, repo, number, forge }: Post, account: string) {
  const at = `repos/${repo}`;
  const recent = github({ forge }) ? "per_page=50" : "limit=50";
  switch (operation) {
    case "issue.create":
      return `${at}/issues?state=all&${recent}&${github({ forge }) ? "creator" : "created_by"}=${account}`;
    case "pr.create":
      return `${at}/pulls?state=all&${recent}`;
    case "issue.edit":
      return `${at}/issues/${number}`;
    case "pr.edit":
      return `${at}/pulls/${number}`;
    case "pr.review":
      return `${at}/pulls/${number}/reviews?${recent}`;
    case "release.create":
      return `${at}/releases?${recent}`;
    default:
      return `${at}/issues/${number}/comments?${recent}&since=${new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString()}`;
  }
}

export async function found(post: Post, sent: Sent): Promise<string | undefined> {
  const rows = [await read(post, listing(post, sent.account))].flat();
  const match = rows.find((row) => wrote(post, sent, row));
  return match && String(match.html_url ?? `#${match.number ?? match.id}`);
}

export type Outcome =
  | { readonly state: "done"; readonly note: string }
  | { readonly state: "failed" | "unknown"; readonly note: string };

export async function confirm(post: Post, sent: Sent): Promise<Outcome> {
  const url = await found(post, sent).catch(() => undefined);
  if (url) return { state: "done", note: url };
  return { state: "unknown", note: `It may be on ${post.forge}. Check there before offering it again.` };
}

export async function fresh(post: Post, approved: Pick<Prepared, "target" | "body">) {
  const now = await prepare(post).catch((error: Error) => error.message);
  if (typeof now === "string") return { problem: now };
  const { target, body } = now;
  if (!isDeepStrictEqual({ target, body }, { target: approved.target, body: approved.body }))
    return { problem: "It changed on the forge after you saw it." };
  return { now };
}

export async function send(post: Post, prepared: Prepared): Promise<Outcome> {
  const reply = await call(post, prepared.request);
  if (reply.ok && wrote(post, prepared, reply.value))
    return { state: "done", note: String(reply.value.html_url ?? `#${reply.value.number ?? reply.value.id}`) };
  if (!reply.ok && (reply.status === 0 || (reply.status !== undefined && reply.status >= 400 && reply.status < 500)))
    return { state: "failed", note: reply.reason };
  return confirm(post, prepared);
}
