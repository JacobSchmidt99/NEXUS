import type { ProviderId } from "./types";

export type ModelSpec = {
  id: string;
  label: string;
  short: string;
};

export type ProviderSpec = {
  id: ProviderId;
  label: string;
  kind: "openai" | "anthropic";
  url: string;
  models: ModelSpec[];
};

export const CATALOG: Record<ProviderId, ProviderSpec> = {
  openrouter: {
    id: "openrouter",
    label: "OpenRouter",
    kind: "openai",
    url: "https://openrouter.ai/api/v1/chat/completions",
    models: [
      { id: "anthropic/claude-fable-5.2", label: "Claude Fable 5.2", short: "Claude" },
      { id: "google/gemini-4-neon", label: "Gemini 4 Neon", short: "Gemini" },
      { id: "x-ai/grok-4.7", label: "Grok 4.7", short: "Grok" },
      { id: "openai/gpt-6.3-astra", label: "GPT-6.3 Astra", short: "GPT" },
    ],
  },
  xai: {
    id: "xai",
    label: "xAI",
    kind: "openai",
    url: "https://api.x.ai/v1/chat/completions",
    models: [{ id: "grok-4.7", label: "Grok 4.7", short: "Grok" }],
  },
  openai: {
    id: "openai",
    label: "OpenAI",
    kind: "openai",
    url: "https://api.openai.com/v1/chat/completions",
    models: [{ id: "gpt-6.3-astra", label: "GPT-6.3 Astra", short: "GPT" }],
  },
  anthropic: {
    id: "anthropic",
    label: "Anthropic",
    kind: "anthropic",
    url: "https://api.anthropic.com/v1/messages",
    models: [{ id: "claude-fable-5-2", label: "Claude Fable 5.2", short: "Claude" }],
  },
  gemini: {
    id: "gemini",
    label: "Gemini",
    kind: "openai",
    url: "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
    models: [{ id: "gemini-2.5-flash", label: "Gemini 2.5 Flash", short: "Flash" }],
  },
};

export function modelSpec(provider: ProviderId, model: string): ModelSpec | undefined {
  return CATALOG[provider].models.find((item) => item.id === model);
}

export function defaultModel(provider: ProviderId): ModelSpec {
  return CATALOG[provider].models[0];
}

export function laneLabel(provider: ProviderId, model: string): string {
  const spec = modelSpec(provider, model);
  return `${CATALOG[provider].label} · ${spec?.short ?? model}`;
}
