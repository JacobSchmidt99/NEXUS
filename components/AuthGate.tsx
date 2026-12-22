"use client";

import { useEffect, useState, type FormEvent } from "react";
import { resetTokenFromLocation } from "../lib/reset-token";
import { useSession } from "./session";

type Mode = "login" | "signup" | "forgot" | "reset" | "token";

export function AuthGate() {
  const { refresh } = useSession();
  const [mode, setMode] = useState<Mode>("login");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [recoveryCode, setRecoveryCode] = useState("");
  const [savedCode, setSavedCode] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [resetToken, setResetToken] = useState("");
  const [notice, setNotice] = useState(false);

  useEffect(() => {
    const url = new URL(window.location.href);
    const token = resetTokenFromLocation(url.href);
    if (url.searchParams.has("reset_token")) {
      url.searchParams.delete("reset_token");
      window.history.replaceState({}, "", `${url.pathname}${url.search}${url.hash}`);
    }
    if (token) {
      setResetToken(token);
      setMode("token");
      url.hash = "";
      window.history.replaceState({}, "", `${url.pathname}${url.search}`);
    }
  }, []);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if ((mode === "signup" || mode === "reset" || mode === "token") && password !== confirm) {
      setMessage("Passwords do not match.");
      return;
    }
    setBusy(true);
    setMessage(null);
    setNotice(false);
    try {
      if (mode === "forgot") {
        const response = await fetch("/api/auth/forgot-password", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ email }),
        });
        const payload = (await response.json()) as { message?: string; error?: string };
        if (!response.ok) {
          setMessage(payload.error || "Could not send a reset link.");
          return;
        }
        setNotice(true);
        setMessage(payload.message || "If that email has an account, a reset link is on the way.");
        return;
      }
      const path =
        mode === "reset" ? "/api/auth/reset" : mode === "token" ? "/api/auth/reset-password" : `/api/auth/${mode}`;
      const response = await fetch(path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(
          mode === "login"
            ? { email, password }
            : mode === "signup"
              ? { email, password, confirm }
              : mode === "token"
                ? { token: resetToken, password, confirm }
                : { email, recoveryCode, password, confirm },
        ),
      });
      const payload = (await response.json()) as { error?: string; recoveryCode?: string; message?: string };
      if (!response.ok) {
        setMessage(payload.error || "Could not sign in.");
        return;
      }
      setPassword("");
      setConfirm("");
      if (mode === "signup" && payload.message && !payload.recoveryCode) {
        setNotice(true);
        setMessage(payload.message);
        return;
      }
      if (payload.recoveryCode) {
        setSavedCode(payload.recoveryCode);
        return;
      }
      await refresh();
    } catch {
      setMessage("Could not sign in.");
    } finally {
      setBusy(false);
    }
  }

  if (savedCode) {
    return (
      <main className="auth-gate">
        <section className="auth-card">
          <p className="brand">NEXUS</p>
          <h1>Save your recovery code</h1>
          <p className="status">Save this recovery code to reset your password if you forget it.</p>
          <p className="recovery-code">{savedCode}</p>
          <button
            type="button"
            className="send"
            onClick={() => {
              void navigator.clipboard?.writeText(savedCode).then(() => setCopied(true)).catch(() => undefined);
            }}
          >
            {copied ? "Copied" : "Copy"}
          </button>
          <button type="button" className="ghost" onClick={() => void refresh()}>
            Continue
          </button>
        </section>
      </main>
    );
  }

  return (
    <main className="auth-gate">
      <form className="auth-card" onSubmit={(event) => void submit(event)}>
        <p className="brand">NEXUS</p>
        <h1>{mode === "login" ? "Sign in" : mode === "signup" ? "Create account" : mode === "forgot" ? "Forgot password" : "Set new password"}</h1>
        <p className="status">Your shared brain, conversations, and connections stay with this account.</p>
        {mode !== "token" && (
          <label className="field">
            <span>Email</span>
            <input type="email" autoComplete="username" value={email} onChange={(event) => setEmail(event.target.value)} required />
          </label>
        )}
        {(mode === "reset" || mode === "token") && <p>Resetting your password disconnects your linked memory clients. Reconnect them after signing in.</p>}
        {mode === "reset" && (
          <label className="field">
            <span>Recovery code</span>
            <input value={recoveryCode} onChange={(event) => setRecoveryCode(event.target.value)} required />
          </label>
        )}
        {mode !== "forgot" && (
          <label className="field">
            <span>{mode === "reset" || mode === "token" ? "New password" : "Password"}</span>
            <input
              type="password"
              autoComplete={mode === "login" ? "current-password" : "new-password"}
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              required
            />
          </label>
        )}
        {(mode === "signup" || mode === "reset" || mode === "token") && (
          <label className="field">
            <span>{mode === "signup" ? "Confirm password" : "Confirm new password"}</span>
            <input type="password" autoComplete="new-password" value={confirm} onChange={(event) => setConfirm(event.target.value)} required />
          </label>
        )}
        {message && <p className={notice ? "status" : "form-error"}>{message}</p>}
        <button type="submit" className="send" disabled={busy}>
          {busy ? "Working…" : mode === "login" ? "Sign in" : mode === "signup" ? "Create account" : mode === "forgot" ? "Email reset link" : "Set new password"}
        </button>
        {mode === "login" && (
          <button type="button" className="auth-switch" onClick={() => { setMode("forgot"); setMessage(null); setNotice(false); }}>
            Forgot password?
          </button>
        )}
        {mode === "forgot" && (
          <button type="button" className="auth-switch" onClick={() => { setMode("reset"); setMessage(null); setNotice(false); }}>
            Use recovery code instead
          </button>
        )}
        <button
          type="button"
          className="auth-switch"
          onClick={() => {
            setMode((current) => (current === "login" ? "signup" : "login"));
            setMessage(null);
            setNotice(false);
          }}
        >
          {mode === "login" ? "Need an account? Create one" : "Have an account? Sign in"}
        </button>
      </form>
    </main>
  );
}
