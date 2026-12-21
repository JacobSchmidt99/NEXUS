export const PROVIDERS = ["openrouter", "xai", "openai", "anthropic", "gemini"] as const;

export type ProviderId = (typeof PROVIDERS)[number];

export type PhaseName = "chat" | "draft" | "critique" | "final";

export type ChatMessage = {
  role: "user" | "assistant";
  content: string;
};

export type PublicModel = {
  id: string;
  label: string;
  short: string;
};

export type PublicProvider = {
  id: ProviderId;
  label: string;
  connected: boolean;
  source: "env" | "session" | null;
  env: boolean;
  models: PublicModel[];
};

export type UsageRow = {
  id: ProviderId;
  label: string;
  input: number;
  output: number;
};

export type PublicSession = {
  providers: PublicProvider[];
  connectedCount: number;
  usage: UsageRow[];
};

export type SessionData = {
  id: string;
  keys: Partial<Record<ProviderId, string>>;
  usage: Partial<Record<ProviderId, { input: number; output: number }>>;
};

export function isProvider(value: unknown): value is ProviderId {
  return typeof value === "string" && (PROVIDERS as readonly string[]).includes(value);
}
