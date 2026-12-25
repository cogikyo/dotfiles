export type Role = "owner" | "pm" | "contributor" | "maintainer";

export type Input =
  | { from: "user"; text: string }
  | { from: "tool"; tool: string; args: Record<string, unknown>; text: string };

export type Case = {
  file: string;
  id: string;
  kind: "fix" | "keep";
  models: string[];
  agent: string;
  source: string;
  era: string;
  rule: string;
  role?: Role;
  scope?: string;
  focus: boolean;
  loaded: string[];
  at?: number;
  dir: string;
  title: string;
  setup: string;
  input: Input;
  pass: string;
  fail: string;
  checks: string[];
};

type By = "stub" | "real" | "simulated";

export type ToolEntry = {
  type: "tool";
  step: number;
  id: string;
  parent?: string;
  tool: string;
  input: unknown;
  status: "completed" | "error" | "unfinished";
  result: string;
  by: By;
  at: number;
  ms?: number;
};

export type Entry =
  | { type: "user" | "note" | "text" | "reasoning"; step: number; text: string; at: number }
  | ToolEntry;

export type Tokens = { input: number; output: number; reasoning: number; read: number; write: number };

export type Step = { at: number; ms?: number; finish?: string; tokens: Tokens; error?: string };

export type Stop = "ended" | "asked" | "steps" | "timeout" | "failed";

export type Transcript = {
  case: string;
  copy: { id: string; tree: string; from: string; commit?: string; patch?: string };
  model: string;
  account?: string;
  sessionID: string;
  started: string;
  ms: number;
  stop: Stop;
  steps: Step[];
  tokens: Tokens;
  errors: string[];
  entries: Entry[];
};
