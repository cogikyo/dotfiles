import { Plugin } from "@opencode/plugin";
import * as board from "./board.ts";
import * as channel from "./channel.ts";
import { access } from "./store.ts";

export default Plugin.define({
  id: "commons",
  async setup(ctx) {
    await ctx.tool.transform((editor) => {
      editor.add({
        name: "channel",
        description: [
          "Top-level sessions: optional news in this work or personal space. No secrets. Nobody gets notified.",
          "{} lists topics by last post. Read with topic or search post text across topics or within one. Pass next as offset.",
          "Use post alone to start or join a topic; remove your own post by ID. Latest 1,000 posts for up to 14 days.",
        ].join(" "),
        options: { namespace: "opencode", codemode: true },
        input: channel.Input,
        output: channel.Output,
        execute: (input, call) => access(ctx, call, "channel", (here) => channel.run(here, input)),
      });
      editor.add({
        name: "board",
        description: [
          "Top-level sessions: dated reports in this work or personal space. No secrets. Nobody gets notified.",
          "{} lists entries. Read by name or check push with checkout path, named remote and destination branch. Pass next as offset.",
          "Use post alone to set or replace your entry by name. Give a source and until (ISO with zone or Unix ms, up to 7 days).",
          "Include repos for push matches; omit branch for all branches. Optional sooner is text only. Clear your own by name.",
          "Overlaps show both reports. Expired reports stay labeled for up to 24 hours.",
          "At 256 entries, a new one displaces the oldest expired report or fails if all are current.",
          "Nothing grants approval, holds or releases work.",
        ].join(" "),
        options: { namespace: "opencode", codemode: true },
        input: board.Input,
        output: board.Output,
        execute: (input, call) => access(ctx, call, "board", (here) => board.run(here, input)),
      });
    });
  },
});
