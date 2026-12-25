export const resume = "evalResume";

/** Bun can drop idle Unix socket requests despite its types. */
export const patient: object = { idleTimeout: 0 };

export const words = (content: unknown) =>
  typeof content === "string"
    ? content
    : ((content ?? []) as { text?: string; mime?: string }[]).map((part) => part.text ?? `[${part.mime}]`).join("\n");

export type Call = { sessionID: string; messageID: string; id: string; tool: string; input: any; codemode: boolean };

export type Real = { text: string; failed: boolean; output?: unknown };

export type Said = { text: string; output?: unknown; metadata?: Record<string, unknown> } | { error: string };

export type Verdict = { by: "real" } | { by: "stub" | "simulated" | "real"; said: Said };

export type Listed = {
  id: string;
  name: string;
  namespace?: string;
  description: string;
  codemode: boolean;
  input: object;
  output?: object;
};

export type World = (call: Call, real?: Real) => Verdict | Promise<Verdict>;
