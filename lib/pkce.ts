import { createHash, randomBytes } from "node:crypto";

const AUTHORIZE = "https://openrouter.ai/auth";
const EXCHANGE = "https://openrouter.ai/api/v1/auth/keys";

export function createPkce(): { verifier: string; challenge: string; state: string } {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const state = randomBytes(16).toString("base64url");
  return { verifier, challenge, state };
}

export function openRouterAuthorizeUrl(input: { callbackUrl: string; challenge: string; state: string }): URL {
  const url = new URL(AUTHORIZE);
  url.searchParams.set("callback_url", input.callbackUrl);
  url.searchParams.set("code_challenge", input.challenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("state", input.state);
  url.searchParams.set("key_label", "NEXUS");
  return url;
}

export async function exchangeOpenRouterCode(code: string, verifier: string, fetchImpl: typeof fetch = fetch): Promise<string> {
  const response = await fetchImpl(EXCHANGE, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    cache: "no-store",
    body: JSON.stringify({
      code,
      code_verifier: verifier,
      code_challenge_method: "S256",
    }),
  });
  if (!response.ok) throw new Error(`OpenRouter exchange failed (${response.status})`);
  const payload = (await response.json()) as { key?: unknown };
  if (typeof payload.key !== "string" || payload.key.length < 8) throw new Error("OpenRouter exchange failed");
  return payload.key;
}
