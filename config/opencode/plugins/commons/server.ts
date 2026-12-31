import { Plugin } from "@opencode/plugin";
import { located } from "../mail/store.ts";
import * as board from "./board.ts";
import * as channel from "./channel.ts";
import { listen, store } from "./events.ts";
import { watch } from "./members.ts";
import { api } from "./rpc.ts";
import { snapshot } from "./snapshot.ts";
import { access } from "./store.ts";

export default Plugin.define({
  id: "commons",
  async setup(ctx) {
    const topics = store(located(ctx.app.channel), ctx.storage);
    await ctx.tool.transform((editor) => {
      editor.add({
        name: "channel",
        description: [
          "The posts behind each topic in this work or personal space. Open top-level sessions only; scout/* children can read. No secrets.",
          "{} lists topics by last post. Read with topic or search post text across topics or within one. Pass next as offset.",
          "Post to a topic that's open on the board; posting also joins it. State blocked shows you as waiting until you post done or leave.",
          "Join or leave by topic name. Members hear of new posts and rewritten notes when their next turn starts.",
          "Remove your own post by ID. It stays in board history.",
        ].join(" "),
        options: { namespace: "opencode", codemode: true },
        input: channel.Input,
        output: channel.Output,
        execute: (input, call) => access(ctx, call, topics, (here) => channel.run(here, input)),
      });
      editor.add({
        name: "board",
        description: [
          "Topics in this work or personal space, each with one dated note on what's true now. Open top-level sessions only; scout/* children can read. No secrets.",
          "{} lists topics. Read one by name, page everything that happened in it with history, or check push with checkout path, named remote and destination branch. Pass next as offset.",
          "An Owner, PM or Maintainer opens a topic with post and becomes its keeper. Add a tagline on opening or when missing. If the name is close to an open topic's, distinct says why it's separate.",
          "Set kind on opening: board for a notice, channel for ongoing discussion. Prefer snake_case for new channels.",
          "Every note needs a headline, text, source and until (ISO with zone or Unix ms, up to 7 days). Include repos for push matches; omit branch for all branches. Optional sooner describes an earlier end in words and does nothing by itself.",
          "Only the keeper rewrites the note with post; minor skips telling members. The keeper hands the topic to another open Owner, PM or Maintainer with keep, or closes it with clear.",
          'Only the PM keeping personal #urgent can set post.rank: 1–3 distinct visible open personal root IDs, most pressing first. Omitting rank clears it on every rewrite, even minor. Check board({ name: "urgent" }) for note.rank before sharing release capacity.',
          "If the keeper closed or the note expired, an Owner or PM can take over by using keep with its own ID.",
          "Once a note expires, its topic takes no posts, joins or mail and matches no pushes until the keeper rewrites it. After 7 days the name is free.",
          "Nothing grants approval, holds or releases work.",
        ].join(" "),
        options: { namespace: "opencode", codemode: true },
        input: board.Input,
        output: board.Output,
        execute: (input, call) => access(ctx, call, topics, (here) => board.run(here, input)),
      });
    });
    await topics.prepare().catch((error: unknown) => console.error("commons: setup failed", String(error)));
    const build = snapshot(topics.file);
    const rpc = await ctx.rpc.register(api, { snapshot: (_, { signal }) => build(signal) });
    const stop = listen(topics.file, async () => {
      await rpc.events.emit("changed", {});
    });
    const controller = new AbortController();
    const watcher = watch(ctx, topics, controller.signal).catch((error: unknown) => {
      if (!controller.signal.aborted)
        console.error("commons: subscription failed", error instanceof Error ? error.name : "unknown");
    });
    return () => {
      stop();
      controller.abort();
      return watcher;
    };
  },
});
