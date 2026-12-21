import { isProvider, type ChatMessage, type PhaseName, type ProviderId } from "./types";

export type CardState = "live" | "done" | "error" | "stopped";

export type Card = {
  id: string;
  provider: ProviderId | null;
  model: string;
  label: string;
  phase: PhaseName;
  text: string;
  state: CardState;
  note?: string;
  input?: number;
  output?: number;
};

export type Exchange = {
  id: string;
  prompt: string;
  collaborate: boolean;
  cards: Card[];
};

function record(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object") return null;
  return value as Record<string, unknown>;
}

function phaseOf(value: unknown): PhaseName {
  if (value === "draft" || value === "critique" || value === "final" || value === "chat") return value;
  return "chat";
}

export function applySse(exchange: Exchange, event: string, data: unknown): Exchange {
  const payload = record(data);

  if (event === "phase" && payload && Array.isArray(payload.lanes)) {
    const phase = phaseOf(payload.phase);
    const additions: Card[] = [];
    for (const lane of payload.lanes) {
      const row = record(lane);
      if (!row || !isProvider(row.provider)) continue;
      const id = `${phase}:${row.provider}`;
      if (exchange.cards.some((card) => card.id === id) || additions.some((card) => card.id === id)) continue;
      additions.push({
        id,
        provider: row.provider,
        model: typeof row.model === "string" ? row.model : "",
        label: typeof row.label === "string" ? row.label : row.provider,
        phase,
        text: "",
        state: "live",
      });
    }
    return additions.length ? { ...exchange, cards: [...exchange.cards, ...additions] } : exchange;
  }

  if ((event === "delta" || event === "done" || event === "error") && payload) {
    if (!isProvider(payload.provider)) {
      if (event !== "error") return exchange;
      const message = typeof payload.message === "string" ? payload.message : "Request failed";
      return {
        ...exchange,
        cards: [
          ...exchange.cards,
          {
            id: `error:${exchange.cards.length}`,
            provider: null,
            model: "",
            label: "NEXUS",
            phase: "chat",
            text: "",
            state: "error",
            note: message,
          },
        ],
      };
    }
    const phase = phaseOf(payload.phase);
    const id = `${phase}:${payload.provider}`;
    let cards = exchange.cards;
    let card = cards.find((item) => item.id === id);
    if (!card) {
      card = {
        id,
        provider: payload.provider,
        model: typeof payload.model === "string" ? payload.model : "",
        label: typeof payload.label === "string" ? payload.label : payload.provider,
        phase,
        text: "",
        state: "live",
      };
      cards = [...cards, card];
    }
    const next: Card = { ...card };
    if (event === "delta" && typeof payload.text === "string") next.text += payload.text;
    if (event === "done") {
      next.state = "done";
      if (typeof payload.input === "number") next.input = payload.input;
      if (typeof payload.output === "number") next.output = payload.output;
    }
    if (event === "error") {
      next.state = "error";
      next.note = typeof payload.message === "string" ? payload.message : "Request failed";
    }
    return { ...exchange, cards: cards.map((item) => (item.id === id ? next : item)) };
  }

  if (event === "stopped") {
    return {
      ...exchange,
      cards: exchange.cards.map((card) => (card.state === "live" ? { ...card, state: "stopped", note: "Stopped" } : card)),
    };
  }

  return exchange;
}

export function historyForProvider(exchanges: Exchange[], provider: ProviderId): ChatMessage[] {
  const messages: ChatMessage[] = [];
  for (const exchange of exchanges) {
    const answer = exchange.collaborate
      ? exchange.cards.find((card) => card.phase === "final" && card.state === "done" && card.text.trim())
      : exchange.cards.find((card) => card.provider === provider && card.state === "done" && card.text.trim());
    if (!answer) continue;
    messages.push({ role: "user", content: exchange.prompt });
    messages.push({ role: "assistant", content: answer.text });
  }
  return messages.slice(-20);
}
