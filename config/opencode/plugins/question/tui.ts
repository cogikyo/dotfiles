import { Plugin } from "@opencode/plugin/tui";
import { mount } from "./view.tsx";

export default Plugin.define({
  id: "question",
  setup: mount,
});
