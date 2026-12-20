import type { Plugin } from "@opencode/plugin/tui";
import { createEffect, createSignal, onCleanup } from "solid-js";
import { api } from "./rpc.ts";

const watched = [
  `rpc.${api.id}.changed`,
  "session.inbox.enqueued",
  "session.inbox.delivered",
  "session.inbox.cancelled",
] as const;

const reset = ["session.renamed", "session.deleted", "server.connected", "plugin.updated"] as const;

export function live<T>(context: Plugin.Context, read: (signal: AbortSignal) => Promise<T> | undefined) {
  const [value, setValue] = createSignal<T>();
  createEffect(() => {
    let current: AbortController | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = () => {
      timer = undefined;
      const controller = new AbortController();
      current = controller;
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]);
      const request = read(signal);
      if (!request) return;
      void request
        .catch(() => undefined)
        .then((next) => !controller.signal.aborted && setValue(() => (signal.aborted ? undefined : next)));
      return true;
    };
    setValue(undefined);
    if (!load()) return;
    const refresh = () => {
      current?.abort();
      timer ??= setTimeout(load, 300);
    };
    const offs = [
      ...watched.map((type) => context.data.on(type, refresh)),
      ...reset.map((type) =>
        context.data.on(type, () => {
          setValue(undefined);
          refresh();
        }),
      ),
    ];
    onCleanup(() => {
      current?.abort();
      clearTimeout(timer);
      offs.forEach((off) => off());
    });
  });
  return value;
}
