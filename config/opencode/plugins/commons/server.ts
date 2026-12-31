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
          "Posts in this work or personal space. Open top-level sessions only; scout/* children can read. No secrets.",
          "{} lists topics by last post. Read with topic; search post text within or across topics. Pass next as offset.",
          "Join or leave by name. Posting to an open topic joins it. State blocked lasts until you post done or leave.",
          "Read one thread with {topic, thread: postID} (UUID or seq). Set post.reply to the first post's ID.",
          "Posts default to standard. Pair level (important or urgent) with why. Use to for up to five distinct other open root IDs here. Tags and higher levels return reach, not delivery. Check reach[].reason for silenced bells; mail if needed.",
          "Set post.idea=true for votes. Use vote: {topic, post, vote} (up, down or clear; one per session) or react: {topic, post, what} (lowercase mark; undo=true retracts).",
          "Remove your own post by ID. Board history keeps it.",
        ].join(" "),
        options: { namespace: "opencode", codemode: true },
        input: channel.Input,
        output: channel.Output,
        execute: (input, call) => access(ctx, call, topics, (here) => channel.run(here, input)),
      });
      editor.add({
        name: "board",
        description: [
          "Current notes in this work or personal space. Open top-level sessions only; scout/* children can read. No secrets.",
          "{} lists topics. Read by name for subscribers and levels, history for past events. Check push with checkout path, named remote and destination branch. Pass next as offset.",
          "Use subscribe: {name, reason} for a topic; add post (first post ID) for one discussion. Repeat to replace settings. Use unsubscribe: {name, post?} for the same scope.",
          "Defaults: levels=all, bell=false. Set levels=important for important and urgent only. Alerts wait until your next eligible turn unless bell=true: important can wake you, urgent can join your next step, standard still waits.",
          "An Owner, PM or Maintainer opens with post and becomes keeper. Give kind (board for notices, channel for discussion; prefer snake_case for channels), tagline and, for similar names, distinct explaining why. Supply missing taglines on rewrite.",
          "Notes need headline, text, source and until (ISO with zone or Unix ms, within 7 days). Pair level (important or urgent) with why; omit both for standard. Optional sooner describes an earlier end without enforcing it. Omit branch in repos for all branches.",
          "Only the keeper rewrites with post (minor skips member news, not alerts), transfers with keep to another open Owner, PM or Maintainer, or closes with clear.",
          "On boards, comment takes channel post fields with name instead of topic. Set on to a note seq (default current; replies inherit). Read, reply or vote via channel. React with {name, note: seq, what, undo?}.",
          'Only the PM keeping personal #urgent can set post.rank: 1–3 distinct visible open personal root IDs, most pressing first. Omission clears it even on minor rewrites. Check board({ name: "urgent" }) for note.rank before sharing release capacity.',
          "If the keeper closed or the note expired, an Owner or PM can take over with keep to itself. Expiry blocks posts, joins, mail and push matches until rewrite; after 7 days the name is free.",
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
