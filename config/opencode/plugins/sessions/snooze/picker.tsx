import type { ScrollBoxRenderable } from "@opentui/core";
import { useTerminalDimensions } from "@opentui/solid";
import { Schema } from "effect";
import { createMemo, createSignal, For, Show } from "solid-js";
import { Action } from "../../question/sidebar.tsx";
import { colors } from "../../statusline/palette.ts";
import { parked } from "../park.ts";
import { eligible, recover, roleOf, roles } from "../roles.ts";
import { api } from "../rpc.ts";
import type { Context, Session } from "../source.ts";
import { tag, title } from "../tags.ts";
import { when } from "../terms.ts";
import { timing, warning, Wake, Why, type Action as Choice, type Group, type Roster, type Root } from "./terms.ts";

export const moon = "☾";
type Member = { id: string; session: Session; root: Root; out?: string };
type Full = Exclude<Group, { partial: true }>;
type View = { roster: Roster; rows: Map<string, Member> };
type Branch = { name: string; members: Member[] };
const names = { goal: "Active goal", publish: "Publish", undo: "Staged undo" };
const caption = ({ session, id }: Member) => `${title(session)} · ${id}`;
const label = (view: View, id: string) => caption(view.rows.get(id)!);
const own = (session: Session) => roleOf(session) === "owner";
const expired = ({ at }: Roster) => at > Date.now() || Date.now() - at >= 120_000;

async function listed(context: Context) {
  const { data } = await context.client.session.list({ parentID: null, order: "desc", limit: 10_000 });
  return new Map(
    data
      .filter(
        (session) =>
          eligible(session) &&
          !session.metadata?.automation &&
          !session.id.startsWith("ses_aut_") &&
          !tag(session.title)?.flags.includes("refusals"),
      )
      .map((session) => [session.id, session]),
  );
}

const identity = (row?: Session) =>
  row && JSON.stringify([row.title, row.location, recover(row), row.metadata?.origin, row.metadata?.park]);

export async function read(context: Context): Promise<View> {
  const sessions = await listed(context);
  const roster = await context.client.rpc(api).snoozes({ rootIDs: [...sessions.keys()] });
  const latest = await listed(context);
  if (expired(roster)) throw new Error("Stale Project Snooze roster");
  const rows = new Map<string, Member>();
  for (const root of roster.roots) {
    const session = sessions.get(root.id);
    if (!session || identity(session) !== identity(latest.get(root.id))) throw new Error("Project identity changed");
    rows.set(root.id, { id: root.id, root, session, out: root.out && names[root.out] });
  }
  return { roster, rows };
}

export function branches(view: View, owner: string, prior?: Full): Branch[] {
  const rows = [...view.rows.values()].map((row) => {
    const taken = view.roster.groups.some((group) => group.id !== prior?.id && group.members.includes(row.id));
    return taken ? { ...row, out: "Another project" } : row;
  });
  const byID = new Map(rows.map((row) => [row.id, row]));
  const previous = prior?.members.map((id) => byID.get(id)!) ?? [];
  if (prior?.phase === "proposed") return [{ name: "Proposed", members: previous }];
  const children = Map.groupBy(rows, (row) => row.session.metadata?.origin);
  const seen = new Set<string>();
  const nested = new Set<Member>();
  const branch = (root: Member, name: string) => {
    const members: Member[] = [];
    const visit = (member: Member) => {
      if (seen.has(member.id)) return;
      if (member !== root && own(member.session)) {
        nested.add(member);
        return;
      }
      seen.add(member.id);
      members.push(member);
      for (const child of children.get(member.id) ?? []) visit(child);
    };
    visit(root);
    return { name, members };
  };
  const anchor = byID.get(owner)!;
  const result = [branch(anchor, "Reports")];
  const owners: Branch[] = [];
  const collect = () => {
    for (const row of nested) if (!seen.has(row.id)) owners.push(branch(row, `Owner · ${title(row.session)}`));
  };
  collect();
  const rank = (row: Member) => Number(title(row.session).startsWith(title(anchor.session)));
  for (const row of rows.toSorted((a, b) => rank(b) - rank(a))) {
    if (seen.has(row.id) || roleOf(row.session) !== "coordinator") continue;
    result.push(branch(row, `PM · ${title(row.session)}`));
    collect();
  }
  result.push(...owners);
  const waiters = rows.filter((row) => {
    const wake = parked(row.session.metadata)?.wake;
    return !seen.has(row.id) && wake?.kind === "blocked" && seen.has(wake.on);
  });
  if (waiters.length) result.push({ name: "Waiting on a member", members: waiters });
  const other = previous.filter(({ id }) => !seen.has(id) && !waiters.includes(byID.get(id)!));
  if (other.length) result.push({ name: "Also snoozing", members: other });
  return result;
}

async function terms(context: Context, view: View, owner: string, prior?: Full) {
  const dialog = context.ui.dialog;
  const why = await dialog.prompt({ title: "Project Snooze", placeholder: "Why?", value: prior?.why });
  if (why === undefined) return;
  if (!Schema.is(Why)(why)) throw new Error("Use one trimmed line of 1–120 characters.");
  const kind = await dialog.select({
    title: "Wake",
    options: [
      { title: "Later", value: "manual" },
      { title: "Desk QA", value: "qa" },
      { title: "Until a time…", value: "time" },
      { title: "Project result…", value: "blocked" },
    ],
  });
  if (!kind) return;
  let wake: Wake;
  if (kind === "blocked") {
    const peer = await dialog.select({
      title: "Who will confirm the result?",
      options: [...view.rows.values()].flatMap((row) =>
        row.id !== owner && row.root.rev ? [{ title: caption(row), value: row }] : [],
      ),
    });
    if (!peer) return;
    const condition = await dialog.prompt({ title: "Exact result", description: caption(peer) });
    if (condition === undefined) return;
    wake = { kind, blocked_on: peer.id, peer_rev: peer.root.rev!, condition };
  } else if (kind === "time") {
    const time = await dialog.prompt({ title: "Until", placeholder: "2 hours or YYYY-MM-DD HH:MM (local)" });
    if (time === undefined) return;
    const instant = when(time, Date.now());
    if (!instant?.exact || instant.at <= Date.now()) throw new Error("Use a future duration or local date and time.");
    wake = { kind, until: new Date(instant.at).toISOString() };
  } else wake = kind === "qa" ? { kind, qa_on: "desk" } : { kind: "manual" };
  if (!Schema.is(Wake)(wake)) throw new Error("Use one trimmed result line of 1–500 characters.");
  return { why, wake };
}

async function submit(context: Context, roster: Roster, sessionID: string, snooze: Choice) {
  if (expired(roster)) throw new Error("Review the project again.");
  const rpc = context.client.rpc(api);
  const commandID = `cmd_${crypto.randomUUID()}`;
  const { outcome } = await rpc
    .snooze({ commandID, sessionID, at: Date.now(), snooze })
    .catch(() => rpc.snoozeReceipt({ commandID }));
  context.ui.toast.show({
    message:
      outcome === "done"
        ? "Project Snooze updated"
        : outcome === "unknown"
          ? "Outcome unknown. Check the project before trying again."
          : "Not applied. Review the project again.",
    variant: outcome === "done" ? "success" : "warning",
  });
}

type Draft = { context: Context; view: View; owner: string; prior?: Full; why: string; wake: Wake };

function Preview(props: Draft) {
  const { context, view, owner, prior, why, wake } = props;
  const size = useTerminalDimensions();
  const groups = branches(view, owner, prior);
  const peer = wake.kind === "blocked" && wake.blocked_on;
  const out = (member: Member) => (member.id === peer ? "Wake peer" : member.out);
  const before = new Set(prior?.members);
  const origin = prior ? [...before] : groups[0].members.filter((row) => !out(row)).map(({ id }) => id);
  const [chosen, choose] = createSignal(new Set([...origin, owner]));
  const [selected, select] = createSignal(0);
  const rows = groups.flatMap((branch) => [branch, ...branch.members]);
  const allowed = (member: Member) => member.id !== owner && (!out(member) || chosen().has(member.id));
  const toggle = (row: Member | Branch) => {
    const members = ("members" in row ? row.members : [row]).filter(allowed);
    const next = new Set(chosen());
    const drop = members.every(({ id }) => next.has(id));
    for (const { id } of members)
      if (drop || out(view.rows.get(id)!)) next.delete(id);
      else next.add(id);
    choose(next);
  };
  const change = prior?.phase === "active";
  const confirm = prior?.phase === "proposed";
  const blocked = createMemo(
    () =>
      [...chosen()].some((id) => !view.rows.get(id)?.root.rev || id === peer) ||
      (change && [...before].some((id) => !view.rows.get(id)?.root.rev)),
  );
  const finish = () => {
    if (blocked()) return;
    const members = [...chosen()].map((id) => ({ id, rev: view.rows.get(id)!.root.rev! }));
    const ref = prior && { id: prior.id, revision: prior.revision };
    const action: Choice = confirm
      ? { action: "confirm", ...ref!, members }
      : { action: "start", ...(ref && { replace: ref }), why, wake, members };
    context.ui.dialog.clear();
    void submit(context, view.roster, owner, action).catch(() => failed(context));
  };
  let scroll: ScrollBoxRenderable | undefined;
  const move = (delta: number) => {
    const index = Math.min(rows.length - 1, Math.max(0, selected() + delta));
    select(index);
    scroll?.scrollChildIntoView(`pick-${index}`);
  };
  context.keymap.layer(() => ({
    mode: "modal",
    commands: [
      { bind: "up", run: () => move(-1) },
      { bind: "down", run: () => move(1) },
      { bind: "pageup", run: () => scroll?.scrollBy(-Math.max(1, scroll.height - 1)) },
      { bind: "pagedown", run: () => scroll?.scrollBy(Math.max(1, scroll.height - 1)) },
      { bind: "return", run: () => toggle(rows[selected()]) },
      { bind: "ctrl+y", run: finish },
    ],
  }));
  const text = () => context.theme.text;
  const timingOf = (value: Wake) => timing(value, (id) => label(view, id));
  return (
    <box paddingX={2} paddingY={1} height={Math.min(size().height - 6, rows.length * 2 + 14)}>
      <text fg={colors.brightBlue}>
        <b>
          {moon} {label(view, owner)}
        </b>
      </text>
      <scrollbox
        ref={(node) => {
          scroll = node;
        }}
        flexGrow={1}
        marginY={1}
      >
        <Show when={change}>
          <text fg={text().muted} wrapMode="word">{`− ${prior?.why} · ${prior && timingOf(prior.wake)}`}</text>
        </Show>
        <text fg={text().base} wrapMode="word">{`${change ? "+ " : ""}${why} · ${timingOf(wake)}`}</text>
        <For each={rows}>
          {(row, index) => {
            const branch = "members" in row;
            const count = () => (branch ? row.members.filter(({ id }) => chosen().has(id)).length : 0);
            const mark = () =>
              branch
                ? `${count()}/${row.members.length}`
                : out(row)
                  ? "×"
                  : change && chosen().has(row.id) !== before.has(row.id)
                    ? chosen().has(row.id)
                      ? "+"
                      : "−"
                    : chosen().has(row.id)
                      ? "✓"
                      : "○";
            return (
              <box
                id={`pick-${index()}`}
                marginTop={branch ? 1 : 0}
                onMouseUp={() => {
                  select(index());
                  toggle(row);
                }}
              >
                <text
                  fg={selected() === index() ? colors.brightBlue : branch ? text().muted : text().base}
                  wrapMode="word"
                >
                  {`${selected() === index() ? "›" : " "} ${mark()}  ${branch ? row.name : caption(row)}`}
                  {!branch && (
                    <span style={{ fg: colors.yellow }}>
                      {out(row) ? ` · ${out(row)}` : row.root.ready ? " · ▶" : ""}
                    </span>
                  )}
                </text>
                {!branch && (
                  <text fg={text().muted} wrapMode="word">
                    {detail(row, view)}
                  </text>
                )}
              </box>
            );
          }}
        </For>
      </scrollbox>
      <text fg={text().muted} wrapMode="word">
        Schedules, mail and running work can still start turns. {warning}
      </text>
      <box flexDirection="row" justifyContent="space-between">
        <text fg={text().muted}>↵ ✓ esc ×</text>
        <Action
          context={context}
          choice="compact"
          primary
          disabled={blocked()}
          label={`ctrl+y  ${change ? "Replace" : "Snooze"}  ${chosen().size}`}
          run={finish}
        />
      </box>
    </box>
  );
}

function detail({ session }: Member, view: View) {
  const role = roleOf(session);
  const wake = parked(session.metadata)?.wake;
  const waiting =
    wake?.kind === "blocked" && view.rows.has(wake.on) ? ` · ${label(view, wake.on)} · ${wake.condition ?? ""}` : "";
  return `     ${role ? roles[role].label : "—"} · ${session.location.directory}${wake ? ` · Park: ${wake.kind}` : ""}${waiting}`;
}

async function choose(context: Context, view: View, id: string, group?: Group) {
  const { roster } = view;
  const full = group && !("partial" in group) ? group : undefined;
  const dialog = context.ui.dialog;
  if (!group && view.rows.get(id)?.root.recovery) {
    context.ui.toast.show({
      variant: "warning",
      message: "Check the handoff. This release still needs an eligible recipient.",
    });
    return;
  }
  if (group) {
    const active = group.phase === "active";
    const pick = await dialog.select<string>({
      title: `${moon} ${label(view, id)}`,
      options: [
        ...(active ? [{ title: "Release this session", value: "member" }] : []),
        ...(full && active ? [{ title: `Release ${group.members.length}`, value: "group" }] : []),
        ...(full && roster.mode === "full" ? [{ title: active ? "Replace…" : "Review…", value: "review" }] : []),
        ...(!active ? [{ title: "Dismiss", value: "dismiss" }] : []),
      ],
    });
    if (!pick) return;
    if (pick !== "review") {
      const ref = { id: group.id, revision: group.revision };
      const scope = pick === "member" ? "member" : "group";
      const targets = scope === "member" ? [id] : group.members;
      const action = pick === "dismiss" ? "Dismiss" : "Release";
      if (
        !(await dialog.confirm({
          title: `${action} · ${targets.length}`,
          message: [
            ...(full ? [full.why, timing(full.wake, (peer) => label(view, peer))] : []),
            ...targets.map((target) => label(view, target)),
          ].join("\n"),
          label: { confirm: action, cancel: "Cancel" },
        }))
      )
        return;
      return submit(
        context,
        roster,
        id,
        pick === "dismiss" ? { ...ref, action: "dismiss" } : { ...ref, action: "release", scope },
      );
    }
  }
  if (roster.mode !== "full" || (group && !full)) return;
  const owner = full?.owner_id ?? id;
  const draft = full?.phase === "proposed" ? full : await terms(context, view, owner, full);
  if (!draft) return;
  dialog.show(() => (
    <Preview context={context} view={view} owner={owner} prior={full} why={draft.why} wake={draft.wake} />
  ));
  dialog.set({ size: "large", centered: true });
}

const failed = (context: Context) =>
  context.ui.toast.show({ message: "Project Snooze unavailable. Check the project again.", variant: "warning" });

export async function open(context: Context, target?: string) {
  try {
    const view = await read(context);
    const { roster, rows } = view;
    const items = roster.groups.flatMap((group) => {
      const partial = "partial" in group;
      const ids = group.phase === "proposed" ? [group.owner_id] : group.members;
      return ids.map((id) => ({
        category:
          group.phase === "proposed" ? "Waiting" : partial ? "Snoozing" : title(rows.get(group.owner_id)!.session),
        title: caption(rows.get(id)!),
        value: { id, group },
      }));
    });
    for (const row of rows.values()) {
      if (items.some(({ value }) => value.id === row.id)) continue;
      if (row.root.recovery)
        items.push({ category: "Check handoff", title: caption(row), value: { id: row.id, group: undefined! } });
      else if (own(row.session) && roster.mode === "full")
        items.push({ category: "Owners", title: caption(row), value: { id: row.id, group: undefined! } });
    }
    const found =
      items.find((item) => item.value.id === target)?.value ??
      (await context.ui.dialog.select({ title: "Project Snooze", options: items }));
    if (found) await choose(context, view, found.id, found.group);
  } catch (error) {
    if (error instanceof Error && /^Use (one|a future)/u.test(error.message))
      context.ui.toast.show({ variant: "warning", message: error.message });
    else failed(context);
  }
}
