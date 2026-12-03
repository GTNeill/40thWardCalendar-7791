// ── Find calendar sources on a web page ──────────────────────────────────────
//
// Admins used to have to know which URL to paste into which feed box. This
// takes any page URL (an org's "/events" page, say), looks for the things the
// site can actually read, and checks each one really works before offering it:
//
//   ics          .ics / webcal: links, Google Calendar embeds and ids,
//                Tribe Events "?ical=1"
//   squarespace  an events collection whose "?format=json" returns events
//   rss          an events RSS feed (only offered as "verified" when the item
//                titles carry dates, which is what the RSS connector needs)
//
// Not every page will have something usable, and that is expected — the point
// is that the ones that do are one click away, and the ones that don't say why.
//
// extractCandidates() is pure (HTML in, guesses out) so it can be unit-tested
// without a network; discoverFromUrl() does the fetching, through safeFetchText
// so the SSRF, size and timeout guards all apply to every request made here.

import { parseRss, parseTitleDate } from "../connectors/rss";
import { safeFetchText, type FeedResponse } from "./safeFetch";

export type DiscoverKind = "ics" | "squarespace" | "rss";

export interface Candidate {
  kind: DiscoverKind;
  /** What goes in the first field of a feed line: a URL, or a bare Google Calendar id. */
  value: string;
  name: string;
  /** The page that presents this calendar (third field), or "" when `value` already is it. */
  pageUrl: string;
  /** A platform-pattern guess rather than something the page links to; dropped if it doesn't pan out. */
  speculative?: boolean;
}

export interface FoundSource extends Candidate {
  verified: boolean;
  /** Human explanation of what was found, or why it doesn't look usable. */
  note: string;
  /** Ready-to-paste feed line. */
  line: string;
}

export interface DiscoverResult {
  pageUrl: string;
  siteName: string;
  found: FoundSource[];
  /** Set when the site refuses automated requests (e.g. a Cloudflare challenge). */
  blocked: boolean;
  message: string;
}

export type Fetcher = (url: string, headers?: Record<string, string>) => Promise<FeedResponse>;

const UA = "CalendarCats/1.0 (+https://40thward.org)";
const MAX_PROBES = 12;

// ── Small helpers ────────────────────────────────────────────────────────────

function decodeEntities(s: string): string {
  return s
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#0*39;|&apos;/gi, "'")
    .replace(/&#0*38;/g, "&")
    .replace(/&#x2f;/gi, "/");
}

function safeDecode(s: string): string {
  try { return decodeURIComponent(s); } catch { return s; }
}

/** Parse the attributes of one start tag into a lowercase-keyed map. */
function attrsOf(tag: string): Record<string, string> {
  const out: Record<string, string> = {};
  const re = /([a-zA-Z_:][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(tag)) !== null) {
    out[m[1].toLowerCase()] = decodeEntities(m[2] ?? m[3] ?? m[4] ?? "");
  }
  return out;
}

/** Resolve a link against the page; webcal: becomes https:. Returns "" for anything unusable. */
function resolveUrl(raw: string, base: string): string {
  let r = (raw ?? "").trim();
  if (!r || r.startsWith("#") || /^(javascript|mailto|tel|data):/i.test(r)) return "";
  if (/^webcals?:/i.test(r)) r = r.replace(/^webcals?:/i, "https:");
  try {
    const u = new URL(r, base);
    return u.protocol === "http:" || u.protocol === "https:" ? u.toString() : "";
  } catch {
    return "";
  }
}

/** Strip the query and hash: the form a Squarespace collection URL is stored in. */
function stripQuery(url: string): string {
  try {
    const u = new URL(url);
    u.search = "";
    u.hash = "";
    return u.toString();
  } catch {
    return url;
  }
}

/** Keep a name safe for the pipe-delimited line format. */
function cleanName(s: string): string {
  return s.replace(/[|\r\n]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 80);
}

const GENERIC_TITLE = /^(home|events?|calendar|upcoming events?|event calendar|community calendar|what'?s on|welcome)$/i;

/** Best guess at the organisation's name from og:site_name or <title>. */
export function guessSiteName(html: string, pageUrl: string): string {
  const og =
    html.match(/<meta[^>]+property=["']og:site_name["'][^>]*>/i) ??
    html.match(/<meta[^>]+name=["']application-name["'][^>]*>/i);
  if (og) {
    const c = attrsOf(og[0]).content;
    if (c && c.trim()) return cleanName(c);
  }
  const t = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  if (t) {
    const parts = decodeEntities(t[1])
      .split(/\s+[|\u2013\u2014\u2022\u00b7-]\s+|\s*[|\u2013\u2014\u2022\u00b7]\s*/)
      .map(p => p.trim())
      .filter(p => p && !GENERIC_TITLE.test(p));
    if (parts.length > 0) return cleanName(parts[0]);
  }
  try {
    return cleanName(new URL(pageUrl).hostname.replace(/^www\./i, ""));
  } catch {
    return "Events";
  }
}

// ── Google Calendar ──────────────────────────────────────────────────────────

const GCAL_ID_RE = /[A-Za-z0-9._%+-]+(?:@|%40)group\.calendar\.google\.com/gi;

/** Calendar ids referenced by one URL: an /ical/<id>/ path, or src= / cid= parameters. */
export function gcalIdsFromUrl(url: string): string[] {
  let u: URL;
  try { u = new URL(url); } catch { return []; }
  if (!/(^|\.)calendar\.google\.com$/i.test(u.hostname)) return [];

  const ids: string[] = [];
  const icalPath = u.pathname.match(/^\/calendar\/ical\/([^/]+)\//i);
  if (icalPath) ids.push(safeDecode(icalPath[1]));

  for (const key of ["src", "cid"]) {
    for (const v of u.searchParams.getAll(key)) {
      if (v.includes("@")) {
        ids.push(v);
      } else {
        // Newer embeds base64-encode the id.
        try {
          const dec = Buffer.from(v.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
          if (/^[\w.+%-]+@[\w.-]+$/.test(dec)) ids.push(dec);
        } catch { /* not base64 */ }
      }
    }
  }
  return ids;
}

// ── Extraction (pure) ────────────────────────────────────────────────────────

export interface Extraction {
  siteName: string;
  candidates: Candidate[];
  /** Same-site links that look like an events page, worth probing on Squarespace sites. */
  eventLinks: string[];
  hints: { squarespace: boolean; wildApricot: boolean; tribe: boolean };
}

const EVENTISH = /event|calendar|happening|whats-?on/i;

export function extractCandidates(html: string, pageUrl: string): Extraction {
  const siteName = guessSiteName(html, pageUrl);
  const candidates: Candidate[] = [];
  const seen = new Set<string>();
  const add = (c: Candidate) => {
    const key = `${c.kind}:${c.value.toLowerCase()}`;
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push(c);
  };
  const addGcal = (id: string) => {
    const clean = safeDecode(id).trim();
    if (!clean) return;
    add({ kind: "ics", value: clean, name: siteName, pageUrl });
  };

  const eventLinks: string[] = [];
  let pageHost = "";
  try { pageHost = new URL(pageUrl).host; } catch { /* handled below */ }

  const tagRe = /<(a|link|iframe|embed|script)\b[^>]*>/gi;
  let m: RegExpExecArray | null;
  while ((m = tagRe.exec(html)) !== null) {
    const tagName = m[1].toLowerCase();
    const a = attrsOf(m[0]);
    const raw = a.href ?? a.src ?? a["data-src"] ?? "";
    const url = resolveUrl(raw, pageUrl);
    if (!url) continue;

    // Google Calendar: embeds, "add to Google Calendar" links, public iCal URLs.
    const gids = gcalIdsFromUrl(url);
    if (gids.length > 0) {
      for (const id of gids) addGcal(id);
      continue;
    }
    if (tagName === "script" || tagName === "iframe" || tagName === "embed") continue;

    let u: URL;
    try { u = new URL(url); } catch { continue; }
    const path = u.pathname.toLowerCase();
    const wasWebcal = /^webcals?:/i.test(raw.trim());

    // <link rel="alternate"> feeds.
    if (tagName === "link") {
      const rel = (a.rel ?? "").toLowerCase();
      const type = (a.type ?? "").toLowerCase();
      if (rel.includes("alternate")) {
        if (type.includes("calendar") || path.endsWith(".ics")) {
          add({ kind: "ics", value: url, name: siteName, pageUrl });
        } else if (type.includes("rss") || type.includes("atom")) {
          const label = `${a.title ?? ""} ${path}`;
          if (/comment/i.test(label)) continue;
          // A site-wide blog feed is not an events feed; only offer ones that say so.
          if (EVENTISH.test(label)) add({ kind: "rss", value: url, name: siteName, pageUrl });
        }
      }
      continue;
    }

    // <a href> calendar subscribe links.
    if (wasWebcal || path.endsWith(".ics") || /[?&]ical=(1|true)\b/i.test(u.search)) {
      add({ kind: "ics", value: url, name: siteName, pageUrl });
      continue;
    }
    // <a href> to an events RSS feed.
    if (EVENTISH.test(path) && /(\/rss\/?$|\.rss$|\/feed\/?$|[?&]format=rss)/i.test(path + u.search)) {
      add({ kind: "rss", value: url, name: siteName, pageUrl });
      continue;
    }
    // Same-site links to an events page, for Squarespace probing.
    if (u.host === pageHost && /^\/(events?|calendar|whats-on|happenings|upcoming-events)(\/|$)/i.test(path)) {
      eventLinks.push(stripQuery(url));
    }
  }

  // Calendar ids buried in inline scripts/JSON, which the tag scan can't see.
  const flat = html.replace(/\\u0040|&#0*64;|&commat;/gi, "@");
  for (const hit of flat.match(GCAL_ID_RE) ?? []) addGcal(hit);

  const lower = html.toLowerCase();
  return {
    siteName,
    candidates,
    eventLinks: [...new Set(eventLinks)],
    hints: {
      squarespace:
        lower.includes("static1.squarespace.com") ||
        lower.includes("squarespace_context") ||
        lower.includes("this is squarespace"),
      wildApricot: lower.includes("wildapricot") || lower.includes("wa-theme") || lower.includes("wa_dom"),
      tribe: lower.includes("tribe-events") || lower.includes("the-events-calendar"),
    },
  };
}

// ── Verification ─────────────────────────────────────────────────────────────

interface Check { ok: boolean; note: string; name?: string }

export function checkIcs(text: string): Check {
  if (!/BEGIN:VCALENDAR/i.test(text)) return { ok: false, note: "Not a calendar file." };
  const n = (text.match(/^BEGIN:VEVENT/gim) ?? []).length;
  const nm = text.match(/^X-WR-CALNAME[^:\r\n]*:(.+)$/im);
  const name = nm ? cleanName(nm[1]) : undefined;
  return {
    ok: true,
    name,
    note: n > 0 ? `Calendar feed with ${n} event${n === 1 ? "" : "s"}.` : "Calendar feed, but it has no events in it right now.",
  };
}

export function checkRss(text: string): Check {
  if (!/<(rss|feed|rdf:RDF)\b/i.test(text)) return { ok: false, note: "Not an RSS feed." };
  const items = parseRss(text);
  if (items.length === 0) {
    const atom = /<entry\b/i.test(text);
    return { ok: false, note: atom ? "Atom feeds aren't supported — only RSS." : "Feed has no items." };
  }
  const dated = items.filter(i => parseTitleDate(i.title).date).length;
  if (dated === 0) {
    return {
      ok: false,
      note:
        `Feed has ${items.length} item${items.length === 1 ? "" : "s"}, but none carry an event date in the title. ` +
        "This looks like a news feed: items would appear on their publish date, not the event date.",
    };
  }
  return { ok: true, note: `RSS feed with ${items.length} item${items.length === 1 ? "" : "s"}, ${dated} dated. Start time only — no end time or location.` };
}

export function checkSquarespace(text: string): Check {
  let data: any;
  try { data = JSON.parse(text); } catch { return { ok: false, note: "Not a Squarespace events collection." }; }
  if (!data || typeof data !== "object") return { ok: false, note: "Not a Squarespace events collection." };
  const lists = [data.upcoming, data.past, data.items].filter(Array.isArray) as any[][];
  if (lists.length === 0) return { ok: false, note: "Not a Squarespace events collection." };
  const events = lists.flat().filter(i => i && typeof i.startDate === "number");
  const upcoming = Array.isArray(data.upcoming) ? data.upcoming.filter((i: any) => typeof i?.startDate === "number").length : 0;
  if (events.length === 0) {
    return Array.isArray(data.upcoming)
      ? { ok: true, note: "Squarespace events page, but there are no events on it yet." }
      : { ok: false, note: "Squarespace page, but it's a blog/page, not an events collection." };
  }
  const past = events.length - upcoming;
  return {
    ok: true,
    note: upcoming > 0
      ? `Squarespace events page with ${upcoming} upcoming event${upcoming === 1 ? "" : "s"}.`
      : `Squarespace events page. No upcoming events right now${past > 0 ? ` (${past} past)` : ""}; new ones will appear automatically.`,
  };
}

function looksBlocked(res: FeedResponse): boolean {
  return !!res.blocked || (res.ok && /<title>\s*just a moment/i.test(res.text.slice(0, 2000)));
}

/** The URL actually fetched to read a candidate. */
function probeUrl(c: Candidate): string {
  if (c.kind === "squarespace") return c.value.includes("?") ? `${c.value}&format=json` : `${c.value}?format=json`;
  if (c.kind === "ics" && !/^https?:\/\//i.test(c.value)) {
    return `https://calendar.google.com/calendar/ical/${encodeURIComponent(c.value)}/public/basic.ics`;
  }
  return c.value;
}

/** Ready-to-paste feed line. */
export function formatLine(c: Candidate): string {
  const parts = [c.value, cleanName(c.name) || (c.kind === "ics" ? "Calendar" : "Events")];
  if (c.pageUrl && c.pageUrl !== c.value) parts.push(c.pageUrl);
  return parts.join(" | ");
}

// ── Orchestration ────────────────────────────────────────────────────────────

const RANK: Record<DiscoverKind, number> = { ics: 0, squarespace: 1, rss: 2 };

/** Accept "example.org/events" and "webcal://…" as well as full URLs. */
export function normalizeInputUrl(raw: string): string {
  let r = (raw ?? "").trim();
  if (!r) return "";
  if (/^webcals?:\/\//i.test(r)) r = r.replace(/^webcals?:/i, "https:");
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(r)) r = `https://${r}`;
  return r;
}

async function verify(c: Candidate, fetcher: Fetcher): Promise<{ found: FoundSource | null; blocked: boolean }> {
  const make = (verified: boolean, note: string, name?: string): FoundSource => {
    const withName = { ...c, name: name && c.name === "" ? name : c.name };
    return { ...withName, verified, note, line: formatLine(withName) };
  };
  try {
    const res = await fetcher(probeUrl(c), {
      "User-Agent": UA,
      Accept: c.kind === "squarespace" ? "application/json" : "*/*",
    });
    if (looksBlocked(res)) return { found: c.speculative ? null : make(false, "This site blocks automated requests, so the calendar can't read it from the server."), blocked: true };
    if (!res.ok) {
      if (c.speculative) return { found: null, blocked: false };
      const hint =
        res.status === 404 && c.kind === "ics" && !/^https?:\/\//i.test(c.value)
          ? "This Google Calendar isn't public (404). Ask the owner to make it public, then try again."
          : `The link returned HTTP ${res.status}.`;
      return { found: make(false, hint), blocked: false };
    }
    const check =
      c.kind === "ics" ? checkIcs(res.text) : c.kind === "rss" ? checkRss(res.text) : checkSquarespace(res.text);
    if (!check.ok && c.speculative) return { found: null, blocked: false };
    // A calendar's own name is a better label than the site's when the page carries several.
    const named = check.name && c.kind === "ics" ? { ...c, name: check.name } : c;
    const f = { ...named, verified: check.ok, note: check.note, line: "" };
    f.line = formatLine(f);
    return { found: f, blocked: false };
  } catch (e: any) {
    if (c.speculative) return { found: null, blocked: false };
    return { found: make(false, `Couldn't be fetched: ${e?.message ?? "unknown error"}`), blocked: false };
  }
}

/** Is `text` itself a feed (the admin pasted a feed URL rather than a page)? */
function classifyBody(res: FeedResponse, pageUrl: string): Candidate | null {
  const head = res.text.trimStart().slice(0, 4000);
  if (/^BEGIN:VCALENDAR/i.test(head)) return { kind: "ics", value: pageUrl, name: "", pageUrl: "" };
  if (/^\s*[{[]/.test(head) && /"upcoming"|"items"/.test(res.text.slice(0, 20000))) {
    return { kind: "squarespace", value: stripQuery(pageUrl), name: "", pageUrl: "" };
  }
  if (/^(<\?xml[^>]*>\s*)?<(rss|feed|rdf:RDF)\b/i.test(head)) return { kind: "rss", value: pageUrl, name: "", pageUrl: "" };
  return null;
}

export async function discoverFromUrl(input: string, fetcher: Fetcher = safeFetchText): Promise<DiscoverResult> {
  const pageUrl = normalizeInputUrl(input);
  const empty = (message: string, blocked = false, siteName = ""): DiscoverResult =>
    ({ pageUrl, siteName, found: [], blocked, message });
  if (!pageUrl) return empty("Enter the address of a web page.");

  const res = await fetcher(pageUrl, { "User-Agent": UA, Accept: "text/html,application/xhtml+xml,*/*" });
  if (looksBlocked(res)) {
    return empty(
      "This site blocks automated requests (it asks visitors to prove they're human), so the calendar can't read it. " +
      "If you can find a calendar subscribe / iCal link in your own browser, paste that link here instead.",
      true,
    );
  }
  if (!res.ok) return empty(`The page returned HTTP ${res.status}, so nothing could be read from it.`);

  // The admin pasted a feed directly.
  const direct = classifyBody(res, pageUrl);
  if (direct) {
    const { found } = await verify(direct, async () => res);
    if (found) {
      const host = new URL(pageUrl).hostname.replace(/^www\./i, "");
      const named = { ...found, name: found.name || host };
      named.line = formatLine(named);
      return { pageUrl, siteName: named.name, found: [named], blocked: false, message: "That link is a calendar feed itself." };
    }
  }

  const ex = extractCandidates(res.text, pageUrl);
  let origin = "";
  try { origin = new URL(pageUrl).origin; } catch { /* checked above */ }

  const probes: Candidate[] = [...ex.candidates];
  const have = (kind: DiscoverKind, v: string) => probes.some(p => p.kind === kind && p.value.toLowerCase() === v.toLowerCase());

  if (ex.hints.squarespace) {
    for (const link of [stripQuery(pageUrl), ...ex.eventLinks].slice(0, 5)) {
      if (!have("squarespace", link)) probes.push({ kind: "squarespace", value: link, name: ex.siteName, pageUrl: "", speculative: true });
    }
  }
  if (ex.hints.tribe && !probes.some(p => p.kind === "ics")) {
    for (const v of [`${origin}/events/?ical=1`, `${stripQuery(pageUrl)}?ical=1`]) {
      if (!have("ics", v)) probes.push({ kind: "ics", value: v, name: ex.siteName, pageUrl, speculative: true });
    }
  }
  if (ex.hints.wildApricot && !probes.some(p => p.kind === "rss")) {
    const v = `${origin}/events/rss`;
    if (!have("rss", v)) probes.push({ kind: "rss", value: v, name: ex.siteName, pageUrl, speculative: true });
  }

  const results = await Promise.all(probes.slice(0, MAX_PROBES).map(c => verify(c, fetcher)));
  const found = results
    .map(r => r.found)
    .filter((f): f is FoundSource => !!f)
    .map(({ speculative: _s, ...rest }) => rest as FoundSource);
  const blocked = results.some(r => r.blocked);

  // Squarespace probes can resolve to the same collection through different links.
  const uniq = new Map<string, FoundSource>();
  for (const f of found) {
    const k = `${f.kind}:${f.value.toLowerCase().replace(/\/$/, "")}`;
    const prev = uniq.get(k);
    if (!prev || (f.verified && !prev.verified)) uniq.set(k, f);
  }
  const list = [...uniq.values()].sort(
    (a, b) => Number(b.verified) - Number(a.verified) || RANK[a.kind] - RANK[b.kind],
  );

  let message = "";
  if (list.length === 0) {
    message = blocked
      ? "This site blocks automated requests, so nothing could be checked."
      : "No calendar feed was found on this page. That's common — many sites show events without publishing a feed. " +
        "Try the site's own events page, or look for a \"Subscribe\", \"iCal\" or \"Add to Google Calendar\" link and paste that.";
  } else if (!list.some(f => f.verified)) {
    message = "Found some links, but none of them look usable. See the notes below.";
  }
  return { pageUrl, siteName: ex.siteName, found: list, blocked, message };
}
