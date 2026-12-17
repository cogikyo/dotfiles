import { Session } from "@opencode/schema/session";
import { SessionMessage } from "@opencode/schema/session-message";
import { DateTime, Schema } from "effect";
import { flat, plain } from "../mail/mail.ts";
import { tag } from "../sessions/tags.ts";
import type { Flow } from "../workflow/state.ts";
import { flowSnapshot } from "./check.ts";
import { create, fits, order, row, type Decision, type Notice, type Question, type Refusal } from "./ledger.ts";
import * as notice from "./notice.ts";
import { caps, type Ask, type Row, type Scope } from "./rpc.ts";
import { drop, keep, ledger, orphans, quiet, serial, type Storage, type Upload } from "./store.ts";

export type Info = {
  readonly id: string;
  readonly parentID?: string;
  readonly title?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly time: {
    readonly created?: DateTime.Utc | number;
    readonly busy?: DateTime.Utc | number;
    readonly idle?: DateTime.Utc | number;
    readonly archived?: DateTime.Utc | number;
  };
};

export type Synthetic = {
  readonly sessionID: Session.ID;
  readonly id: SessionMessage.ID;
  readonly text: string;
  readonly description: string;
  readonly metadata: Record<string, unknown>;
  readonly delivery: "steer";
  readonly resume: boolean;
};

export type Host = {
  readonly storage: Storage;
  readonly get: (sessionID: Session.ID) => Promise<Info | null>;
  readonly synthetic: (input: Synthetic) => Promise<void>;
  readonly workflow?: (sessionID: Session.ID) => Promise<Flow | null | undefined>;
};

type Fail = (what: string, error: unknown) => void;
type Emit = (question: Question) => Promise<void>;
export type Call = { readonly sessionID: string; readonly messageID: string; readonly id: string };

export const DAY = 24 * 60 * 60_000;
const kept = 7 * DAY;
const calm = 15_000;

const millis = (value: DateTime.Utc | number | undefined) =>
  value === undefined ? undefined : typeof value === "number" ? value : DateTime.toEpochMillis(value);

export const running = (session: Info) => {
  const busy = millis(session.time.busy);
  return busy !== undefined && busy > (millis(session.time.idle) ?? -1);
};

export const closed = (session: Info | undefined) =>
  !session ||
  session.time.archived !== undefined ||
  session.metadata?.closed !== undefined ||
  tag(session.title)?.state !== undefined;

export const refusing = (session: Info | undefined) => !!tag(session?.title)?.flags.includes("refusals");

export type Viewed = { readonly question: Question; readonly row: Row; readonly refusals: boolean };

export type Settled =
  | { readonly next: Question; readonly changed: boolean; readonly row: Row }
  | { readonly refuse: Refusal }
  | { readonly gone: true };

const blocks = (question: Question, still: ReadonlySet<string>) =>
  question.state === "open" && question.wait && still.has(question.asker);

const wakes = (question: Question, item: Notice, target: Info) =>
  item.to === question.asker
    ? item.state === "answered" && !target.parentID
    : item.state === "asked" || item.state === "answered";

const cleanTitle = (value: string, fallback: string) => {
  const text = Array.from(value.replaceAll(/\p{Cc}+/gu, " ").trim())
    .slice(0, caps.title)
    .join("");
  return text || fallback;
};

const sessionLabel = (session: Info) =>
  flat(plain({ title: session.title, time: { created: millis(session.time.created) ?? 0 } }));

const labeler =
  (infos: ReadonlyMap<string, Info | undefined>): notice.Name =>
  (id) => {
    const found = infos.get(id);
    return `session "${found ? sessionLabel(found) : id}" (${id})`;
  };

const outbox = (to: string, text: { readonly text: string; readonly description: string }) =>
  ({ id: SessionMessage.ID.create(), to, ...text, delivered: false }) as const;

const fresh = (question: Question, since?: number) =>
  question.state === "open" || (since !== undefined && (question.settled?.at ?? 0) >= since);

export function service(host: Host, file: string, emit: Emit, fail: Fail) {
  const book = ledger(host.storage);
  const parents = new Map<string, string | undefined>();

  const find = async (sessionID: string) => {
    if (!Schema.is(Session.ID)(sessionID)) return null;
    return host.get(sessionID);
  };

  const get = (sessionID: string) =>
    find(sessionID).then(
      (found) => found ?? undefined,
      () => undefined,
    );

  const lineage = async (sessionID: string, seen = new Set<string>()): Promise<string[]> => {
    if (seen.has(sessionID)) return [];
    seen.add(sessionID);
    if (!parents.has(sessionID)) {
      const found = await get(sessionID);
      if (!found) return [sessionID];
      parents.set(sessionID, found.parentID);
    }
    const parent = parents.get(sessionID);
    return parent ? [sessionID, ...(await lineage(parent, seen))] : [sessionID];
  };

  const sessions = async (ids: Iterable<string>) =>
    new Map(await Promise.all([...new Set(ids)].map(async (id) => [id, await get(id)] as const)));

  const view = async (questions: readonly Question[]): Promise<Viewed[]> => {
    const infos = await sessions(questions.flatMap((question) => [question.asker, question.root]));
    const live = questions.filter(
      (question) => !closed(infos.get(question.asker)) && !closed(infos.get(question.root)),
    );
    const waiting = live.filter((question) => question.state === "open" && question.wait).map(({ asker }) => asker);
    const still = quiet(file, waiting, calm);
    return live.map((question) => {
      const asker = infos.get(question.asker);
      const title = cleanTitle(asker ? sessionLabel(asker) : question.asker, question.asker);
      return {
        question,
        row: row(question, title, blocks(question, still)),
        refusals: refusing(infos.get(question.root)),
      };
    });
  };

  const listed = async (scope: (question: Question) => boolean, since?: number) =>
    view((await book.all()).filter((question) => scope(question) && fresh(question, since)));

  const list = async (input: Scope) => {
    const found = await listed(
      (question) =>
        input.root ? question.root === input.root : input.session ? question.asker === input.session : true,
      input.since,
    );
    const rows = order(found.map((item) => item.row));
    const shown = fits(rows, caps.reply, caps.rows);
    return { questions: shown, omitted: rows.length - shown.length };
  };

  const openFor = async (sessionID: string) =>
    (await book.all())
      .filter((question) => question.asker === sessionID && question.state === "open")
      .map((question) => ({
        id: question.id,
        wait: question.wait,
        approval: question.approval,
        check: question.check,
        flow: question.call.flow,
      }));

  const plan = async (question: Question): Promise<Notice[]> => {
    const by = question.settled?.by ?? "user";
    if (by === question.asker) return [];
    const via = question.settled?.via;
    const names = labeler(await sessions([by]));
    const state = question.state === "open" ? "reopened" : question.state;
    const text =
      state === "answered"
        ? notice.answered(question, names)
        : state === "closed"
          ? notice.closed(question, names)
          : notice.reopened(question);
    return [{ ...outbox(question.asker, text), state, by, ...(via ? { via } : {}) }];
  };

  const mark = (id: string, delivered: readonly string[]) =>
    serial(id, async () => {
      const current = await book.load(id);
      if (!current) return;
      const notices = current.notices.map((item) =>
        delivered.includes(item.id) ? { ...item, delivered: true } : item,
      );
      await book.save({ ...current, notices });
    });

  const deliver = async (id: string): Promise<void> => {
    const waiting = await serial<string[]>(`deliver:${id}`, async () => {
      const question = await book.load(id);
      if (!question) return [] as string[];
      const sent: string[] = [];
      const pending: string[] = [];
      try {
        for (const item of question.notices.filter((entry) => !entry.delivered)) {
          const target = await find(item.to);
          if (target && item.to === question.asker && target.parentID && !running(target)) {
            if (!item.forwarded) pending.push(item.id);
            continue;
          }
          if (target)
            await host.synthetic({
              sessionID: Session.ID.make(target.id),
              id: SessionMessage.ID.make(item.id),
              text: item.text,
              description: item.description,
              metadata: {
                source: "question",
                id: question.id,
                state: item.state,
                by: item.by,
                ...(item.via ? { via: item.via } : {}),
              },
              delivery: "steer",
              resume: wakes(question, item, target),
            });
          sent.push(item.id);
        }
      } finally {
        if (sent.length) await mark(question.id, sent);
      }
      return pending;
    });
    await Promise.all(waiting.map((own) => forward(id, own)));
  };

  const forward = async (id: string, own: string) => {
    const next = await serial(id, async () => {
      const current = await book.load(id);
      const item = current?.notices.find((entry) => entry.id === own);
      if (!current?.parent || !item || item.forwarded || item.state !== current.state || item.by === current.parent)
        return;
      const told = {
        ...outbox(current.parent, notice.forwarded(current, labeler(await sessions([current.asker, item.by])))),
        state: item.state,
        by: item.by,
        ...(item.via ? { via: item.via } : {}),
      };
      const notices = current.notices.map((entry) => (entry.id === own ? { ...entry, forwarded: true } : entry));
      const saved = { ...current, notices: [...notices, told] };
      await book.save(saved);
      return saved;
    });
    if (next) await deliver(next.id);
  };

  const after = (next: Question) => {
    void emit(next).catch((error: unknown) => fail("emit changed", error));
    void deliver(next.id).catch((error: unknown) => fail(`deliver ${next.id}`, error));
  };

  const commit = async (decided: Question) => {
    const next = { ...decided, notices: [...decided.notices, ...(await plan(decided))] };
    await book.save(next);
    after(next);
    return next;
  };

  const settle = (
    id: string,
    decide: (question: Question) => Decision,
    { asker, images = [] }: { readonly asker?: string; readonly images?: readonly Upload[] } = {},
  ): Promise<Settled> =>
    serial<Settled>(id, async (): Promise<Settled> => {
      const question = await book.load(id);
      if (!question || (asker !== undefined && question.asker !== asker)) return { gone: true };
      const [found] = await view([question]);
      if (!found) return { gone: true };
      const decision = decide(question);
      if ("refuse" in decision) return decision;
      if (!decision.changed) return { ...decision, row: found.row };
      const { next } = decision;
      if (next.state === "answered") await keep(id, images);
      const still = next.state === "open" && next.wait ? quiet(file, [next.asker], calm) : new Set<string>();
      const shown = row(next, found.row.title, blocks(next, still));
      return { next: await commit(next), changed: true, row: shown };
    });

  const ask = async (asks: readonly Ask[], call: Call) => {
    const chain = await lineage(call.sessionID);
    const asker = { id: call.sessionID, parent: chain[1], root: chain.at(-1) ?? call.sessionID };
    const infos = await Promise.all([...new Set([asker.id, asker.root])].map(find));
    if (infos.some((info) => closed(info ?? undefined)))
      throw new Error(
        "this session or its session tree is deleted, archived, or tagged closed, archived or research, so no one would see its questions; ask in your reply instead",
      );
    const open = (await book.all()).filter((question) => question.state === "open");
    if (open.filter((question) => question.asker === asker.id).length + asks.length > caps.asker)
      throw new Error(`at most ${caps.asker} open questions per session; close some first`);
    if (open.filter((question) => question.root === asker.root).length + asks.length > caps.root)
      throw new Error(`at most ${caps.root} open questions per session tree; close some first`);
    const needsFlow = !asker.parent && asks.some((item) => item.approval || item.check !== undefined);
    const snap =
      needsFlow && host.workflow && Schema.is(Session.ID)(asker.id)
        ? flowSnapshot(await host.workflow(asker.id).catch(() => undefined))
        : undefined;
    const callInfo = snap
      ? { messageID: call.messageID, callID: call.id, flow: snap }
      : { messageID: call.messageID, callID: call.id };
    const made = asks.map((item) => create(item, asker, callInfo));
    const [first, ...rest] = made;
    const told = asker.parent
      ? [
          {
            ...outbox(asker.parent, notice.asked(made, labeler(await sessions([asker.id])))),
            state: "asked",
            by: asker.id,
          } as const,
        ]
      : [];
    const all = [{ ...first, notices: told }, ...rest];
    await Promise.all(all.map((question) => serial(question.id, () => book.save(question))));
    for (const question of all) after(question);
    return all;
  };

  const forget = async (sessionID: string) => {
    const all = await book.all();
    await Promise.all(
      all.map(async (question) => {
        if (question.asker === sessionID) {
          await serial(question.id, () => book.remove(question.id));
          await drop(question.id);
          await emit(question).catch((error: unknown) => fail("emit changed", error));
        } else if (question.root === sessionID) {
          await emit(question).catch((error: unknown) => fail("emit changed", error));
        }
      }),
    );
  };

  const restate = async (sessionID: string) => {
    const open = (await book.all()).filter((question) => question.state === "open");
    const inside = await Promise.all(open.map(async (question) => (await lineage(question.asker)).includes(sessionID)));
    const shown = (await view(open.filter((_, at) => inside[at]))).map(({ question }) => question);
    if (!shown.length) return;
    const text = notice.restated(shown, sessionID, labeler(await sessions(shown.map(({ asker }) => asker))));
    await host.synthetic({
      sessionID: Session.ID.make(sessionID),
      id: SessionMessage.ID.create(),
      ...text,
      metadata: { source: "question", state: "restated", ids: shown.map(({ id }) => id) },
      delivery: "steer",
      resume: false,
    });
  };

  const started = async (sessionID: string) => {
    const chain = await lineage(sessionID);
    const all = await book.all();
    await Promise.all(
      all.map(async (question) => {
        if (question.notices.some((item) => item.to === sessionID && !item.delivered)) await deliver(question.id);
        if (question.state === "open" && question.wait && chain.includes(question.asker))
          await emit(question).catch((error: unknown) => fail("emit changed", error));
      }),
    );
  };

  const touched = async (sessionID: string) => {
    const all = await book.all();
    await Promise.all(
      all
        .filter((question) => question.asker === sessionID || question.root === sessionID)
        .map((question) => emit(question).catch((error: unknown) => fail("emit changed", error))),
    );
  };

  const sweep = async () => {
    const all = await book.all();
    const live = new Set((await view(all)).map(({ question }) => question.id));
    await Promise.all(
      all.map(async (question) => {
        const age = Date.now() - (question.settled?.at ?? question.at);
        if ((question.state !== "open" || !live.has(question.id)) && age > kept) {
          await serial(question.id, () => book.remove(question.id));
          await drop(question.id);
        } else if (live.has(question.id) && question.notices.some((item) => !item.delivered)) {
          await deliver(question.id);
        }
      }),
    );
    const keptImages = all.filter((question) => question.settled?.images?.length).map(({ id }) => id);
    await orphans(new Set(keptImages));
  };

  return {
    book,
    get,
    lineage,
    name: labeler,
    sessions,
    view,
    listed,
    list,
    openFor,
    settle,
    ask,
    deliver,
    forget,
    restate,
    started,
    touched,
    sweep,
  };
}

export type Service = ReturnType<typeof service>;
