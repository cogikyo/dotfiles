import type { Plugin } from "@opencode/plugin/effect";
import { type Effect, Option, Schema } from "effect";
import { locate } from "../guard/push.ts";
import { goable, Item, most, oversized } from "../publish/item.ts";
import { destination } from "../publish/offer.ts";
import { misshapen, Post, prepare } from "../publish/post.ts";
import { sensitive } from "../publish/sensitive.ts";
import { status } from "../sessions/snooze/ledger.ts";
import { ancestors, conditional, parse, shipped, ships, topic, type Line, type Step } from "./parse.ts";
import { checks, ready, wording, type Flow } from "./state.ts";
import type { Words } from "./yes.ts";

const Entry = Schema.Struct({
  ...Item.fields,
  kind: Schema.Literals(ships),
  step: Schema.Int,
  at: Schema.Int,
  before: Schema.String,
  spent: Schema.optionalKey(Schema.String),
});
type Entry = typeof Entry.Type;

const Ship = Schema.Struct({
  form: Schema.String,
  started: Schema.Boolean,
  chosen: Schema.optionalKey(Schema.Array(Schema.String)),
  selection: Schema.optionalKey(
    Schema.Struct({ choice: Schema.NonEmptyString, answeredAt: Schema.Int, edits: Schema.optionalKey(Schema.String) }),
  ),
  pick: Schema.optionalKey(Schema.Struct({ at: Schema.Int, message: Schema.optionalKey(Schema.String) })),
  items: Schema.Array(Entry),
});
export type Ship = typeof Ship.Type;

const decode = Schema.decodeUnknownOption(Ship, { onExcessProperty: "error" });
const key = (root: string) => `ship/${root}`;
const hash = (value: unknown) => new Bun.CryptoHasher("sha256").update(JSON.stringify(value)).digest("hex");

function histories(steps: readonly Step[], limits: boolean) {
  const found = new Map<number, string>();
  const history = (n: number): string =>
    found.getOrInsertComputed(n, () => {
      const step = steps.find((one) => one.n === n)!;
      const { after, repair } = step;
      const past = (numbers: readonly number[]) => numbers.map(history).toSorted();
      return hash([wording(step), past(after), repair ? [past(repair.to), ...(limits ? [repair.max] : [])] : null]);
    });
  return new Map(steps.map(({ n }) => [n, history(n)]));
}

type Offered = Pick<Item, "target" | "body" | "ask">;
const line = (text: string) => {
  let kept = "";
  for (const char of text.replaceAll(/\p{Cc}/gu, " ")) {
    if (Buffer.byteLength(kept + char) > 200) break;
    kept += char;
  }
  return kept;
};
const wild = (text: string) => {
  if (/[*?[\]]/u.test(text)) throw new Error("name one exact destination, without wildcards");
};

async function push(text: string, signal: AbortSignal): Promise<Offered> {
  const [, word, repo, remote, branch, force] = /^(?:(go|ask) )?(~?\/\S*) (\S+) (\S+)( force)?$/u.exec(text) ?? [];
  if (!repo) throw new Error("write it as `push: [go|ask] <repo path> <remote> <branch>[ force]`");
  wild(branch);
  const { dir, endpoint, ref } = await locate({ repo, remote, branch }, signal);
  return {
    target: `${endpoint} ${ref}`,
    body: force ? "" : `${dir} ${remote} ${branch}`,
    ask: word !== "go" || !!force || (await sensitive(dir, endpoint)),
  };
}

const foreign = (repo: string, signal: AbortSignal) =>
  locate({ repo, remote: "origin", branch: "master" }, signal).then(
    ({ dir, endpoint }) => sensitive(dir, endpoint),
    () => true,
  );

async function deploy(text: string, step: Step, signal: AbortSignal): Promise<Offered> {
  const [, word, target] = /^(?:(go|ask) )?(.+)$/u.exec(text)!;
  const [, repo] = /^\S+ (~?\/\S+) \S.*$/u.exec(target) ?? [];
  if (target !== destination && !repo)
    throw new Error(`write it as \`deploy: [go|ask] <action> <repo path> <environment>\` or \`${destination}\``);
  wild(target);
  const ask = word !== "go" || (!!repo && (await foreign(repo, signal)));
  return { target, body: topic(step.headline), ask };
}

const posted = Schema.decodeUnknownOption(Schema.fromJsonString(Post), { onExcessProperty: "error" });

async function post(text: string): Promise<Offered> {
  if (!text.startsWith("{")) return { target: line(text), body: "", ask: true };
  const effect = Option.getOrUndefined(posted(text));
  const problem = effect ? misshapen(effect) : "write it as one line of JSON with the fields a `publish` post takes";
  if (!effect || problem) throw new Error(problem);
  const { forge, repo, number, operation } = effect;
  const named = `${forge}/${repo}${number === undefined ? "" : `#${number}`} ${operation}`;
  return prepare(effect).then(
    ({ target, body }) => ({ target, body, ask: true }),
    () => ({ target: named, body: "", ask: true }),
  );
}

const offered = (step: Step, { kind, text }: Line, signal: AbortSignal) =>
  kind === "push" ? push(text, signal) : kind === "deploy" ? deploy(text, step, signal) : post(text);

export async function resolve(source: string, signal = AbortSignal.timeout(90_000)): Promise<Entry[]> {
  const { steps } = parse(source);
  const limited = histories(steps, true);
  const unlimited = histories(steps, false);
  const lines = steps.flatMap((step) =>
    step.details.flatMap((detail, at) => (shipped(detail) ? [{ step, detail, at }] : [])),
  );
  if (lines.length > most) throw new Error(`A plan lists at most ${most} pushes, deploys and posts.`);
  const entries = await Promise.all(
    lines.map(async ({ step, detail, at }, index) => {
      const found = await Promise.resolve()
        .then(() => offered(step, detail, signal))
        .catch((error: Error) => {
          throw new Error(`Step ${step.n} \`${detail.kind}\`: ${error.message}.`);
        });
      const before = (detail.kind === "push" ? unlimited : limited).get(step.n)!;
      return { id: `i${index + 1}`, kind: detail.kind, ...found, step: step.n, at, before };
    }),
  );
  const large = oversized(entries);
  if (large) throw new Error(`Not offered: ${large}`);
  return entries;
}

export const plain = (entries: readonly Entry[]): Item[] =>
  entries.map(({ id, kind, target, body, ask }) => ({ id, kind, target, body, ask }));

function keep({ items, ...ship }: Ship, flow: Flow): Ship {
  const { steps } = parse(flow.source);
  const upstream = ancestors(steps);
  const limited = histories(steps, true);
  const unlimited = histories(steps, false);
  const waived = steps.filter((step) => flow.marks[step.n] === "skipped" && (checks(step) || !conditional(step)));
  return {
    ...ship,
    items: items.flatMap((item) => {
      const before = item.kind === "push" ? unlimited : limited;
      const step = steps.find(({ n }) => [before.get(n), limited.get(n)].includes(item.before));
      if (!step || waived.some(({ n }) => upstream.get(step.n)!.has(n))) return [];
      return [{ ...item, step: step.n, before: before.get(step.n)! }];
    }),
  };
}

const covers = (item: Entry, wanted: Item) =>
  item.kind === wanted.kind && item.target === wanted.target && (item.kind !== "post" || item.body === wanted.body);
const usable = (flow: Flow, item: Entry, wanted: Item) => covers(item, wanted) && ready(flow).includes(item.step);
const picked = ({ items, chosen = [], ...ship }: Ship): Ship => ({
  ...ship,
  chosen,
  items: items.filter((item) => chosen.includes(item.id) && goable(item)),
});

export function vault({ storage }: Pick<Plugin.Context, "storage">, promise: typeof Effect.runPromise, file: string) {
  const read = async (root: string) => Option.getOrUndefined(decode(await promise(storage.get(key(root)))));
  const save = (root: string, ship: Ship) =>
    ship.items.length ? promise(storage.set(key(root), structuredClone(ship))) : promise(storage.remove(key(root)));

  const pending = async (root: string, form: string) => {
    const ship = await read(root);
    if (ship?.form !== form || ship.started || !ship.items.length) throw new Error("Workflow ship offer changed.");
    return ship;
  };

  const live = async (root: string, flow: Flow | undefined) => {
    const ship = await read(root);
    return flow && ship?.started && ship.form === flow.approval ? keep(picked(ship), flow) : undefined;
  };
  const available = async (root: string, flow: Flow | undefined) => {
    const ship = await live(root, flow);
    if (!ship) return;
    const { expired, held } = status(file, root, ship.form, ship.pick);
    return expired || held ? { ...ship, items: ship.items.filter((row) => row.spent) } : ship;
  };

  return {
    read,
    remove: (root: string) => promise(storage.remove(key(root))),
    offer: (root: string, form: string, items: readonly Entry[]) => save(root, { form, started: false, items }),
    choose: async (
      root: string,
      form: string,
      chosen: readonly string[],
      at: number,
      selection?: Ship["selection"],
    ) => {
      const ship = await pending(root, form);
      const dated = !ship.pick && chosen.length && status(file, root).generation;
      await save(root, { ...ship, chosen, ...(selection && { selection }), ...(dated && { pick: { at } }) });
    },
    start: async (root: string, form: string, chosen: readonly string[], source?: string | Words) => {
      const ship = await pending(root, form);
      let { items, pick } = ship;
      if (typeof source === "string") {
        const { steps } = parse(source);
        const limited = histories(steps, true);
        const unlimited = histories(steps, false);
        items = items.map((item) => {
          if (!chosen.includes(item.id)) return item;
          const before = (item.kind === "push" ? unlimited : limited).get(item.step);
          if (!before) throw new Error(`Step ${item.step} no longer holds its Go item.`);
          return { ...item, before };
        });
      } else if (source && chosen.length && status(file, root).generation) {
        pick = { at: source.at, message: source.id };
      }
      await save(root, { ...ship, started: true, chosen, items, ...(pick && { pick }) });
      return pick;
    },
    rewind: async (root: string, form: string) => {
      const ship = await read(root);
      if (ship?.form === form) await save(root, { ...ship, started: false });
    },
    settle: async (root: string, flow: Flow | undefined) => {
      const ship = await read(root);
      if (!ship || (!ship.started && flow)) return;
      await save(root, (await live(root, flow)) ?? { ...ship, items: [] });
    },
    goes: async (root: string, flow: Flow | undefined) =>
      (await available(root, flow))?.items.map(({ step, at, spent }) => ({ step, at, spent: !!spent })) ?? [],
    go: async (root: string, flow: Flow) =>
      (await available(root, flow))?.items.flatMap(({ step, kind, target, spent }) =>
        spent ? [] : [`step ${step} ${kind} ${target}`],
      ) ?? [],
    match: async (root: string, flow: Flow | undefined, wanted: readonly Item[]) => {
      const ship = await available(root, flow);
      const used = new Set<string>();
      const found = wanted.flatMap((want) => {
        const item = ship?.items.find((item) => !item.spent && !used.has(item.id) && usable(flow!, item, want));
        if (!item) return [];
        used.add(item.id);
        return [`${ship!.form}:${item.id}`];
      });
      return found.length === wanted.length ? found : [];
    },
    retire: async (root: string, flow: Flow | undefined, by: string, settled: readonly Item[]) => {
      const ship = await live(root, flow);
      if (!ship || ship.items.some((row) => row.spent === by)) return;
      const spent = new Set<Entry>();
      for (const item of settled) {
        const left = ship.items.filter((row) => !row.spent && !spent.has(row) && covers(row, item));
        const used = left.find((row) => usable(flow!, row, item)) ?? left[0];
        if (used) spent.add(used);
      }
      if (spent.size)
        await save(root, { ...ship, items: ship.items.map((row) => (spent.has(row) ? { ...row, spent: by } : row)) });
    },
    spend: async (root: string, flow: Flow | undefined, go: string, wanted: Item, by: string) => {
      const ship = await live(root, flow);
      const item = ship?.items.find(({ id }) => `${ship.form}:${id}` === go);
      if (!ship || !item || (item.spent && item.spent !== by) || !usable(flow!, item, wanted))
        return "The plan no longer approves this. Offer it again for the user to approve.";
      await save(root, { ...ship, items: ship.items.map((row) => (row === item ? { ...row, spent: by } : row)) });
    },
  };
}
export type Vault = ReturnType<typeof vault>;
