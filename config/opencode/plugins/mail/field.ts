import type { Types } from "effect";
import { screen } from "../sessions/inventory.ts";
import type { Receipts } from "./receipts.ts";
import { caps, type Field, type Pair, type Window } from "./rpc.ts";

const day = 86_400_000;
const week = 7 * day;

type Delivery = { sender: string; recipient: string; delivered: number };

const order = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const reciprocal = (pair: Pair) => Number(pair.ab > 0 && pair.ba > 0);

function count(roots: Window["roots"], deliveries: Iterable<Delivery>): Field {
  const tallies = new Map<string, { pair: Types.Mutable<Pair>; dates: Map<number, number> }>();
  for (const { sender, recipient, delivered } of deliveries) {
    const ab = sender < recipient;
    const [a, b] = ab ? [sender, recipient] : [recipient, sender];
    const { pair, dates } = tallies.getOrInsertComputed(`${a}:${b}`, () => ({
      pair: { a, b, ab: 0, ba: 0, ab_at: 0, ba_at: 0, days: 0 },
      dates: new Map(),
    }));
    pair[ab ? "ab" : "ba"]++;
    const key = ab ? "ab_at" : "ba_at";
    pair[key] = Math.max(pair[key], delivered);
    const date = Math.floor(delivered / day);
    dates.set(date, (dates.get(date) ?? 0) | (ab ? 1 : 2));
  }
  const pairs = Array.from(tallies.values(), ({ pair, dates }) => ({
    ...pair,
    days: [...dates.values()].filter((mask) => mask === 3).length,
  })).toSorted(
    (x, y) =>
      reciprocal(y) - reciprocal(x) ||
      Math.max(y.ab_at, y.ba_at) - Math.max(x.ab_at, x.ba_at) ||
      order(x.a, y.a) ||
      order(x.b, y.b),
  );
  return { roots, pairs: pairs.slice(0, caps.pairs), truncated: pairs.length > caps.pairs };
}

export async function field(box: Receipts, { roots, at }: Window) {
  return box.snapshot((db) => {
    const ids = JSON.stringify(roots);
    const open = screen(db, roots).roots;
    const automated = db.query(`SELECT 1 FROM session_v2
      WHERE id IN (SELECT value FROM json_each(?)) AND json_type(metadata,'$.automation') IS NOT NULL LIMIT 1`);
    if (roots.some((id) => !open.has(id)) || automated.get(ids)) throw new Error("mail: field needs open roots");
    const deliveries = box.db
      .query<Delivery, [string, number, number, string]>(`SELECT sender,recipient,delivered
        FROM receipt INDEXED BY recent
        WHERE host=?1 AND status='delivered' AND delivered>?2 AND delivered<=?3 AND sender<>recipient
          AND sender IN (SELECT value FROM json_each(?4)) AND recipient IN (SELECT value FROM json_each(?4))`)
      .all(box.host, at - week, at, ids);
    return count(roots, deliveries);
  });
}
