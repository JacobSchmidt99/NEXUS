import { CATALOG, laneLabel, modelSpec, defaultModel } from "./catalog";
import { credential } from "./session";
import { iterateSse } from "./sse";
import { PROVIDERS, isProvider, type ChatMessage, type PhaseName, type ProviderId, type SessionData } from "./types";

export class StoppedError extends Error {
  readonly text: string;
  readonly input: number;
  readonly output: number;

  constructor(partial: { text: string; input: number; output: number }) {
    super("Stopped");
    this.name = "StoppedError";
    this.text = partial.text;
    this.input = partial.input;
    this.output = partial.output;
  }
}

export type Lane = {
  provider: ProviderId;
  model: string;
  apiKey: string;
};

export type ChatTarget =
  | { type: "all"; models?: Partial<Record<ProviderId, string>> }
  | { type: "one"; provider: ProviderId; model: string };

export type CompleteArgs = {
  lane: Lane;
  phase: PhaseName;
  system: string;
  messages: ChatMessage[];
  signal: AbortSignal;
  onDelta: (text: string) => Promise<void> | void;
};

const PHASE_ORDER: PhaseName[] = ["draft", "critique", "final"];

export function redact(message: string, secrets: string[]): string {
  let text = message;
  for (const secret of secrets) {
    if (secret.length >= 6) text = text.split(secret).join("[redacted]");
  }
  return text
    .replace(/sk-[^\s"'`]{4,}/gi, "[redacted]")
    .replace(/AIza[^\s"'`]{4,}/g, "[redacted]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 220);
}

export function sanitizeMessages(input: unknown): ChatMessage[] {
  if (!Array.isArray(input)) return [];
  const messages: ChatMessage[] = [];
  for (const item of input.slice(-30)) {
    if (!item || typeof item !== "object") continue;
    const role = (item as { role?: unknown }).role;
    const content = (item as { content?: unknown }).content;
    if ((role !== "user" && role !== "assistant") || typeof content !== "string") continue;
    const text = content.slice(0, 20_000).trim();
    if (!text) continue;
    messages.push({ role, content: text });
  }
  return messages;
}

export function resolveLanes(session: SessionData, target: ChatTarget): { lanes: Lane[] } | { error: string } {
  if (target.type === "one") {
    if (!isProvider(target.provider)) return { error: "Unknown provider" };
    const apiKey = credential(session, target.provider);
    if (!apiKey) return { error: "Provider is not connected" };
    if (!modelSpec(target.provider, target.model)) return { error: "Unknown model" };
    return { lanes: [{ provider: target.provider, model: target.model, apiKey }] };
  }
  const lanes: Lane[] = [];
  for (const provider of PROVIDERS) {
    const apiKey = credential(session, provider);
    if (!apiKey) continue;
    const requested = target.models?.[provider];
    const model = requested ?? defaultModel(provider).id;
    if (!modelSpec(provider, model)) return { error: "Unknown model" };
    lanes.push({ provider, model, apiKey });
  }
  if (!lanes.length) return { error: "Connect a provider to send." };
  return { lanes };
}

function systemFor(phase: PhaseName, memory = ""): string {
  const brain = memory.trim()
    ? ` Approved shared brain memory:\n${memory.trim().slice(0, 8_000)}\nUse it when it helps, and do not invent memories.`
    : "";
  const base = `You are a collaborator in NEXUS, a multi-model workspace. Be clear, concrete, and concise.${brain}`;
  if (phase === "draft") return `${base} Write a direct draft answer to the user.`;
  if (phase === "critique") return `${base} Critique the drafts: name concrete errors, gaps, and the strongest point. Do not write the final answer.`;
  if (phase === "final") return `${base} Write the final answer. Resolve disagreements and do not describe the drafts.`;
  return base;
}

function byCatalog(a: Lane, b: Lane): number {
  return PROVIDERS.indexOf(a.provider) - PROVIDERS.indexOf(b.provider);
}

function bundle(rows: { lane: Lane; text: string }[]): string {
  return [...rows]
    .sort((a, b) => byCatalog(a.lane, b.lane))
    .map((row) => `[${laneLabel(row.lane.provider, row.lane.model)}]\n${row.text.trim() || "(empty)"}`)
    .join("\n\n");
}

function textContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (!part || typeof part !== "object" || !("text" in part)) return "";
      return typeof part.text === "string" ? part.text : "";
    })
    .join("");
}

function estimateTokens(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  return Math.max(1, Math.ceil(trimmed.length / 4));
}

function failureMessage(status: number, body: string, secrets: string[]): string {
  let detail = "";
  try {
    const parsed = JSON.parse(body) as { error?: { message?: string } | string; message?: string };
    if (typeof parsed.error === "string") detail = parsed.error;
    else if (parsed.error && typeof parsed.error.message === "string") detail = parsed.error.message;
    else if (typeof parsed.message === "string") detail = parsed.message;
  } catch {
    detail = body;
  }
  const clean = redact(detail, secrets);
  return clean ? `Request failed (${status}): ${clean}` : `Request failed (${status})`;
}

function forAnthropic(messages: ChatMessage[]): ChatMessage[] {
  const merged: ChatMessage[] = [];
  for (const message of messages) {
    const previous = merged[merged.length - 1];
    if (previous && previous.role === message.role) previous.content = `${previous.content}\n\n${message.content}`;
    else merged.push({ ...message });
  }
  while (merged[0]?.role === "assistant") merged.shift();
  if (!merged.length) merged.push({ role: "user", content: "Continue." });
  return merged;
}

export async function readModelStream(
  kind: "openai" | "anthropic",
  body: ReadableStream<Uint8Array>,
  onDelta: (text: string) => Promise<void> | void,
): Promise<{ text: string; input?: number; output?: number }> {
  let text = "";
  let input: number | undefined;
  let output: number | undefined;

  for await (const frame of iterateSse(body)) {
    if (!frame.data || frame.data === "[DONE]") continue;
    let json: unknown;
    try {
      json = JSON.parse(frame.data);
    } catch {
      continue;
    }
    if (kind === "anthropic") {
      const event = json as {
        type?: string;
        delta?: { type?: string; text?: string };
        message?: { usage?: { input_tokens?: number } };
        usage?: { output_tokens?: number };
        error?: { message?: string };
      };
      if (event.type === "error") throw new Error(event.error?.message || "Request failed");
      if (event.type === "content_block_delta" && event.delta?.type === "text_delta" && event.delta.text) {
        text += event.delta.text;
        await onDelta(event.delta.text);
      }
      if (event.type === "message_start" && typeof event.message?.usage?.input_tokens === "number") {
        input = event.message.usage.input_tokens;
      }
      if (event.type === "message_delta" && typeof event.usage?.output_tokens === "number") {
        output = event.usage.output_tokens;
      }
      continue;
    }
    const chunk = json as {
      choices?: { delta?: { content?: unknown }; message?: { content?: unknown } }[];
      usage?: { prompt_tokens?: number; completion_tokens?: number };
      error?: { message?: string };
    };
    if (chunk.error?.message) throw new Error(chunk.error.message);
    const choice = chunk.choices?.[0];
    const piece = textContent(choice?.delta?.content) || textContent(choice?.message?.content);
    if (piece) {
      text += piece;
      await onDelta(piece);
    }
    if (typeof chunk.usage?.prompt_tokens === "number") input = chunk.usage.prompt_tokens;
    if (typeof chunk.usage?.completion_tokens === "number") output = chunk.usage.completion_tokens;
  }

  return { text, input, output };
}

function withTimeout(user: AbortSignal, ms: number): { signal: AbortSignal; close: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  const onAbort = () => controller.abort();
  if (user.aborted) controller.abort();
  else user.addEventListener("abort", onAbort);
  return {
    signal: controller.signal,
    close() {
      clearTimeout(timer);
      user.removeEventListener("abort", onAbort);
    },
  };
}

export async function streamCompletion(options: {
  lane: Lane;
  phase: PhaseName;
  system: string;
  messages: ChatMessage[];
  signal: AbortSignal;
  onDelta: (text: string) => Promise<void> | void;
  referer?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}): Promise<{ text: string; input: number; output: number }> {
  const spec = CATALOG[options.lane.provider];
  const linked = withTimeout(options.signal, options.timeoutMs ?? 120_000);
  const fetchImpl = options.fetchImpl ?? fetch;
  let text = "";
  let input: number | undefined;
  let output: number | undefined;

  const promptText = `${options.system}\n${options.messages.map((message) => message.content).join("\n")}`;
  const finish = (partialText: string, partialIn?: number, partialOut?: number) => ({
    text: partialText,
    input: partialIn ?? (partialText ? estimateTokens(promptText) : 0),
    output: partialOut ?? estimateTokens(partialText),
  });

  try {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    let body: unknown;
    if (spec.kind === "anthropic") {
      headers["x-api-key"] = options.lane.apiKey;
      headers["anthropic-version"] = "2023-06-01";
      body = {
        model: options.lane.model,
        max_tokens: 8192,
        stream: true,
        system: options.system,
        messages: forAnthropic(options.messages),
      };
    } else {
      headers.Authorization = `Bearer ${options.lane.apiKey}`;
      if (options.lane.provider === "openrouter") {
        headers["X-Title"] = "NEXUS";
        if (options.referer) headers["HTTP-Referer"] = options.referer;
      }
      const payload: Record<string, unknown> = {
        model: options.lane.model,
        stream: true,
        messages: [{ role: "system", content: options.system }, ...options.messages],
      };
      if (options.lane.provider !== "xai" && options.lane.provider !== "gemini") {
        payload.stream_options = { include_usage: true };
      }
      body = payload;
    }

    const response = await fetchImpl(spec.url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: linked.signal,
      cache: "no-store",
    });
    if (!response.ok || !response.body) {
      const detail = response.body ? await response.text() : "";
      throw new Error(failureMessage(response.status, detail, [options.lane.apiKey]));
    }
    const streamed = await readModelStream(spec.kind, response.body, async (chunk) => {
      text += chunk;
      await options.onDelta(chunk);
    });
    text = streamed.text || text;
    input = streamed.input;
    output = streamed.output;
    return {
      text,
      input: input ?? estimateTokens(promptText),
      output: output ?? estimateTokens(text),
    };
  } catch (error) {
    if (error instanceof StoppedError) throw error;
    if (options.signal.aborted) throw new StoppedError(finish(text, input, output));
    if (linked.signal.aborted) throw new Error("Timed out");
    const message = error instanceof Error ? error.message : "Request failed";
    throw new Error(redact(message, [options.lane.apiKey]));
  } finally {
    linked.close();
  }
}

export async function executeChat(options: {
  lanes: Lane[];
  histories: Partial<Record<ProviderId, ChatMessage[]>>;
  prompt: string;
  collaborate: boolean;
  memory?: string;
  signal: AbortSignal;
  emit: (event: string, data: Record<string, unknown>) => Promise<void>;
  complete: (args: CompleteArgs) => Promise<{ text: string; input: number; output: number }>;
  onUsage: (provider: ProviderId, input: number, output: number) => void;
}): Promise<void> {
  const lanes = [...options.lanes].sort(byCatalog);

  const describe = (phase: PhaseName, group: Lane[]) =>
    options.emit("phase", {
      phase,
      lanes: group.map((lane) => ({
        provider: lane.provider,
        model: lane.model,
        label: laneLabel(lane.provider, lane.model),
      })),
    });

  const runOne = async (lane: Lane, phase: PhaseName, messages: ChatMessage[]): Promise<string> => {
    if (options.signal.aborted) return "";
    try {
      const result = await options.complete({
        lane,
        phase,
        system: systemFor(phase, options.memory),
        messages,
        signal: options.signal,
        onDelta: async (text) => {
          await options.emit("delta", { provider: lane.provider, model: lane.model, phase, text });
        },
      });
      options.onUsage(lane.provider, result.input, result.output);
      await options.emit("done", {
        provider: lane.provider,
        model: lane.model,
        phase,
        input: result.input,
        output: result.output,
      });
      return result.text;
    } catch (error) {
      if (options.signal.aborted || error instanceof StoppedError) {
        if (error instanceof StoppedError) options.onUsage(lane.provider, error.input, error.output);
        return error instanceof StoppedError ? error.text : "";
      }
      const message = error instanceof Error ? error.message : "Request failed";
      await options.emit("error", { provider: lane.provider, model: lane.model, phase, message });
      return "";
    }
  };

  if (!options.collaborate) {
    await describe("chat", lanes);
    await Promise.all(
      lanes.map((lane) =>
        runOne(lane, "chat", [...(options.histories[lane.provider] ?? []), { role: "user", content: options.prompt }]),
      ),
    );
    return;
  }

  await describe("draft", lanes);
  const drafts = await Promise.all(
    lanes.map(async (lane) => ({
      lane,
      text: await runOne(lane, "draft", [...(options.histories[lane.provider] ?? []), { role: "user", content: options.prompt }]),
    })),
  );
  if (options.signal.aborted || !drafts.some((row) => row.text.trim())) return;

  const draftBlock = bundle(drafts);
  await describe("critique", lanes);
  const critiques = await Promise.all(
    lanes.map(async (lane) => ({
      lane,
      text: await runOne(lane, "critique", [
        ...(options.histories[lane.provider] ?? []),
        {
          role: "user",
          content: `Original request:\n${options.prompt}\n\nDrafts:\n${draftBlock}\n\nCritique these drafts.`,
        },
      ]),
    })),
  );
  if (options.signal.aborted) return;

  const synthesizer = lanes[0];
  await describe("final", [synthesizer]);
  await runOne(synthesizer, "final", [
    ...(options.histories[synthesizer.provider] ?? []),
    {
      role: "user",
      content: `Original request:\n${options.prompt}\n\nDrafts:\n${draftBlock}\n\nCritiques:\n${bundle(critiques)}\n\nWrite the final answer.`,
    },
  ]);
}

export const COLLABORATE_PHASES = PHASE_ORDER;
