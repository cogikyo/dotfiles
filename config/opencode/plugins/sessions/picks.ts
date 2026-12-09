export const pool = "claude";

export const picks = [
  { providerID: pool, modelID: "claude-opus-5-5", label: "Opus", variant: "xhigh" },
  { providerID: pool, modelID: "claude-fable-5-2", label: "Fable", variant: "high" },
  { providerID: "gemini", modelID: "gemini-4-neon", label: "Neon", variant: "xhigh" },
  { providerID: "gemini", modelID: "gemini-4-carbon", label: "Carbon", variant: "high" },
  { providerID: "openai", modelID: "gpt-6.2-astra", label: "Astra", variant: "high" },
] as const;
