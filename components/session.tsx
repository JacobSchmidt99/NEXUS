"use client";

import { usePathname } from "next/navigation";
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";

type Account = { id: string; email: string };

export type MemoryItem = {
  id: string;
  body: string;
  kind: string;
  project: string;
  tags: string;
  source: string;
  created_at?: string;
  updated_at?: string;
};

export type ConnectedClient = { name: string; lastUsedAt: string | null };

export type BrainState = {
  notes: MemoryItem[];
  tokens: { id: string; name: string; token_prefix: string; revoked_at: string | null }[];
  clients: ConnectedClient[];
};

type SessionContextValue = {
  user: Account | null;
  brain: BrainState | null;
  loading: boolean;
  error: string | null;
  refresh: () => Promise<void>;
};

const SessionContext = createContext<SessionContextValue | null>(null);
const emptyBrain: BrainState = { notes: [], tokens: [], clients: [] };

export function SessionProvider({ children }: { children: ReactNode }) {
  const home = usePathname() === "/";
  const [user, setUser] = useState<Account | null>(null);
  const [brain, setBrain] = useState<BrainState | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      const authResponse = await fetch("/api/auth/me", { cache: "no-store" });
      const authPayload = authResponse.ok ? ((await authResponse.json()) as { user?: Account | null }) : { user: null };
      const account = authPayload.user ?? null;
      setUser(account);
      if (!account) {
        setBrain(null);
        setError(null);
        return;
      }
      if (home) {setBrain(null);setError(null);return;}
      const brainResponse = await fetch("/api/brain", { cache: "no-store" });
      if (!brainResponse.ok) throw new Error("status");
      const payload = (await brainResponse.json()) as Partial<BrainState>;
      setBrain({
        notes: payload.notes ?? [],
        tokens: payload.tokens ?? [],
        clients: payload.clients ?? [],
      });
      setError(null);
    } catch {
      setError("Could not load your shared brain.");
    } finally {
      setLoading(false);
    }
  }, [home]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    if (!user || home) return;
    const timer = window.setInterval(() => { if (!document.hidden) void refresh(); }, 60000);
    return () => window.clearInterval(timer);
  }, [user, refresh, home]);

  const value = useMemo(() => ({ user, brain, loading, error, refresh }), [user, brain, loading, error, refresh]);
  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}

export function useSession(): SessionContextValue {
  const value = useContext(SessionContext);
  if (!value) throw new Error("Session missing");
  return value;
}

export async function brainAction(body: Record<string, unknown>): Promise<Record<string, unknown> & { okHttp: boolean }> {
  const response = await fetch("/api/brain", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const payload = (await response.json()) as Record<string, unknown>;
  return { ...payload, okHttp: response.ok };
}

export { emptyBrain };
