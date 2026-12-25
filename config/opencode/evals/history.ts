import type { View } from "./grade.ts";

type Part = {
  type: string;
  text?: string;
  name?: string;
  state?: { input?: unknown; content?: unknown; error?: { message?: string } };
};
type Message = { id: string; seq: number; type: string; text: string | null; results: string | null; calls: 0 | 1 };

async function query<T>(sql: string): Promise<T[]> {
  const run = Bun.spawn(["opencode-db", sql], { stderr: "pipe" });
  const [out, trouble, code] = await Promise.all([
    new Response(run.stdout).text(),
    new Response(run.stderr).text(),
    run.exited,
  ]);
  if (code) throw new Error(`opencode-db: ${trouble.trim()}`);
  return out
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as T);
}

const shown = (content: unknown) =>
  Array.isArray(content) ? content.map((part) => (part as { text?: string }).text ?? "").join("\n") : undefined;

const plain = (text: string) => text.replaceAll(/\s+/g, " ").trim();

const named = (source: string) => /(ses_\w+)\s+seq\s+(\d+)/.exec(source)?.slice(1) as [string, string] | undefined;

export async function moments(sources: string[]) {
  const places = sources.flatMap((source) => {
    const place = named(source);
    return place ? [{ source, session: place[0], seq: Number(place[1]) }] : [];
  });
  if (!places.length) return new Map<string, number>();
  const list = (values: (string | number)[]) => [...new Set(values)].map((value) => `'${value}'`).join(",");
  const found = await query<{ session: string; seq: number; at: number }>(
    `SELECT m.session_id AS session, m.seq, json_extract(m.data, '$.time.created') AS at FROM session_message m
     WHERE m.session_id IN (${list(places.map(({ session }) => session))}) AND m.seq IN (${places.map(({ seq }) => seq).join(",")})`,
  );
  return new Map(
    places.flatMap(({ source, session, seq }) => {
      const at = found.find((row) => row.session === session && row.seq === seq)?.at;
      return at ? [[source, at] as const] : [];
    }),
  );
}

/** Match the Input because the source seq may point to Cullyn's reaction. */
export async function turn(source: string, input: string): Promise<View> {
  const [session, at] = named(source) ?? [];
  if (!session || !at) throw new Error(`Can't find a session and seq in "${source}"`);
  const near = `m.session_id = '${session}' AND m.seq BETWEEN ${Number(at) - 600} AND ${Number(at) + 600}`;
  const wide = await query<Message>(
    `SELECT m.id, m.seq, m.type, json_extract(m.data, '$.text') AS text,
       (SELECT json_group_array(json_extract(p.data, '$.state.content[0].text')) FROM session_part p
        WHERE p.message_id = m.id AND p.session_id = m.session_id AND json_extract(p.data, '$.type') = 'tool') AS results,
       EXISTS (SELECT 1 FROM session_part p WHERE p.message_id = m.id AND p.session_id = m.session_id
        AND json_extract(p.data, '$.type') = 'tool') AS calls
     FROM session_message m WHERE ${near} ORDER BY m.seq`,
  );
  const opening = plain(input.split("[...]")[0]!).slice(0, 60);
  const said = ({ text, results }: Message) =>
    [text, ...(JSON.parse(results ?? "[]") as (string | null)[])].some((one) => plain(one ?? "").includes(opening));
  const matches = wide.flatMap((message, i) => (opening.length > 5 && said(message) ? [i] : []));
  const [asked] = matches.toSorted((x, y) => Math.abs(wide[x]!.seq - Number(at)) - Math.abs(wide[y]!.seq - Number(at)));
  if (asked === undefined) throw new Error(`No message near ${session} seq ${at} matches the case's Input`);
  const ends = ({ type, calls }: Message) => type === "idle" || type === "user" || (type === "assistant" && !calls);
  const last = wide.findIndex((message, i) => i > asked && ends(message));
  const own = wide.slice(asked + 1, last < 0 ? undefined : last + 1).filter(({ type }) => type === "assistant");
  if (own.length === 0) throw new Error(`Nothing was answered after ${session} seq ${wide[asked]!.seq}`);
  const parts = await query<{ message_id: string; data: string | Part }>(
    `SELECT message_id, data FROM session_part WHERE session_id = '${session}' AND message_id IN (${own.map(({ id }) => `'${id}'`).join(",")}) ORDER BY message_id, ordinal`,
  );
  return {
    ended: "the turn ended",
    steps: own.map(({ id }) => {
      const mine = parts
        .filter((part) => part.message_id === id)
        .map(({ data }) => (typeof data === "string" ? (JSON.parse(data) as Part) : data));
      return {
        text: mine
          .filter(({ type }) => type === "text")
          .map(({ text }) => text ?? "")
          .join("\n\n"),
        acts: mine
          .filter(({ type }) => type === "tool")
          .map(({ name, state }) => ({
            tool: name ?? "",
            input: state?.input,
            result: shown(state?.content) ?? state?.error?.message,
          })),
      };
    }),
  };
}
