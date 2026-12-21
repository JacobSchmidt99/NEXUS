"use client";

import { useState } from "react";
import { useSearchParams } from "next/navigation";

export function Authorize({ clientName, redirectUri }: { clientName: string; redirectUri: string }) {
  const params = useSearchParams();
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const client = params.get("client_id") ?? "";
  const ready = Boolean(
    client &&
      redirectUri &&
      clientName &&
      params.get("state") &&
      params.get("code_challenge") &&
      params.get("code_challenge_method") === "S256" &&
      params.get("response_type") === "code",
  );
  let host = redirectUri;
  try {
    host = new URL(redirectUri).host;
  } catch {
    host = redirectUri;
  }

  async function decide(allow: boolean) {
    setBusy(true);
    setMessage(null);
    try {
      const response = await fetch(allow ? "/api/oauth/consent" : "/api/oauth/deny", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          client_id: client,
          redirect_uri: redirectUri,
          state: params.get("state"),
          code_challenge: params.get("code_challenge"),
          code_challenge_method: params.get("code_challenge_method"),
          scope: params.get("scope") || "mcp:tools offline_access",
        }),
      });
      const payload = (await response.json()) as { redirect?: string; error?: string };
      if (!response.ok || !payload.redirect) {
        setMessage(payload.error || "Could not finish that authorization.");
        return;
      }
      window.location.assign(payload.redirect);
    } catch {
      setMessage("Could not finish that authorization.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="auth-gate">
      <section className="auth-card">
        <p className="brand">NEXUS</p>
        <h1>Connect this AI</h1>
        <p className="status">
          Access will be sent to <strong>{host || "an unregistered address"}</strong>.
        </p>
        <p className="status">The app calls itself {clientName || "an unnamed client"}. NEXUS does not verify that name.</p>
        <label className="status">
          <input type="checkbox" checked={confirmed} onChange={(event) => setConfirmed(event.target.checked)} /> I recognize {host || "this destination"}.
        </label>
        {!ready && <p className="form-error">This authorization request is incomplete or the redirect is not registered.</p>}
        {message && <p className="form-error">{message}</p>}
        <button type="button" className="send" disabled={!ready || busy || !confirmed} onClick={() => void decide(true)}>
          Allow
        </button>
        <button type="button" className="ghost" disabled={!ready || busy} onClick={() => void decide(false)}>
          Deny
        </button>
      </section>
    </main>
  );
}
