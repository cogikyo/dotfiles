import { Schema } from "effect";
import { isDeepStrictEqual } from "node:util";

export const kinds = ["push", "deploy", "post", "buy"] as const;
export type Type = (typeof kinds)[number];
export const most = 8;

const ItemID = Schema.String.check(Schema.isPattern(/^i[1-8]$/));

export const Item = Schema.Struct({
  id: ItemID,
  kind: Schema.Literals(kinds),
  target: Schema.String,
  body: Schema.String,
  ask: Schema.Boolean,
});
export type Item = typeof Item.Type;

export const Items = Schema.Array(Item).check(
  Schema.isMinLength(1),
  Schema.isMaxLength(most),
  Schema.makeFilter((items) => items.every(({ id }, index) => id === `i${index + 1}`) || "items are numbered in order"),
  Schema.makeFilter((items) => items.every(({ kind, ask }) => kind !== "buy" || (ask && items.length === 1))),
);

export type Bound = { readonly form: string; readonly root: string; readonly items: readonly Item[] };

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (typeof value === "object" && value !== null)
    return `{${Object.entries(value)
      .toSorted(([a], [b]) => (a < b ? -1 : 1))
      .map(([key, member]) => `${JSON.stringify(key)}:${canonical(member)}`)
      .join(",")}}`;
  if (typeof value === "string" && !value.isWellFormed()) throw new Error("An offer needs well-formed text.");
  return JSON.stringify(value);
}

export function digest({ form, root, items }: Bound) {
  const rows = items.map(({ id, kind, target, body, ask }) => ({ id, kind, target, body, ask }));
  return new Bun.CryptoHasher("sha256").update(canonical({ form, items: rows, root, v: 2 })).digest("hex");
}

export const yes = (mark: string, id: string) => `ok:${mark}:${id}`;

export function picked(bound: Bound, value: unknown) {
  if (!Array.isArray(value)) return;
  if (value.length === 1 && value[0] === "hold") return [];
  const mark = digest(bound);
  const ids = bound.items.map(({ id }) => id).filter((id) => value.includes(yes(mark, id)));
  const same = value.length === ids.length && ids.every((id, index) => value[index] === yes(mark, id));
  return ids.length && same ? ids : undefined;
}

export const caps = { target: 200, body: 16 * 1024, offer: 64 * 1024 };
export const unseen = /([\p{Cf}\p{Default_Ignorable_Code_Point}\u2800\ufffc\u{1d159}]|(?![ \n\t])\p{White_Space})/u;
export const code = (char: string) => `U+${char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}`;
const bytes = (text: string) => Buffer.byteLength(text);

export function oversized(items: readonly Item[]) {
  for (const { id, kind, target, body } of items) {
    if (/\p{Cc}/u.test(target) || /(?![\n\t])\p{Cc}/u.test(body))
      return `${id}, a ${kind} to ${JSON.stringify(target)}, holds a control character, so his phone can't show it.`;
    if (bytes(target) > caps.target)
      return `${id}'s destination ${JSON.stringify(target)} is ${bytes(target)} bytes, over the ${caps.target} his phone can show.`;
    if (bytes(body) > caps.body)
      return `${id}, a ${kind} to ${target}, is ${bytes(body)} bytes with its details, over the ${caps.body} his phone can show. Shorten it.`;
  }
  const size = items.reduce((sum, { target, body }) => sum + bytes(target) + bytes(body), 0);
  if (size > caps.offer)
    return `the set is ${size} bytes, over the ${caps.offer} his phone can show. Split it into smaller sets.`;
}

const isItems = Schema.is(Items);

export function offered(form: { readonly metadata?: Readonly<Record<string, unknown>> } | undefined) {
  const { kind, offer, items } = form?.metadata ?? {};
  if (offer !== 2 || !isItems(items)) return;
  if (kind === "publish" || (kind === "workflow" && items[0].kind !== "buy")) return items;
}

export const goable = ({ kind, body }: Item) => kind !== "buy" && body.trim() !== "";

export const send = (text: string) => /^just send it[.!]?$/iu.test(text.trim());

export type Prompt = {
  readonly text: string;
  readonly files?: readonly unknown[];
  readonly agents?: readonly unknown[];
  readonly skills?: readonly unknown[];
};

export function sends(bound: Bound, { text, files, agents, skills }: Prompt, post: unknown) {
  if (!send(text) || files?.length || agents?.length || skills?.length) return false;
  if (bound.items.length !== 1 || bound.items[0].kind !== "post") return false;
  return isDeepStrictEqual(post, { form: bound.form, digest: digest(bound) });
}
