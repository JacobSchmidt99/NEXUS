"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useState, type ReactNode } from "react";
import { AuthGate } from "./AuthGate";
import { MemoryModal } from "./Panel";
import { SessionProvider, useSession } from "./session";

function Chrome({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const { user, loading, refresh } = useSession();
  const [theme, setTheme] = useState<"light" | "dark">("light");
  const [adding, setAdding] = useState(false);

  useEffect(() => {
    const saved = localStorage.getItem("nexus-theme");
    const next = saved === "dark" ? "dark" : "light";
    setTheme(next);
    document.documentElement.dataset.theme = next;
  }, []);

  function toggleTheme() {
    const next = theme === "light" ? "dark" : "light";
    setTheme(next);
    document.documentElement.dataset.theme = next;
    localStorage.setItem("nexus-theme", next);
  }

  if (loading) {
    return (
      <main className="auth-gate">
        <p className="status">Loading NEXUS…</p>
      </main>
    );
  }

  if (!user) return <AuthGate />;
  if (pathname === "/" || pathname === "/authorize") return <>{children}</>;

  return (
    <div className="ambient-shell">
      <a className="skip" href="#content">
        Skip to content
      </a>
      <header className="ambient-top">
        <Link className="brand" href="/">
          NEXUS
        </Link>
        <nav aria-label="Account">
          <button type="button" className="quiet-link" onClick={toggleTheme}>
            {theme === "light" ? "Dark" : "Light"}
          </button>
          <button type="button" className="plus-btn" aria-label="Add memory" onClick={() => setAdding(true)}>
            +
          </button>
          <button
            type="button"
            className="quiet-link"
            onClick={() => {
              void fetch("/api/auth/logout", { method: "POST" }).then(() => refresh());
            }}
          >
            Sign out
          </button>
        </nav>
      </header>
      <main id="content" className="ambient-main">
        {children}
      </main>
      <nav className="dock" aria-label="Primary">
        <Link className={pathname === "/" ? "is-on" : ""} href="/">
          Brain
        </Link>
        <Link className={pathname === "/connect" ? "is-on" : ""} href="/connect">
          Connect
        </Link>
      </nav>
      <MemoryModal open={adding} onClose={() => setAdding(false)} />
    </div>
  );
}

export function Frame({ children }: { children: ReactNode }) {
  return (
    <SessionProvider>
      <Chrome>{children}</Chrome>
    </SessionProvider>
  );
}
