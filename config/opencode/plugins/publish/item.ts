import { Schema } from "effect";

export const kinds = ["push", "deploy", "post"] as const;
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

const isItems = Schema.is(Items);

export function offered(form: { readonly metadata?: Readonly<Record<string, unknown>> } | undefined) {
  const { kind, offer, items } = form?.metadata ?? {};
  return (kind === "publish" || kind === "workflow") && offer === 2 && isItems(items) ? items : undefined;
}

export const goable = ({ body }: Pick<Item, "body">) => body.trim() !== "";

export const send = (text: string) => /^just send it[.!]?$/iu.test(text.trim());
