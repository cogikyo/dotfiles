import { parse } from "@babel/parser";
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import rules from "./rules.json";
import { digestLimit, traces } from "./timeline.ts";

const published = { version: 1, hash: "06850b6350698d15faff395ffedd64ab5d605e53e8829bca593ec4400c150a16" } as const;
const digest = "cfefc600a2f833d2731bd562ddb13ff1e476a1817876d06c4337997eb2e5f6b0";
const guidance =
  "Review Commons hiding rules. If visibility did not change, update only digest in commons/rules.test.ts and leave commons/rules.json unchanged (no bundle release needed). For a real visibility change, set commons/rules.json hash (which identifies rules.version) to the new measured digest and update the pin here. Never reuse a version for different rules; if the change can hide more, raise version even on rollback. Tell GANGLIA BRIDGE, install on costello and check Lab before landing in dotfiles.";

const pick = (...groups: string[]) => groups.join(" ").split(" ");
const whole = pick(
  "commons/activity.ts commons/counts.ts commons/extras.ts commons/job.ts commons/records.ts",
  "commons/rpc.ts commons/snapshot.ts commons/topics.ts mail/field.ts",
);
const mixed: Record<string, readonly string[]> = {
  "agy/cli.ts": pick("profile"),
  "commons/controls.ts": pick("subscriptions effects audit feedback"),
  "commons/events.ts": pick(
    "Tagline Headline Distinct Reason notice paired fields ID Seq draft Levels What reaction Vote subscription Rank",
    "base event events Stored How participant joins participates membership path written pulse",
    "logged warn parsed named sources known valid decode unpack read active dependsOn inspect",
  ),
  "commons/policy.ts": pick(
    "secret clean Name text line label Space Kind shown display readable run discovery orphan outside",
    "revision ordinary checked area checkout checkedSpace classify GitName fields Repo Scope",
  ),
  "commons/store.ts": pick("day recent"),
  "commons/timeline.ts": pick("Version Form digestLimit Notice decode metadata messages handed marker receipts"),
  "focus/rpc.ts": pick("MAX_ROOT_IDS RootID At"),
  "guard/paths.ts": pick(
    "home brain kept firefox stores opencodeDatabase opencodeDatabaseFiles opencodeSecret claudeStores fixed system maxLinks",
    "absent secrets canonical located within forms fence hides screen refusal sweep expand confine trace",
  ),
  "guard/policy.ts": pick("attended plain text sensitive personal"),
  "guard/release.ts": pick("root run env exec"),
  "mail/mail.ts": pick("flat"),
  "mail/rpc.ts": pick("caps"),
  "mail/store.ts": pick("mailbox opened"),
  "question/rpc.ts": pick("Prose Line"),
  "retitle/case.ts": pick("MAX_CHARS"),
  "sessions/inventory.ts": pick("decode links kin screen"),
  "sessions/park-detail.ts": pick("plain prose"),
  "sessions/park.ts": pick(
    "Manual Wait alarm Time Soak Usage Blocking Blocked Qa Check Dependency Review Work Personal Backburner Wake Park valid parked",
  ),
  "sessions/query.ts": pick("flagged below conceal"),
  "sessions/roles.ts": pick("Scope binding Assignment Named kind maintainer decode recover"),
  "sessions/tags.ts": pick("states flags pattern read tag"),
};

type Statement = ReturnType<typeof parse>["program"]["body"][number];
type Decl = { node: Statement; text: string; init?: unknown };
type Ctx = { tainted: Set<string>; safe: Set<string>; imports: Map<string, string> };
const skip = new Set(pick("loc start end extra leadingComments trailingComments innerComments"));
const typeSkip = new Set(pick("typeAnnotation typeParameters returnType"));
const typeOnly = new Set(pick("TSTypeAliasDeclaration TSInterfaceDeclaration TSDeclareFunction EmptyStatement"));
const schemaMethods = new Set(pick("pipe check annotate"));
const isObj = (v: unknown): v is Record<string, unknown> => Boolean(v && typeof v === "object");
const typeOf = (v: unknown) => (isObj(v) && typeof v.type === "string" ? v.type : "");
const idName = (v: unknown) => (isObj(v) && v.type === "Identifier" && typeof v.name === "string" ? v.name : "");
const nameOf = (n: { type: "Identifier"; name: string } | { type: "StringLiteral"; value: string }) =>
  n.type === "Identifier" ? n.name : n.value;
const slice = (src: string, n: { start?: number | null; end?: number | null }) =>
  n.start != null && n.end != null ? src.slice(n.start, n.end) : "";
const isTypeOnly = (n: Statement) =>
  typeOnly.has(n.type) ||
  ("declare" in n && Boolean(n.declare)) ||
  (n.type === "TSImportEqualsDeclaration" && n.importKind === "type");
const unwrap = (n: unknown): unknown =>
  isObj(n) && /^TS(?:As|Satisfies|NonNull|TypeAssertion)|^ParenthesizedExpression$/u.test(typeOf(n))
    ? unwrap(n.expression)
    : n;
const isCallable = (n: unknown) => typeOf(n).endsWith("FunctionExpression");

function skipKey(type: string, key: string, node: Record<string, unknown>) {
  if (skip.has(key)) return true;
  if (key === "property" && type.endsWith("MemberExpression") && !node.computed) return true;
  return key === "key" && type === "ObjectProperty" && !node.computed && !node.shorthand;
}

function collectIds(value: unknown, out: Set<string>) {
  if (!isObj(value)) return;
  if (Array.isArray(value)) return value.forEach((item) => collectIds(item, out));
  const type = typeOf(value);
  if (type === "Identifier" && typeof value.name === "string") out.add(value.name);
  for (const [key, child] of Object.entries(value)) if (!skipKey(type, key, value)) collectIds(child, out);
}

const idsOf = (node: unknown) => {
  const out = new Set<string>();
  collectIds(node, out);
  return out;
};

const isMember = (v: unknown): v is Record<string, unknown> => isObj(v) && typeOf(v).endsWith("MemberExpression");
const isSchemaMethod = (c: unknown, imports: Map<string, string>) =>
  imports.get("Schema") === "effect#Schema" && isMember(c) && !c.computed && schemaMethods.has(idName(c.property));

function isPureCall(node: Record<string, unknown>, imports: Map<string, string>) {
  const c = node.callee;
  if (idName(c) === "join") return imports.get("join") === "node:path#join";
  if (!isMember(c) || c.computed) return false;
  if (isSchemaMethod(c, imports)) return true;
  const o = idName(c.object);
  if (o === "Schema") return imports.get("Schema") === "effect#Schema";
  const pathImport = imports.get("path");
  return (
    o === "path" &&
    idName(c.property) === "join" &&
    (pathImport === "node:path#default" || pathImport === "node:path#*")
  );
}

function taintedRef(value: unknown, tainted: Set<string>, imports: Map<string, string>): boolean {
  if (!isObj(value)) return false;
  if (Array.isArray(value)) return value.some((item) => taintedRef(item, tainted, imports));
  const type = typeOf(value);
  if (type === "Identifier") return tainted.has(idName(value));
  if (type === "TemplateLiteral" || isCallable(value)) return false;
  if (type.endsWith("CallExpression") && isPureCall(value, imports)) return false;
  if (type.startsWith("TS")) return "expression" in value && taintedRef(value.expression, tainted, imports);
  const call = type.endsWith("CallExpression");
  return Object.entries(value).some(
    ([k, v]) =>
      !skipKey(type, k, value) && !typeSkip.has(k) && !(call && k === "callee") && taintedRef(v, tainted, imports),
  );
}

function callMutates(node: Record<string, unknown>, ctx: Ctx) {
  const c = node.callee;
  if (node.type !== "NewExpression") {
    if (isMember(c) && !isSchemaMethod(c, ctx.imports) && taintedRef(c.object, ctx.tainted, ctx.imports)) return true;
    if (isPureCall(node, ctx.imports) || ctx.safe.has(idName(c))) return false;
  }
  return Array.isArray(node.arguments) && node.arguments.some((a) => taintedRef(a, ctx.tainted, ctx.imports));
}

function mutates(value: unknown, ctx: Ctx): boolean {
  if (!isObj(value)) return false;
  if (Array.isArray(value)) return value.some((item) => mutates(item, ctx));
  const type = typeOf(value);
  if (type.startsWith("TS")) return "expression" in value && mutates(value.expression, ctx);
  if (type === "AssignmentExpression" && taintedRef(value.left, ctx.tainted, ctx.imports)) return true;
  if (
    (type === "UpdateExpression" || (type === "UnaryExpression" && value.operator === "delete")) &&
    taintedRef(value.argument, ctx.tainted, ctx.imports)
  )
    return true;
  if ((type.endsWith("CallExpression") || type === "NewExpression") && callMutates(value, ctx)) return true;
  return Object.entries(value).some(([k, v]) => !skipKey(type, k, value) && !typeSkip.has(k) && mutates(v, ctx));
}

function bindingNames(node: unknown): string[] {
  if (!isObj(node)) return [];
  if (node.type === "Identifier" && typeof node.name === "string") return [node.name];
  if (node.type === "RestElement" || node.type === "AssignmentPattern")
    return bindingNames(node.type === "RestElement" ? node.argument : node.left);
  const list = node.type === "ObjectPattern" ? node.properties : node.type === "ArrayPattern" ? node.elements : null;
  return Array.isArray(list)
    ? list.flatMap((x) => bindingNames(isObj(x) && x.type === "ObjectProperty" ? x.value : x))
    : [];
}

function collectImports(stmt: Extract<Statement, { type: "ImportDeclaration" }>, imports: Map<string, string>) {
  if (stmt.importKind === "type") return false;
  for (const s of stmt.specifiers) {
    if (s.type === "ImportSpecifier" && s.importKind === "type") continue;
    const from =
      s.type === "ImportSpecifier" ? nameOf(s.imported) : s.type === "ImportDefaultSpecifier" ? "default" : "*";
    imports.set(s.local.name, `${stmt.source.value}#${from}`);
  }
  return !stmt.specifiers.length;
}

function exportsOf(stmt: Extract<Statement, { type: "ExportNamedDeclaration" }>, want: Set<string>) {
  if (stmt.exportKind === "type") return [];
  const from = stmt.source?.value;
  return stmt.specifiers.flatMap((s) => {
    if (s.type === "ExportSpecifier" && s.exportKind === "type") return [];
    const exported = nameOf(s.exported);
    const local = s.type === "ExportNamespaceSpecifier" ? "*" : s.type === "ExportSpecifier" ? nameOf(s.local) : "";
    return want.has(exported) && local && (from || local !== exported)
      ? [`export:${exported}=${from ? `${from}#${local}` : local}`]
      : [];
  });
}

function grow(set: Set<string>, next: () => string[]) {
  for (let added = true; added;) {
    added = false;
    for (const name of next()) if (!set.has(name)) added = Boolean(set.add(name));
  }
}

function callableBody(e: Decl) {
  if (e.node.type === "FunctionDeclaration" || e.node.type === "ClassDeclaration") return e.node.body;
  const init = unwrap(e.init);
  return isCallable(init) || typeOf(init) === "ClassExpression" ? init : null;
}

function staticParts(body: unknown): unknown[] {
  if (!isObj(body) || !Array.isArray(body.body)) return [];
  return body.body.flatMap<unknown>((m) => {
    if (!isObj(m)) return [];
    if (m.type === "StaticBlock") return [m.body];
    return m.type === "ClassProperty" && m.static && m.value && !isCallable(unwrap(m.value)) ? [m.value] : [];
  });
}

function eagerParts(e: Decl): unknown[] {
  if (e.node.type === "ClassDeclaration") return staticParts(e.node.body);
  const init = unwrap(e.init);
  if (!init || isCallable(init)) return [];
  return isObj(init) && init.type === "ClassExpression" ? staticParts(init.body) : [init];
}

function safeLocals(decls: Map<string, Decl>, tainted: Set<string>, imports: Map<string, string>) {
  const safe = new Set<string>();
  const none = new Set<string>();
  for (const [name, e] of decls) {
    const init = unwrap(e.init);
    if (!isObj(init) || !isCallable(init)) continue;
    const body = unwrap(init.body);
    if (!isObj(body) || !typeOf(body).endsWith("CallExpression") || !isPureCall(body, imports)) continue;
    const params = new Set(Array.isArray(init.params) ? init.params.flatMap(bindingNames) : []);
    if (!mutates(body, { tainted: params, safe: none, imports }) && !mutates(body, { tainted, safe: none, imports }))
      safe.add(name);
  }
  return safe;
}

function collectInitEffects(
  decls: Map<string, Decl>,
  want: Set<string>,
  imports: Map<string, string>,
  effects: Statement[],
) {
  const tainted = new Set(want);
  grow(tainted, () =>
    [...decls].flatMap(([k, e]) => (eagerParts(e).some((p) => taintedRef(p, tainted, imports)) ? [k] : [])),
  );
  const ctx: Ctx = { tainted, safe: safeLocals(decls, tainted, imports), imports };
  const mutators = new Set<string>();
  const hits = (node: unknown) => mutates(node, ctx) || [...idsOf(node)].some((id) => mutators.has(id));
  grow(mutators, () =>
    [...decls].flatMap(([k, e]) => {
      const b = !want.has(k) && callableBody(e);
      return b && hits(b) ? [k] : [];
    }),
  );
  const seen = new Set<Statement>(effects);
  const push = (st: Statement) => {
    if (!seen.has(st)) {
      seen.add(st);
      effects.push(st);
    }
  };
  for (const [name, e] of decls) if (!want.has(name) && eagerParts(e).some(hits)) push(e.node);
  for (let i = 0; i < effects.length; i++)
    for (const id of idsOf(effects[i])) if (mutators.has(id)) push(decls.get(id)!.node);
}

function hashMixed(hash: Bun.CryptoHasher, file: string, src: string, selected: readonly string[]) {
  const want = new Set(selected);
  const imports = new Map<string, string>();
  const decls = new Map<string, Decl>();
  const exports: string[] = [];
  const effects: Statement[] = [];
  const record = (name: string, node: Statement, text: string, init?: unknown) => {
    if (decls.has(name)) throw new Error(`Duplicate declaration ${file}#${name}`);
    decls.set(name, { node, text, init });
  };
  const collectDecl = (stmt: Statement) => {
    if (stmt.type === "ExportNamedDeclaration" && stmt.exportKind === "type") return;
    const node = stmt.type === "ExportNamedDeclaration" && stmt.declaration ? stmt.declaration : stmt;
    if (isTypeOnly(node)) return;
    const text = slice(src, node);
    if (node.type === "VariableDeclaration") {
      const entries = node.declarations.flatMap((d) => bindingNames(d.id).map((name) => [name, d.init] as const));
      if (!entries.length) return void effects.push(stmt);
      for (const [name, init] of entries) record(name, node, text, init);
      return;
    }
    if (/^(?:Function|Class|TSEnum)Declaration$/u.test(node.type) && "id" in node && node.id)
      return record(nameOf(node.id), node, text);
    effects.push(stmt);
  };
  const scan = (stmt: Statement) => {
    if (stmt.type === "ImportDeclaration") return void (collectImports(stmt, imports) && effects.push(stmt));
    if (stmt.type === "ExportAllDeclaration")
      return void (stmt.exportKind !== "type" && exports.push(`export:*=${stmt.source.value}`));
    if (stmt.type === "ExportNamedDeclaration" && !stmt.declaration) return void exports.push(...exportsOf(stmt, want));
    if (stmt.type !== "ExportDefaultDeclaration") return collectDecl(stmt);
    if (want.has("default")) return record("default", stmt, slice(src, stmt), stmt.declaration);
    if (!/^(?:Function|Class)Declaration$/u.test(stmt.declaration.type)) effects.push(stmt);
  };
  for (const stmt of parse(src, { sourceType: "module", plugins: ["typescript"] }).program.body) scan(stmt);
  collectInitEffects(decls, want, imports, effects);
  const used = new Set<string>();
  const picked = selected.map((name) => {
    const entry = decls.get(name);
    if (!entry) throw new Error(`Missing declaration ${file}#${name}`);
    collectIds(entry.node, used);
    return [name, entry.text] as const;
  });
  for (const stmt of effects) collectIds(stmt, used);
  for (const local of [...imports.keys()].filter((name) => used.has(name)).toSorted())
    hash.update(`import:${local}=${imports.get(local)}`).update("\0");
  for (const [name, text] of picked) hash.update(`decl:${name}`).update("\0").update(text).update("\0");
  for (const item of exports.toSorted()) hash.update(item).update("\0");
  for (const stmt of effects) hash.update("effect").update("\0").update(slice(src, stmt)).update("\0");
}

function measure() {
  const hash = new Bun.CryptoHasher("sha256");
  for (const file of [...whole, ...Object.keys(mixed)].toSorted()) {
    const src = readFileSync(path.join(import.meta.dir, "..", file), "utf8");
    hash.update(file).update("\0");
    if (Object.hasOwn(mixed, file)) hashMixed(hash, file, src, mixed[file]);
    else hash.update(src).update("\0");
  }
  return hash.digest("hex");
}

const part = (topic: string, note = 1, post = 0, join = 1) => ({ topic, note, post, join, member: 0 });

test("published Commons rules pin and narrowed privacy digest match reviewed baseline", () => {
  expect(Number.isSafeInteger(rules.version) && rules.version >= 1).toBe(true);
  expect(rules.hash).toMatch(/^[a-f0-9]{64}$/u);
  expect({ version: rules.version, hash: rules.hash }, guidance).toEqual(published);
  expect(measure(), guidance).toBe(digest);
});

test("timeline traces filter by space, session, form, topic, digest limit, range and reply status", () => {
  using host = new Database(":memory:");
  host.exec("CREATE TABLE session_message(id,session_id,type,seq,time_created,data)");
  let seq = 0;
  const add = (session: string, type: string, data: unknown) => {
    const raw = typeof data === "string" ? data : JSON.stringify(data);
    host.run("INSERT INTO session_message VALUES(?,?,?,?,?,?)", [`msg_${++seq}`, session, type, seq, seq * 1000, raw]);
    return seq;
  };
  const notice = (session: string, extra: object) =>
    add(session, "synthetic", {
      metadata: { source: "commons", space: "personal", session, form: "note", ...part("release"), ...extra },
    });
  const after = notice("ses_alice", part("release", 0));
  const direct = notice("ses_alice", part("release", 1, 0, 2));
  add("ses_alice", "assistant", { time: { completed: 5000 }, error: { type: "aborted" } });
  add("ses_alice", "assistant", { time: { completed: 6000 } });
  const hit = notice("ses_carol", { form: "digest", ...part("other"), more: [part("s"), part("release", 3, 30, 4)] });
  add("ses_carol", "assistant", { time: { completed: 9000 }, error: { type: "aborted" } });
  const over = Array.from({ length: digestLimit - 1 }, (_, i) => part(`s${i}`));
  notice("ses_alice", { form: "digest", ...part("other"), more: [...over, part("release", 4)] });
  for (const extra of [{ space: "work" }, { session: "ses_bob" }, { form: "alert" }, { source: "mail" }, part("other")])
    notice("ses_alice", extra);
  add("ses_alice", "synthetic", 'not json "commons"');
  notice("ses_hidden", {});
  const bound = notice("ses_alice", { form: "line", ...part("release", 2, 20, 3) });
  add("ses_alice", "assistant", { time: { completed: 12000 } });
  notice("ses_alice", part("release", 9, 90, 9));
  const got = [...traces(host, "personal", "release", ["ses_alice", "ses_carol"], [after, bound])]
    .map(({ id, session, form, seen, item: { note, post, join } }) => ({ id, session, form, seen, note, post, join }))
    .toSorted((a, b) => a.note - b.note);
  expect(got).toEqual([
    { id: `msg_${direct}`, session: "ses_alice", form: "note", seen: 6000, note: 1, post: 0, join: 2 },
    { id: `msg_${bound}`, session: "ses_alice", form: "line", seen: 12000, note: 2, post: 20, join: 3 },
    { id: `msg_${hit}`, session: "ses_carol", form: "digest", seen: null, note: 3, post: 30, join: 4 },
  ]);
});
