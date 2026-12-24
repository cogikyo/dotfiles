import path from "node:path";

const script = path.join(import.meta.dirname, "window.sh");

export function desktop(): { readonly kitty: string } | { readonly error: string } {
  if (!process.env.WAYLAND_DISPLAY && !process.env.DISPLAY) {
    return { error: "the OpenCode server has no WAYLAND_DISPLAY or DISPLAY, so it cannot open a terminal window" };
  }
  const kitty = Bun.which("kitty");
  if (!kitty) return { error: "kitty is not on the OpenCode server's PATH, so it cannot open a terminal window" };
  return { kitty };
}

type Window = { title: string; args: readonly string[]; cwd: string; signal?: AbortSignal };

export function window(kitty: string, { title, args, cwd, signal }: Window) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("KITTY_")));
  return Bun.spawn(
    [
      kitty,
      "--class",
      "opencode-terminal",
      "--title",
      title,
      "-o",
      "allow_remote_control=no",
      "-o",
      "listen_on=none",
      "-e",
      "bash",
      script,
      ...args,
    ],
    { cwd, env, stdin: "ignore", stdout: "ignore", stderr: "pipe", signal },
  );
}
