import { useEffect, useRef, useState } from "react";

export interface FilterState {
  days: number;
  source: string;
  project: string;
  model: string;
  origin: string;
  effort: string;
}

export const DEFAULT_FILTERS: FilterState = { days: 30, source: "", project: "", model: "", origin: "", effort: "" };

function query(path: string, filters: FilterState): string {
  const params = new URLSearchParams();
  if (filters.days > 0) params.set("from", String(Date.now() - filters.days * 86_400_000));
  else params.set("from", "0");
  params.set("to", String(Date.now() + 86_400_000));
  for (const key of ["source", "project", "model", "origin", "effort"] as const) if (filters[key]) params.set(key, filters[key]);
  return `/api/${path}${path.includes("?") ? "&" : "?"}${params}`;
}

/** Fetches a tab's data, keeping the previous result on screen until the new one arrives. */
export function useApi<T>(path: string, filters: FilterState, setStale?: (stale: boolean) => void): T | null {
  const [data, setData] = useState<T | null>(null);
  const latest = useRef(0);
  const key = `${path}|${JSON.stringify(filters)}|${refreshTick.value}`;
  useEffect(() => {
    const ticket = ++latest.current;
    setStale?.(true);
    fetch(query(path, filters))
      .then((response) => response.json())
      .then((json) => {
        if (ticket !== latest.current) return;
        setData(json);
        setStale?.(false);
      });
  }, [key]);
  return data;
}

export const refreshTick = { value: 0 };

export function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  return fetch(url, init).then((response) => response.json());
}
