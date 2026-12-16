import { claudeAccounts } from "../anthropic/accounts.ts";

export type UsageProviderSpec = {
  id: string;
  label: string;
  staleAfterMS: number;
  host?: string;
  overclock?: false;
  placeholders?: readonly string[];
  required?: readonly string[];
  protected?: boolean;
};
export const usageProviders = {
  openai: {
    id: "openai",
    label: "OpenAI [Cogikyo]",
    staleAfterMS: 2 * 60_000,
    required: ["W"],
    protected: false,
  },
  openaiTrend: {
    id: "openai-trend",
    label: "OpenAI [Trend]",
    staleAfterMS: 2 * 60_000,
    required: ["H", "W"],
    protected: true,
    overclock: false,
  },
  anthropic: {
    id: claudeAccounts.trend.id,
    label: claudeAccounts.trend.label,
    staleAfterMS: 10 * 60_000,
  },
  anthropicPersonal: {
    id: claudeAccounts.cogikyo.id,
    label: claudeAccounts.cogikyo.label,
    staleAfterMS: 10 * 60_000,
  },
  anthropicCullyn: {
    id: claudeAccounts.cullyn.id,
    label: claudeAccounts.cullyn.label,
    staleAfterMS: 10 * 60_000,
  },
  agy: {
    id: "agy",
    label: "Gemini [Cogikyo]",
    staleAfterMS: 10 * 60_000,
    overclock: false,
  },
  colab: {
    id: "colab",
    label: "Colab [Cogikyo]",
    staleAfterMS: 10 * 60_000,
    host: "agy",
    overclock: false,
    placeholders: ["C"],
  },
  xai: {
    id: "xai",
    label: "xAI [Cogikyo]",
    staleAfterMS: 10 * 60_000,
  },
  cursor: {
    id: "cursor",
    label: "Cursor [Trend]",
    staleAfterMS: 10 * 60_000,
  },
  opencodeGo: {
    id: "opencode-go",
    label: "OpenCode [Trend]",
    staleAfterMS: 2 * 60_000,
  },
} as const satisfies Record<string, UsageProviderSpec>;
export const usageProviderList: UsageProviderSpec[] = Object.values(usageProviders);

export function usageProvider(providerID: string) {
  return usageProviderList.find((provider) => provider.id === providerID);
}
