import type { Plugin } from "@opencode/plugin/tui";
import { createEffect, createSignal, onCleanup } from "solid-js";
import { createStore, reconcile } from "solid-js/store";
import { api as sessions } from "../sessions/rpc.ts";
import { parse, type Workflow } from "./parse.ts";
import { occupant, phases, type Lane, type Phase, type Progress } from "./progress.ts";
import { api, type ReviewMarker, type State } from "./rpc.ts";
import { ready } from "./state.ts";

type Context = Plugin.Context;

export type Live = ReturnType<typeof live>;

export type Shown = {
  workflow: Workflow;
  progress: Omit<Progress, "frame">;
  agents: Record<number, string>;
};

const retry = 5000;

export function live(context: Context) {
  const rpc = context.client.rpc(api);
  const [states, setStates] = createStore<Record<string, State>>({});
  const listeners = new Set<(root: string) => void>();
  const asked = new Set<string>();
  const failures = new Set<string>();

  const fail = (error: unknown) => {
    const message = error instanceof Error ? error.message : JSON.stringify(error);
    if (failures.has(message)) return;
    failures.add(message);
    context.ui.toast.show({ variant: "error", title: "Workflow", message });
  };

  const stop = new AbortController();
  const latest = new Map<string, number>();
  const load = async (root: string): Promise<void> => {
    const ticket = (latest.get(root) ?? 0) + 1;
    latest.set(root, ticket);
    const current = () => latest.get(root) === ticket && !stop.signal.aborted;
    try {
      const state = await rpc.state({ sessionID: root });
      if (current()) setStates(root, reconcile(state));
    } catch (error) {
      const check = await rpc.reviews({ rootIDs: [root] }).catch(() => undefined);
      if (!check?.reviews.some((row) => row.root === root && row.status === "unconfirmed")) fail(error);
      await Bun.sleep(retry);
      if (current()) return load(root);
    }
  };

  const follow = async (): Promise<void> => {
    try {
      for await (const event of rpc.events.subscribe("changed", { signal: stop.signal })) {
        for (const refresh of listeners) refresh(event.data.root);
        if (asked.has(event.data.root)) void load(event.data.root);
      }
    } catch (error) {
      if (!stop.signal.aborted) fail(error);
    }
    if (stop.signal.aborted) return;
    await Bun.sleep(retry);
    for (const root of asked) void load(root);
    return follow();
  };

  const synced = new Set<string>();
  const lane = (sessionID: string): Lane | undefined => {
    if (context.data.session.status(sessionID) === "running") return "running";
    const session = context.data.session.get(sessionID);
    if (!session && !synced.has(sessionID)) {
      synced.add(sessionID);
      void context.data.session.sync(sessionID).catch(fail);
    }
    if (session?.outcome) return "idle";
  };

  const state = (sessionID: string) => {
    const root = context.data.session.root(sessionID);
    if (!asked.has(root)) {
      asked.add(root);
      void load(root);
    }
    return states[root];
  };

  const shown = (sessionID: string): Shown | undefined => {
    const { flow, goes } = state(sessionID) ?? {};
    if (!flow) return;
    const workflow = parse(flow.source);
    const phased = phases(flow, workflow.steps, ready(flow, workflow.steps), lane);
    return {
      workflow,
      progress: { ...flow, goes, phases: phased },
      agents: agents(context, lane, { workflow, links: flow.links, phased }),
    };
  };

  void follow();
  const stopProjects = context.client.rpc(sessions).events.on("snoozesChanged", () => {
    for (const root of asked) void load(root);
  });

  return {
    shown,
    snoozing: (sessionID: string) => state(sessionID)?.snoozing === true,
    review: (sessionID: () => string, overlayOpen: () => boolean) => notice(context, listeners, sessionID, overlayOpen),
    dispose: () => {
      stopProjects();
      stop.abort();
    },
  };
}

function notice(
  context: Context,
  listeners: Set<(root: string) => void>,
  sessionID: () => string,
  overlayOpen: () => boolean,
) {
  const [marker, setMarker] = createSignal<ReviewMarker>();
  const rpc = context.client.rpc(api);
  createEffect(() => {
    const root = sessionID();
    setMarker(undefined);
    if (context.data.session.root(root) !== root) return;
    let ticket = 0;
    const load = async () => {
      const current = ++ticket;
      const result = await rpc.reviews({ rootIDs: [root] }).catch(() => undefined);
      if (result && current === ticket) setMarker(result.reviews.find((row) => row.root === root));
    };
    const refresh = (id: string) => {
      if (id === root) void load();
    };
    listeners.add(refresh);
    const offs = [
      context.data.on("server.connected", () => void load()),
      context.data.on("plugin.updated", () => void load()),
      ...(
        [
          "session.inbox.enqueued",
          "session.inbox.delivered",
          "session.inbox.cancelled",
          "session.moved",
          "session.metadata.updated",
          "session.agent.selected",
          "session.renamed",
          "session.revert.staged",
          "session.archived",
          "session.deleted",
        ] as const
      ).map((type) => context.data.on(type, ({ data }) => refresh(data.sessionID))),
    ];
    void load();
    onCleanup(() => {
      ticket++;
      listeners.delete(refresh);
      offs.forEach((off) => off());
    });
  });
  return () => {
    const row = marker();
    if (!row || row.root !== sessionID()) return;
    if (
      !overlayOpen() &&
      row.status === "interrupted" &&
      context.data.session.message
        .list(row.root)
        .some(
          (message) =>
            message.type === "synthetic" &&
            message.description &&
            message.metadata?.source === "workflow" &&
            message.metadata.formID === row.formID &&
            (message.metadata.state === "interrupted" || message.metadata.state === "withdrawn"),
        )
    )
      return;
    return row.status;
  };
}

function agents(
  context: Context,
  lane: (sessionID: string) => Lane | undefined,
  { workflow, links, phased }: { workflow: Workflow; links: Record<string, number>; phased: Record<number, Phase> },
) {
  return Object.fromEntries(
    workflow.steps.flatMap(({ n, owner }) => {
      const id = occupant(links, n, phased[n], lane);
      if (!id) return [];
      const agent =
        owner.kind === "lane" && owner.role ? `${owner.role}/${owner.scope}` : context.data.session.get(id)?.agent;
      return agent ? [[n, agent]] : [];
    }),
  );
}
