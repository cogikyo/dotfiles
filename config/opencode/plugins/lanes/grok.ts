import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";

export type Ask = { name: string; pool: string | undefined };

const word = String.raw`("[^"]*"|'[^']*'|[^\s"'\`;|&<>()]+)`;
const call = new RegExp(String.raw`grok-bot/bot\.ts["']?\s+(?:--pool\s+${word}\s+)?ask\s+${word}`, "g");

const unquote = (value: string) => (/^(["']).*\1$/s.test(value) ? value.slice(1, -1) : value);

export function asks(command: string): Ask[] {
  return [...command.matchAll(call)].map(([, pool, name = ""]) => ({
    name: unquote(name),
    pool: pool === undefined ? undefined : unquote(pool),
  }));
}

async function picked(file: string) {
  const output = await readFile(file, "utf8").catch(() => "");
  return /^pool: (\S+)/m.exec(output)?.[1];
}

export async function show(ask: Ask, file: string, fail: (message: string) => void) {
  const pool = ask.pool ?? (await picked(file));
  const child = spawn("hyprd", ["grok-bot", ...(pool ? [pool] : [])], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  const collect = (chunk: Buffer) => {
    output = `${output}${chunk.toString()}`.slice(-1_024);
  };
  child.stdout.on("data", collect);
  child.stderr.on("data", collect);
  child.once("error", (cause) => fail(cause.message));
  child.once("close", (code) => {
    if (code !== 0 && code !== null) fail(output.trim() || `hyprd exited ${code}`);
  });
}
