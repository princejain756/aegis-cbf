export function labelFor(
  labels: Readonly<Record<string, string>>,
  value: string | null | undefined,
  fallback: string
): string {
  const key = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (!key) return fallback;
  return Object.hasOwn(labels, key) ? labels[key] : fallback;
}

export const AUTHORITY_HEADLINES: Readonly<Record<string, string>> = {
  armed: "Armed",
  cbf_active: "CBF active",
  disarmed: "Disarmed",
  "hold: lease expired": "Hold: Lease expired",
  "hold: planner fault": "Hold: Planner fault",
  "hold: driver recovery": "Hold: Driver recovery",
  "hold: operator disarmed": "Hold: Operator disarmed",
  stale: "Telemetry delayed",
  disconnected: "Telemetry unavailable",
};

export function formatMmSigned(value: number | null | undefined): string {
  const n = Number(value);
  if (!Number.isFinite(n)) return "Not sampled";
  if (n < 0) {
    const absVal = Math.abs(n);
    return absVal < 0.05 ? `-${absVal.toFixed(3)} mm` : `-${absVal.toFixed(2)} mm`;
  }
  if (n > 0 && n < 0.05) {
    return `+${n.toFixed(3)} mm`;
  }
  const rounded = Math.round(n * 100) / 100;
  if (Object.is(rounded, -0) || rounded === 0) return "+0.00 mm";
  return `+${rounded.toFixed(2)} mm`;
}

export function formatMw(value: number | null | undefined): string {
  const n = Number(value);
  if (!Number.isFinite(n)) return "0 mW";
  return `${Math.max(0, Math.round(n))} mW`;
}

export function formatInt(value: number | null | undefined): string {
  const n = Number(value);
  if (!Number.isFinite(n)) return "0";
  return Math.trunc(n).toLocaleString("en-US");
}

export function applyThemeWithoutFreeze(next: "light" | "dark"): void {
  const root = document.documentElement;
  root.classList.add("theme-switching");
  root.classList.toggle("dark", next === "dark");
  try {
    localStorage.setItem("aegis-theme", next);
  } catch {
    /* ignore storage errors */
  }
  void root.offsetHeight;
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      root.classList.remove("theme-switching");
    });
  });
}
