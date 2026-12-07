import { createConnection } from "node:net";

export const SOCKET = "/tmp/hyprd.sock";
const REQUEST_MS = 2_000;

const hyprland =
  process.env.XDG_RUNTIME_DIR && process.env.HYPRLAND_INSTANCE_SIGNATURE
    ? `${process.env.XDG_RUNTIME_DIR}/hypr/${process.env.HYPRLAND_INSTANCE_SIGNATURE}/.socket.sock`
    : undefined;

export function request(path: string, command: string, ms = REQUEST_MS) {
  return new Promise<string>((resolve, reject) => {
    let body = "";
    const socket = createConnection(path);
    socket.setEncoding("utf8");
    const timer = setTimeout(() => socket.destroy(), ms);
    socket.on("data", (chunk: string) => (body += chunk));
    socket.on("error", reject);
    socket.on("close", () => {
      clearTimeout(timer);
      resolve(body);
    });
    socket.write(command);
  });
}

export async function locked() {
  if (!hyprland) return undefined;
  const body = await request(hyprland, "j/locked").catch(() => "");
  let state: unknown;
  try {
    state = JSON.parse(body);
  } catch {
    return undefined;
  }
  if (typeof state !== "object" || state === null || !("locked" in state) || typeof state.locked !== "boolean")
    return undefined;
  return state.locked;
}
