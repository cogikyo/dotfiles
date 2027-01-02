export const pool = "claude";

export const astra = { providerID: "openai", modelID: "gpt-6.3-astra", label: "Astra", variant: "xhigh" } as const;
export const opus = { providerID: pool, modelID: "claude-opus-5-6", label: "Opus", variant: "xhigh" } as const;

export const fallback = [
  opus,
  astra,
  { providerID: "agy", modelID: "gemini-4-neon", label: "Neon", variant: "xhigh" },
] as const;

export const picks = [
  ...fallback,
  { providerID: "xai", modelID: "grok-4.7", label: "Grok 4.7", variant: "high" },
] as const;
