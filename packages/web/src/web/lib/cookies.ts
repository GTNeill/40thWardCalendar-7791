// ── Tiny first-party cookie helpers ──────────────────────────────────────────
//
// Used to remember a visitor's own UI preferences (e.g. which category
// filter they last picked) across visits, without an account or a server
// round-trip. Not used for anything the server reads — this is
// browser-local state that happens to survive longer than a tab.
//
// Embedded (?embed=1) use, e.g. in a Squarespace iframe: the calendar is then
// a cross-site frame, and two things break plain cookies there:
//   1. A `SameSite=Lax` cookie set from a cross-site frame is rejected
//      outright (Chrome / Edge), so nothing is ever saved. In a frame we
//      therefore set `SameSite=None; Secure; Partitioned` (CHIPS), which
//      those browsers accept and key to the embedding site.
//   2. Safari / Firefox block or partition third-party cookies entirely.
// So values are written to BOTH a cookie and localStorage, and read from the
// cookie first, falling back to localStorage. Either one surviving is enough.
// Neither is ever read by the server.

const STORAGE_PREFIX = "cc:";

function inFrame(): boolean {
  try {
    return typeof window !== "undefined" && window.self !== window.top;
  } catch {
    return true; // cross-origin top access throws -> we are framed
  }
}

function cookieAttrs(maxAgeSeconds: number): string {
  const https = typeof location !== "undefined" && location.protocol === "https:";
  const base = `Max-Age=${maxAgeSeconds}; Path=/`;
  if (https && inFrame()) return `${base}; SameSite=None; Secure; Partitioned`;
  return `${base}; SameSite=Lax${https ? "; Secure" : ""}`;
}

export function getCookie(name: string): string | null {
  if (typeof document === "undefined") return null;
  const match = document.cookie.match(new RegExp(`(?:^|; )${name}=([^;]*)`));
  if (!match) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return null;
  }
}

export function setCookie(name: string, value: string, maxAgeDays = 365): void {
  if (typeof document === "undefined") return;
  document.cookie = `${name}=${encodeURIComponent(value)}; ${cookieAttrs(maxAgeDays * 86400)}`;
}

export function deleteCookie(name: string): void {
  if (typeof document === "undefined") return;
  document.cookie = `${name}=; ${cookieAttrs(0)}`;
}

// ── Cookie + localStorage ────────────────────────────────────────────────────

function storage(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null; // access itself can throw when storage is blocked
  }
}

/** Read a value saved with setStored: the cookie if present, else localStorage. */
export function getStored(name: string): string | null {
  const fromCookie = getCookie(name);
  if (fromCookie !== null) return fromCookie;
  try {
    const raw = storage()?.getItem(STORAGE_PREFIX + name);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { v?: unknown; e?: unknown };
    if (typeof parsed.v !== "string" || typeof parsed.e !== "number") return null;
    if (parsed.e < Date.now()) {
      storage()?.removeItem(STORAGE_PREFIX + name);
      return null;
    }
    return parsed.v;
  } catch {
    return null;
  }
}

/** Save a value to a cookie and to localStorage (with the same expiry). */
export function setStored(name: string, value: string, maxAgeDays = 365): void {
  setCookie(name, value, maxAgeDays);
  try {
    storage()?.setItem(
      STORAGE_PREFIX + name,
      JSON.stringify({ v: value, e: Date.now() + maxAgeDays * 86400 * 1000 }),
    );
  } catch {
    /* storage full or blocked: the cookie (if it worked) still has it */
  }
}

/** Remove a value from both the cookie and localStorage. */
export function deleteStored(name: string): void {
  deleteCookie(name);
  try {
    storage()?.removeItem(STORAGE_PREFIX + name);
  } catch {
    /* ignore */
  }
}
