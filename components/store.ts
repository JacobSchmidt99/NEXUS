"use client";

import { useSyncExternalStore } from "react";
import type { Exchange } from "../lib/transcript";

let snapshot: Exchange[] = [];
const listeners = new Set<() => void>();
const empty: Exchange[] = [];

function emit(): void {
  for (const listener of listeners) listener();
}

export function getExchanges(): Exchange[] {
  return snapshot;
}

export function updateExchanges(next: Exchange[] | ((current: Exchange[]) => Exchange[])): void {
  snapshot = typeof next === "function" ? next(snapshot) : next;
  emit();
}

export function useExchanges(): Exchange[] {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getExchanges,
    () => empty,
  );
}
