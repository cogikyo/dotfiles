import { Schema } from "effect";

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
