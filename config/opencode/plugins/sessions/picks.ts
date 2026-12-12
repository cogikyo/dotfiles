export const pool = "claude";

export const picks = [
  { providerID: "openai", modelID: "gpt-6.3-astra", label: "Astra", variant: "xhigh" },
  { providerID: "agy", modelID: "gemini-4-neon", label: "Neon", variant: "xhigh" },
  { providerID: pool, modelID: "claude-opus-5-5", label: "Opus", variant: "xhigh" },
] as const;
