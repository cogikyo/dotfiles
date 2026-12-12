import { Schema } from "effect";
import { quote } from "../guard/shell.ts";

export const Flag = Schema.Struct({
  arg: Schema.Int,
  kind: Schema.String,
  path: Schema.optionalKey(Schema.String),
  target: Schema.optionalKey(Schema.Int),
  name: Schema.optionalKey(Schema.String),
});
export type Flag = typeof Flag.Type;

export const Shown = Schema.Struct({
  argv: Schema.Array(Schema.String),
  exe: Schema.String,
  flags: Schema.Array(Flag),
  expires: Schema.Int,
});

export const Stored = Schema.Struct({
  ...Shown.fields,
  id: Schema.String,
  claim: Schema.Struct({ reason: Schema.String }),
});
export type Stored = typeof Stored.Type;

export const Waiting = Schema.Struct({ phase: Schema.Literal("pending"), id: Schema.String, ...Shown.fields });
export type Waiting = typeof Waiting.Type;

export const words: Readonly<Record<string, string>> = {
  "exe-writable": "agents can change what this runs",
  "arg-writable": "argument names a path agents can change",
  interpreter: "runs a shell or interpreter",
  wrapper: "runs another command",
  env: "sets an environment variable",
  "template-unit": "systemctl template instance",
  reboot: "reboots or powers off; the machine waits at the disk-unlock prompt",
};

export function explain(flag: Flag, argv: readonly string[]) {
  const detail = flag.path ?? flag.name ?? argv[flag.arg];
  return `${words[flag.kind] ?? flag.kind}${detail ? ` (${detail})` : ""}`;
}

export function command(argv: readonly string[]) {
  return argv.map((token) => (/^[\w@%+=:,./-]+$/u.test(token) ? token : quote(token))).join(" ");
}

export const approver = (id: string) => `/usr/bin/sudo -k /usr/local/bin/turnkey approve ${id}`;
