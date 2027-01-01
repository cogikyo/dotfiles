import { Session } from "@opencode/schema/session";
import { SessionMessage } from "@opencode/schema/session-message";
import type { Tool } from "@opencode/schema/tool";
import { DateTime, Schema } from "effect";
import { flat, plain } from "../mail/mail.ts";
import { opened } from "../mail/store.ts";
import { frozen, halted } from "../sessions/hold.ts";
import { inventory } from "../sessions/inventory.ts";
import { parked } from "../sessions/park.ts";
import { question as limitCard, waiting as quotaWait } from "../sessions/quota.ts";
import { starter, withdraw, type Result, type View } from "../run/runner.ts";
import { running as activeRuns, spec } from "../run/state.ts";
import * as tell from "../run/tell.ts";
import { tag } from "../sessions/tags.ts";
import type { Flow } from "../workflow/state.ts";
import { deadlines } from "./calm.ts";
import { flowSnapshot } from "./check.ts";
import {
  begun,
  close,
  create,
  dismissed,
  fits,
  order,
  previewRow,
  ran,
  releasing,
  row,
  settledAlready,
  wasStarted,
  type Decision,
  type Held,
  type Notice,
  type Question,
  type Refusal,
  type Unpark,
} from "./ledger.ts";
import * as notice from "./notice.ts";
import { caps, hasRunner, type Ask, type Row, type Scope, type Via } from "./rpc.ts";
import { drop, keep, ledger, orphans, serial, type Storage, type Upload } from "./store.ts";
import { archive, spoke } from "./writeups.ts";

export type Info = {
  readonly id: string;
  readonly parentID?: string;
  readonly title?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly revert?: unknown;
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
  /** Whether the session has the note now, from this call or an earlier one. */
  readonly synthetic: (input: Synthetic) => Promise<boolean>;
  readonly alert: (title: string, text: string) => Promise<void>;
  readonly workflow?: (sessionID: Session.ID) => Promise<Flow | null | undefined>;
  readonly unpark: (input: { sessionID: string; parkedAt: number }) => Promise<"released" | "held" | "refused">;
};

type Fail = (what: string, error: unknown) => void;
type Emit = (question: Question) => Promise<void>;
export type Call = Pick<Tool.Context, "sessionID" | "messageID" | "id" | "agent" | "automation">;

export const DAY = 24 * 60 * 60_000;
const kept = 7 * DAY;
const attempts = 5;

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

function wakes(question: Question, item: Notice, target: Info) {
  if (item.state === "asked") return item.to !== question.asker;
  if (item.state === "ended") return !closed(target);
  if (item.to === question.asker && target.parentID) return false;
  return item.state === "answered" || dismissed(question, item);
}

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

const shortest = 16;

function announce(text: string, choice: string, title: string, held: boolean) {
  const lead = `${text.trimEnd()}\n“${choice}” unparks `;
  const end = held ? ", which stays held until you reply there." : ".";
  const name = Array.from(title);
  const room = caps.text - Array.from(lead + end).length;
  const over = Math.min(name.length, shortest) - room;
  if (over > 0)
    throw new Error(
      `questions: the line naming the session to unpark must fit in the ${caps.text}-character \`text\`; cut ${over} characters from \`text\``,
    );
  const shown = name.length > room ? `${name.slice(0, room - 1).join("")}…` : title;
  return lead + shown + end;
}

const outbox = (to: string, text: { readonly text: string; readonly description: string }) =>
  ({ id: SessionMessage.ID.create(), to, ...text, delivered: false }) as const;

const unsent = ({ notices }: Question) => notices.some(({ delivered, forwarded }) => !delivered && !forwarded);
const owed = ({ notices }: Question) => notices.some(({ state, delivered }) => state === "ended" && !delivered);

const active = () => new Set(activeRuns().map(({ id }) => id));

const fresh = (question: Question, since?: number) =>
  question.state === "open" || (since !== undefined && (question.settled?.at ?? 0) >= since);

export function service(host: Host, file: string, emit: Emit, fail: Fail) {
  const book = ledger(host.storage);
  const pages = archive(file, book, fail);
  const quiet = deadlines(file, book, emit, fail);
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
    const idle = quiet.read(live);
    return live.map((question) => {
      const asker = infos.get(question.asker);
      const title = cleanTitle(asker ? sessionLabel(asker) : question.asker, question.asker);
      return {
        question,
        row: row(question, title, idle.get(question.asker)),
        refusals: refusing(infos.get(question.root)),
      };
    });
  };

  const listed = async (scope: (question: Question) => boolean, since?: number, going = active()) =>
    view(
      (await book.all()).filter(
        (question) => scope(question) && (fresh(question, since) || (since !== undefined && going.has(question.id))),
      ),
    );

  const list = async (input: Scope) => {
    const going = active();
    const found = await listed(
      (question) =>
        input.root ? question.root === input.root : input.session ? question.asker === input.session : true,
      input.since,
      going,
    );
    const rows = order(found.map((item) => previewRow(item.row)));
    const urgent = rows.toSorted((a, b) => Number(going.has(b.id)) - Number(going.has(a.id)));
    const shown = order(fits(urgent, caps.reply, caps.rows));
    return { questions: shown, omitted: rows.length - shown.length };
  };

  const openFor = async (sessionID: string) => [
    ...(await book.all())
      .filter((question) => question.asker === sessionID && question.state === "open")
      .map((question) => ({
        id: question.id,
        wait: question.wait,
        approval: question.approval && !hasRunner(question),
        check: question.check,
        flow: "flow" in question.call ? question.call.flow : undefined,
      })),
    ...activeRuns()
      .filter((run) => run.sessionID === sessionID)
      .map(({ id }) => ({ id, wait: true, approval: false })),
  ];

  const unread = async (sessionID: string) => {
    const open = (await book.all()).filter(
      ({ asker, state, read }) => asker === sessionID && state === "open" && read !== undefined,
    );
    return (await view(open)).map(({ question }) => question);
  };

  const plan = async (question: Question): Promise<Notice[]> => {
    if ("quota" in question.call) return [];
    const by = question.settled?.by ?? "user";
    if (by === question.asker) return [];
    const via = question.settled?.via;
    const names = labeler(await sessions([by, ...(question.unpark ? [question.unpark.session] : [])]));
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

  const undelivered = (reason: string, { description }: notice.Text) =>
    host.alert("Result not delivered", `${reason}\n${description}. Its session is closed or deleted.`);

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
          const recorded =
            target &&
            (await host.synthetic({
              sessionID: Session.ID.make(target.id),
              id: SessionMessage.ID.make(item.id),
              text: item.text,
              description: item.description,
              metadata: {
                source: item.state === "ended" ? "run" : "question",
                id: question.id,
                state: item.state,
                by: item.by,
                ...(item.via ? { via: item.via } : {}),
                ...(item.state === "answered" && question.settled ? { at: question.settled.at } : {}),
              },
              delivery: "steer",
              resume: wakes(question, item, target),
            }));
          if (item.state === "ended" && (!recorded || closed(target))) await undelivered(question.text, item);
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
        ...outbox(
          current.parent,
          notice.forwarded(
            current,
            labeler(await sessions([current.asker, item.by, ...(current.unpark ? [current.unpark.session] : [])])),
          ),
        ),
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

  const standing = async ({ session, at }: Unpark): Promise<Unpark["outcome"]> => {
    const found = await find(session);
    if (!found || !inventory(file).roots.has(session)) return "gone";
    const park = parked(found.metadata);
    if (!park) return "ended";
    if (park.at !== at) return "replaced";
    return found.revert ? "undo" : "failed";
  };

  const attempt = async (target: Unpark, pauses = [500, 1_000, 2_000, 4_000, 8_000, 16_000]) => {
    try {
      return await host.unpark({ sessionID: target.session, parkedAt: target.at });
    } catch (error) {
      const [pause, ...rest] = pauses;
      if (pause === undefined) {
        fail(`unpark ${target.session}`, error);
        return;
      }
      await Bun.sleep(pause);
      return attempt(target, rest);
    }
  };

  const release = (id: string) =>
    serial(`release:${id}`, async () => {
      const question = await book.load(id);
      if (!question?.unpark || !releasing(question)) return;
      const { unpark } = question;
      const result = await attempt(unpark);
      const tries = (unpark.tries ?? 0) + 1;
      if (!result && tries < attempts) return save(id, { ...unpark, tries });
      const outcome = result && result !== "refused" ? result : await standing(unpark);
      await save(id, { ...unpark, outcome });
      await deliver(id);
    });

  const save = (id: string, unpark: Unpark) =>
    serial(id, async () => {
      const current = await book.load(id);
      if (!current || !releasing(current)) return;
      const next = { ...current, unpark };
      await book.save(unpark.outcome ? { ...next, notices: [...next.notices, ...(await plan(next))] } : next);
    });

  const after = (next: Question) => {
    void emit(next).catch((error: unknown) => fail("emit changed", error));
    if (releasing(next)) void release(next.id).catch((error: unknown) => fail(`release ${next.id}`, error));
    else void deliver(next.id).catch((error: unknown) => fail(`deliver ${next.id}`, error));
  };

  const commit = async (decided: Question) => {
    const told = releasing(decided) ? [] : await plan(decided);
    const next = { ...decided, notices: [...decided.notices, ...told] };
    await book.save(next);
    if (next.read) await pages.sync(next).catch((error: unknown) => fail("update write-up", error));
    after(next);
    return next;
  };

  const quota = (sessionID: string, id: string) =>
    serial<{ choice?: string }>(id, async () => {
      const card = await book.load(id);
      if (card && (card.asker !== sessionID || !("quota" in card.call))) return {};
      const session = await find(sessionID);
      const input = session && quotaWait(session)?.input;
      if (!input || input.offer?.id !== id || closed(session) || refusing(session)) {
        if (card?.state === "open")
          await commit({
            ...card,
            state: "closed",
            settled: { by: sessionID, at: Date.now(), why: "The usage wait ended." },
          });
        return {};
      }
      if (!card) {
        const ask = limitCard(input);
        if (ask)
          await commit({
            ...create(ask, { id: sessionID, root: sessionID }, { messageID: input.quota, quota: true }),
            id,
          });
        return {};
      }
      const { settled } = card;
      const choice = settled?.choices?.[0];
      return card.call.messageID === input.quota &&
        card.state === "answered" &&
        settled?.by === "user" &&
        settled.via &&
        choice
        ? { choice }
        : {};
    });

  const start = async (question: Question, via: typeof Via.Type) => {
    const next = begun(question, via);
    await book.save(next);
    after(next);
    return next;
  };

  const runs = async () => {
    const cards = (await book.all()).filter(hasRunner);
    return new Map(cards.map(({ id, state }) => [id, state]));
  };

  const run = async (id: string) => {
    const question = await book.load(id);
    const [found] = question ? await view([question]) : [];
    return { open: found?.question.state === "open", digest: question?.digest ?? "" };
  };

  /** Copies a start from the runner. He is told nothing and the session isn't woken. */
  const starting = (id: string, via: typeof Via.Type) =>
    serial(id, async () => {
      const question = await book.load(id);
      if (question?.state === "open") await start(question, via);
    });

  const conclude = async (question: Question, { text, closed }: { text: notice.Text; closed: boolean }) => {
    const told = {
      id: SessionMessage.ID.make(`msg_${question.id.slice(4)}`),
      to: question.asker,
      ...text,
      delivered: false,
      state: "ended",
      by: "run",
    } as const;
    const settled = { by: question.asker, at: Date.now(), why: text.description };
    const next: Question = {
      ...question,
      ...(closed ? { state: "closed", settled } : {}),
      notices: [...question.notices, told],
    };
    await book.save(next);
    after(next);
    return next;
  };

  const overtaken = async (question: Question, view: View) => {
    const via = starter(view);
    if (via) return start(question, via);
    if (!view.result) throw new Error("the run can't be taken back");
    return conclude(question, { text: tell.ended(question, view.result), closed: true });
  };

  const report = (id: string, write: (question: Question) => { text: notice.Text; closed: boolean } | undefined) =>
    serial(id, async () => {
      const question = await book.load(id);
      const said = question && !ran(question) && write(question);
      if (question && said) await conclude(question, said);
    });

  /** Resolves once the session has the result, or Cullyn knows that it can't. */
  const ended = async (id: string, result: Result) => {
    await report(id, (question) => ({
      text: tell.ended(question, result),
      closed: question.state === "open",
    }));
    await deliver(id);
    const question = await book.load(id);
    if (question) {
      if (owed(question)) throw new Error(`the result of ${id} isn't delivered yet`);
      return;
    }
    const { session_id, reason, commands, secret } = spec(id);
    const text = tell.ended(
      { id, ...(secret ? { secret: true } : { terminal: { command: commands.join("\n") } }) },
      result,
    );
    const target = await find(session_id);
    const recorded =
      target &&
      (await host.synthetic({
        sessionID: Session.ID.make(target.id),
        id: SessionMessage.ID.make(`msg_${id.slice(4)}`),
        ...text,
        metadata: { source: "run", id, state: "ended", by: "run" },
        delivery: "steer",
        resume: !closed(target),
      }));
    if (!recorded || closed(target)) await undelivered(reason, text);
  };

  /** Closes the books on a run whose folder is gone. One that was answered or dismissed is already settled. */
  const vanished = (id: string) =>
    report(id, (question) => {
      const began = wasStarted(question);
      if (question.state !== "open" && !began) return;
      return { text: tell.vanished(question, began), closed: !began };
    });

  const settle = (
    id: string,
    decide: (question: Question) => Decision,
    { asker, images = [] }: { readonly asker?: string; readonly images?: readonly Upload[] } = {},
  ): Promise<Settled> =>
    serial<Settled>(id, async (): Promise<Settled> => {
      const question = await book.load(id);
      if (!question || (asker !== undefined && question.asker !== asker)) return { gone: true };
      if ("quota" in question.call && question.state === "open") {
        const session = await find(question.asker);
        const input = session && quotaWait(session)?.input;
        if (input?.offer?.id !== id || input.quota !== question.call.messageID) return { gone: true };
      }
      const [found] = await view([question]);
      if (!found) return { gone: true };
      const decision = decide(question);
      if ("refuse" in decision) return decision;
      if (!decision.changed) return { ...decision, row: found.row };
      const { next } = decision;
      if (next.read && (next.state === "answered" || next.settled?.by === next.asker)) {
        const problem = await pages.problem(next);
        if (problem) return { refuse: { type: "bad_answer", message: problem } };
      }
      const going = hasRunner(question) && question.state === "open" ? await withdraw(id) : undefined;
      if (going) return settledAlready(await overtaken(question, going));
      if (next.state === "answered") await keep(id, images);
      const shown = row(next, found.row.title, quiet.read([next]).get(next.asker));
      return { next: await commit(next), changed: true, row: shown };
    });

  const abandon = async (root: string, why: string) => {
    const open = (await serial(`cards:${root}`, () => book.all())).filter(
      (question) => question.state === "open" && question.root === root && question.asker !== root,
    );
    await Promise.all(
      open.map(({ id }) =>
        serial(id, async () => {
          const question = await book.load(id);
          const decision = question && close(question, { by: question.asker, ancestor: false }, why);
          if (decision && "next" in decision && decision.changed) await commit(decision.next);
        }),
      ),
    );
  };

  const target = async (item: Ask, root: string) => {
    if (!item.unpark) return { item };
    const { choice, session } = item.unpark;
    const found = inventory(file).roots.has(session) ? await find(session) : null;
    if (!found) throw new Error(`questions: ${session} isn't an open top-level session you can see`);
    const park = parked(found.metadata);
    if (!park) throw new Error(`questions: ${session} isn't parked, so leave out \`unpark\``);
    if (session === root)
      throw new Error(
        "questions: `unpark` can't name your own root session; Cullyn's own message there or Unpark there in the TUI ends that park",
      );
    if (found.revert)
      throw new Error(
        `questions: ${session} has a staged undo, so a pick can't unpark it; Cullyn's own message there ends that park`,
      );
    if (opened(file, (db) => halted(db, session)))
      throw new Error(`questions: Cullyn stopped ${session}. He needs to reply there to resume it.`);
    const text = announce(item.text, choice, cleanTitle(sessionLabel(found), session), frozen(file, found));
    return { item: { ...item, text }, unpark: { choice, session, at: park.at } };
  };

  const ask = async (
    asks: readonly Ask[],
    call: Call,
    run?: { readonly id: string; readonly start: () => Promise<Held> },
  ) => {
    const chain = await lineage(call.sessionID);
    const asker = { id: call.sessionID, parent: chain[1], root: chain.at(-1) ?? call.sessionID };
    const infos = await Promise.all([...new Set([asker.id, asker.root])].map(find));
    if (infos.some((info) => closed(info ?? undefined)))
      throw new Error(
        "this session or its session tree is deleted, archived, or tagged closed, archived or research, so no one would see its questions; decide it yourself, or say in your reply what's blocked",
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
    const targets = await Promise.all(asks.map((item) => target(item, asker.root)));
    const held = run && { id: run.id, held: await run.start() };
    const made = targets.map(({ item, unpark }) => create(item, asker, callInfo, unpark, held));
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
    await serial(`cards:${asker.root}`, async () => {
      if (asker.parent && opened(file, (db) => halted(db, asker.root)))
        throw new Error("Cullyn stopped this session's workflow, so its agents can't ask him questions; stop here");
      const index = all.findIndex(({ read }) => read !== undefined);
      const read = asks[index]?.read;
      if (read) await serial(all[index].id, () => pages.ask(all[index], read));
      await Promise.all(
        all.filter((question) => !question.read).map((question) => serial(question.id, () => book.save(question))),
      );
    });
    for (const question of all) after(question);
    return all;
  };

  const forget = async (sessionID: string) => {
    const all = await book.all();
    await Promise.all(
      all.map(async (question) => {
        if (question.asker === sessionID) {
          if (hasRunner(question) && question.state === "open") await withdraw(question.id);
          if (owed(question)) await deliver(question.id);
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
    const names = labeler(await sessions(shown.map(({ asker }) => asker)));
    const current = (await Promise.all(shown.map(({ id }) => book.load(id)))).filter(
      (item): item is Question => item?.state === "open",
    );
    if (!current.length) return;
    return {
      ...notice.restated(current, sessionID, names),
      metadata: { source: "question", state: "restated", ids: current.map(({ id }) => id) },
    };
  };

  const execution = async (sessionID: string, started: boolean) => {
    const chain = await lineage(sessionID);
    const all = await book.all();
    const open = all.filter((question) => question.state === "open" && chain.includes(question.asker));
    const pending = started
      ? all.filter((question) => question.notices.some((item) => item.to === sessionID && !item.delivered))
      : [];
    quiet.read(open);
    await Promise.all([...pending.map((question) => deliver(question.id)), ...open.map(emit)]);
  };

  const touched = async (sessionID: string) => {
    if (refusing(await get(sessionID))) await pages.sync().catch((error: unknown) => fail("hide write-ups", error));
    const all = await book.all();
    await Promise.all(
      all
        .filter((question) => question.asker === sessionID || question.root === sessionID)
        .map((question) => emit(question).catch((error: unknown) => fail("emit changed", error))),
    );
  };

  const expire = async (id: string, reachable: boolean) => {
    const removed = await serial(id, async () => {
      const current = await book.load(id);
      if (current && reachable && unsent(current)) return false;
      await book.remove(id);
      return true;
    });
    if (removed) await drop(id);
  };

  const sweep = async () => {
    await pages.sync().catch((error: unknown) => fail("sweep write-ups", error));
    const all = await book.all();
    const live = new Set((await view(all)).map(({ question }) => question.id));
    const going = active();
    await Promise.all(
      all.map(async (question) => {
        const { id } = question;
        if ("quota" in question.call && question.state === "open") return quota(question.asker, id);
        const reachable = live.has(id);
        const old =
          (question.state !== "open" || !reachable) &&
          Date.now() - (question.settled?.at ?? question.at) > kept &&
          !going.has(id);
        if (releasing(question)) return release(id);
        const waiting = unsent(question);
        const pending = reachable && question.notices.some(({ delivered }) => !delivered);
        if (pending || owed(question) || (waiting && old)) await deliver(id);
        // A notice sent just now may point at images kept with the row, so that row stays until the next sweep.
        if (old && !(waiting && reachable)) await expire(id, reachable);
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
    unread,
    keepPage: pages.keep,
    spoke: (question: Question) => spoke(file, question).length > 0,
    settle,
    quota,
    run,
    runs,
    starting,
    ended,
    vanished,
    abandon,
    ask,
    deliver,
    forget,
    restate,
    execution,
    stop: quiet.stop,
    touched,
    sweep,
  };
}

export type Service = ReturnType<typeof service>;
