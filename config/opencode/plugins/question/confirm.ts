import { readdir, readFile, readlink } from "node:fs/promises";
import { connect } from "node:net";
import { isDeepStrictEqual } from "node:util";
import type { Via } from "./rpc.ts";
import { socket } from "./sent.ts";

const unit = "ganglia-opencode.service";
const patience = 5_000;
const listening = "00010000";

export type Claim = { readonly via: typeof Via.Type; readonly ref: string };

/** Whether this process, and no other, listens on an abstract socket. Nobody else can put a socket in its descriptors. */
async function holds(pid: number, name: string) {
  const path = name.replace("\0", "@");
  const rows = (await readFile("/proc/net/unix", "utf8"))
    .split("\n")
    .map((row) => row.trim().split(/\s+/u))
    .filter((row) => row[7] === path && row[3] === listening);
  if (rows.length !== 1) return false;
  const fds = await readdir(`/proc/${pid}/fd`);
  const links = await Promise.all(fds.map((fd) => readlink(`/proc/${pid}/fd/${fd}`).catch(() => "")));
  return links.includes(`socket:[${rows[0][6]}]`);
}

async function stat(pid: number) {
  const text = await readFile(`/proc/${pid}/stat`, "utf8");
  const [, parent, , leader] = text.slice(text.lastIndexOf(")") + 2).split(" ");
  return { parent: Number(parent), leader: Number(leader) };
}

/** Whether a process runs in a terminal of the session that holds the screen and keyboard. cardrun/seat.go in cogikyo applies the same rule. */
async function seated(pid: number) {
  const { leader } = await stat(pid);
  const { parent } = await stat(leader);
  const session = /\/session-(\w+)\.scope/u.exec(await readFile(`/proc/${parent}/cgroup`, "utf8"))?.[1];
  return !!session && (await readFile(`/run/systemd/sessions/${session}`, "utf8")).includes("\nSEAT=seat0\n");
}

async function relay() {
  const proc = Bun.spawn(["systemctl", "--user", "show", "--value", "-p", "MainPID", unit], { stdout: "pipe" });
  return Number(await new Response(proc.stdout).text());
}

async function ask(name: string, ref: string) {
  const peer = connect(name);
  peer.setTimeout(patience, () => peer.destroy(new Error("no answer")));
  let text = "";
  peer.setEncoding("utf8");
  peer.once("connect", () => peer.write(`${JSON.stringify({ ref })}\n`));
  for await (const chunk of peer) text += chunk;
  return (JSON.parse(text) as { input?: unknown }).input;
}

/** Whether the app an answer names really sent exactly this. `via` alone is only what the caller says. */
export async function confirmed(input: Claim) {
  const desk = /^tui\.(\d+)\./u.exec(input.ref);
  if (!!desk !== (input.via === "tui")) return false;
  const pid = desk ? Number(desk[1]) : await relay();
  const name = desk ? socket(input.ref) : "\0ganglia-opencode-answers";
  if (!pid || (desk && !(await seated(pid))) || !(await holds(pid, name))) return false;
  const sent = await ask(name, input.ref);
  return isDeepStrictEqual(sent, JSON.parse(JSON.stringify(input))) && holds(pid, name);
}
