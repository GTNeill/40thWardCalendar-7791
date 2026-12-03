import { afterEach, beforeEach, describe, expect, test } from "bun:test";

// Minimal browser stand-ins: a cookie jar that can be told to reject writes
// (as a blocked / SameSite-rejected cookie would) and an in-memory localStorage.
function installBrowser(opts: { cookiesWork: boolean; storageWorks?: boolean; framed?: boolean; protocol?: string }) {
  const jar = new Map<string, string>();
  const writes: string[] = [];
  const store = new Map<string, string>();
  const g = globalThis as any;
  g.document = {
    get cookie() {
      return [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
    },
    set cookie(raw: string) {
      writes.push(raw);
      if (!opts.cookiesWork) return;
      const [pair, ...attrs] = raw.split(";").map(s => s.trim());
      const eq = pair.indexOf("=");
      const name = pair.slice(0, eq);
      const value = pair.slice(eq + 1);
      if (attrs.includes("Max-Age=0") || value === "") jar.delete(name);
      else jar.set(name, value);
    },
  };
  g.location = { protocol: opts.protocol ?? "https:" };
  const self = {};
  g.window = { self, top: opts.framed ? {} : self };
  if (opts.storageWorks === false) {
    Object.defineProperty(g, "localStorage", { configurable: true, get() { throw new Error("blocked"); } });
  } else {
    Object.defineProperty(g, "localStorage", {
      configurable: true,
      value: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => void store.set(k, v),
        removeItem: (k: string) => void store.delete(k),
      },
    });
  }
  return { jar, writes, store };
}

function uninstall() {
  const g = globalThis as any;
  delete g.document;
  delete g.location;
  delete g.window;
  delete g.localStorage;
}

describe("cookies + localStorage fallback", () => {
  afterEach(uninstall);

  test("round-trips through the cookie when cookies work", async () => {
    installBrowser({ cookiesWork: true });
    const { getStored, setStored, deleteStored } = await import("./cookies");
    setStored("k", "a,b");
    expect(getStored("k")).toBe("a,b");
    deleteStored("k");
    expect(getStored("k")).toBeNull();
  });

  test("falls back to localStorage when the cookie is rejected", async () => {
    installBrowser({ cookiesWork: false });
    const { getStored, setStored, deleteStored } = await import("./cookies");
    setStored("k", "arts,food");
    expect(getStored("k")).toBe("arts,food");
    deleteStored("k");
    expect(getStored("k")).toBeNull();
  });

  test("still works from the cookie when localStorage is blocked", async () => {
    installBrowser({ cookiesWork: true, storageWorks: false });
    const { getStored, setStored, deleteStored } = await import("./cookies");
    setStored("k", "v");
    expect(getStored("k")).toBe("v");
    deleteStored("k");
    expect(getStored("k")).toBeNull();
  });

  test("returns null (no throw) when both are blocked", async () => {
    installBrowser({ cookiesWork: false, storageWorks: false });
    const { getStored, setStored } = await import("./cookies");
    setStored("k", "v");
    expect(getStored("k")).toBeNull();
  });

  test("ignores an expired localStorage entry", async () => {
    const { store } = installBrowser({ cookiesWork: false });
    const { getStored } = await import("./cookies");
    store.set("cc:k", JSON.stringify({ v: "old", e: Date.now() - 1000 }));
    expect(getStored("k")).toBeNull();
    expect(store.has("cc:k")).toBe(false);
  });

  test("ignores malformed localStorage entries", async () => {
    const { store } = installBrowser({ cookiesWork: false });
    const { getStored } = await import("./cookies");
    store.set("cc:k", "not json");
    expect(getStored("k")).toBeNull();
    store.set("cc:k", JSON.stringify({ v: 5 }));
    expect(getStored("k")).toBeNull();
  });

  test("uses SameSite=None; Secure; Partitioned when framed over https", async () => {
    const { writes } = installBrowser({ cookiesWork: true, framed: true });
    const { setCookie, deleteCookie } = await import("./cookies");
    setCookie("k", "v");
    deleteCookie("k");
    expect(writes[0]).toContain("SameSite=None; Secure; Partitioned");
    expect(writes[1]).toContain("SameSite=None; Secure; Partitioned");
    expect(writes[1]).toContain("Max-Age=0");
  });

  test("uses SameSite=Lax when not framed", async () => {
    const { writes } = installBrowser({ cookiesWork: true, framed: false });
    const { setCookie } = await import("./cookies");
    setCookie("k", "v");
    expect(writes[0]).toContain("SameSite=Lax; Secure");
    expect(writes[0]).not.toContain("Partitioned");
  });

  test("never sets Secure/None over plain http", async () => {
    const { writes } = installBrowser({ cookiesWork: true, framed: true, protocol: "http:" });
    const { setCookie } = await import("./cookies");
    setCookie("k", "v");
    expect(writes[0]).toContain("SameSite=Lax");
    expect(writes[0]).not.toContain("Secure");
  });
});
