import { existsSync } from "node:fs";
import { basename, join } from "node:path";
import { Plugin } from "@opencode/plugin";

const names = ["XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME"];

export default Plugin.define({
  id: "env",
  async setup(ctx) {
    await ctx.shell.hook("create.before", (shell) => {
      for (const name of names) {
        const host = shell.env[`HOST_${name}`];
        if (host === undefined) continue;
        delete shell.env[`HOST_${name}`];
        if (host) shell.env[name] = host;
        else delete shell.env[name];
      }
      // kitty's own variables lead to the terminal Cullyn answers cards in.
      for (const name of Object.keys(shell.env)) if (name.startsWith("KITTY_")) delete shell.env[name];
      const limited = join(import.meta.dir, "limit", basename(shell.shell));
      if (process.platform === "linux" && shell.env.PATH && existsSync(limited)) shell.shell = limited;
    });
  },
});
