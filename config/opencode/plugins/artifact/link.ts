import type { Plugin } from "@opencode/plugin/tui";
import { spawn } from "node:child_process";
import { hover } from "../context/section.tsx";

type Context = Plugin.Context;

export const tint = (context: Context, over: boolean) =>
  over ? hover : context.theme.hue.interactive[context.themeMode === "light" ? 300 : 200];

export function open(context: Context, link: string) {
  const child = spawn("xdg-open", [link], { detached: true, stdio: "ignore" });
  child.once("error", (error) =>
    context.ui.toast.show({ title: "Open failed", message: error.message || link, variant: "error" }),
  );
  child.once("exit", (code) => {
    if (code)
      context.ui.toast.show({ title: "Open failed", message: `xdg-open exited ${code}: ${link}`, variant: "error" });
  });
  child.unref();
}
