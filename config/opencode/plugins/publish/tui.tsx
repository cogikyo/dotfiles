import { Plugin } from "@opencode/plugin/tui";
import { Publish } from "./card.tsx";
import { openQueue } from "./queue.tsx";

export default Plugin.define({
  id: "publish",
  setup(context) {
    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "publish.queue",
          title: "Release Queue",
          description: "See Deploy reviews, blockers and recent outcomes across sessions",
          group: "Session",
          palette: true,
          run: () => openQueue(context),
        },
      ],
    }));
    context.ui.slot({
      append: "session.composer.top",
      render: (input) => <Publish context={context} sessionID={input.sessionID} />,
    });
  },
});
