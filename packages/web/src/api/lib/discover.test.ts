// Run: bun test packages/web/src/api/lib/discover.test.ts

import { describe, expect, test } from "bun:test";
import {
  checkIcs, checkRss, checkSquarespace, discoverFromUrl, extractCandidates, formatLine,
  gcalIdsFromUrl, guessSiteName, normalizeInputUrl, type Fetcher,
} from "./discover";
import type { FeedResponse } from "./safeFetch";

const PAGE = "https://example.org/events/";
const ID = "c_abc123@group.calendar.google.com";

const html = (body: string, head = "<title>Events | Example Org</title>") =>
  `<html><head>${head}</head><body>${body}</body></html>`;

const reply = (text: string, over: Partial<FeedResponse> = {}): FeedResponse =>
  ({ ok: true, status: 200, contentType: "text/plain", text, ...over });

describe("guessSiteName", () => {
  test("prefers og:site_name", () => {
    expect(guessSiteName(`<meta property="og:site_name" content="Example Org"><title>x</title>`, PAGE)).toBe("Example Org");
  });
  test("drops generic title parts", () => {
    expect(guessSiteName("<title>Events | Example Org</title>", PAGE)).toBe("Example Org");
    expect(guessSiteName("<title>Example Org – Calendar</title>", PAGE)).toBe("Example Org");
  });
  test("falls back to the hostname", () => {
    expect(guessSiteName("<p>hi</p>", "https://www.example.org/x")).toBe("example.org");
  });
});

describe("gcalIdsFromUrl", () => {
  test("reads a public iCal URL", () => {
    const u = `https://calendar.google.com/calendar/ical/${encodeURIComponent(ID)}/public/basic.ics`;
    expect(gcalIdsFromUrl(u)).toEqual([ID]);
  });
  test("reads embed src params, several of them", () => {
    const u = `https://calendar.google.com/calendar/embed?src=${encodeURIComponent(ID)}&src=b%40group.calendar.google.com`;
    expect(gcalIdsFromUrl(u)).toEqual([ID, "b@group.calendar.google.com"]);
  });
  test("decodes a base64 cid", () => {
    const cid = Buffer.from(ID).toString("base64").replace(/=+$/, "");
    expect(gcalIdsFromUrl(`https://calendar.google.com/calendar/u/0?cid=${cid}`)).toEqual([ID]);
  });
  test("ignores other hosts", () => {
    expect(gcalIdsFromUrl(`https://evil.example/calendar/embed?src=${ID}`)).toEqual([]);
  });
});

describe("extractCandidates", () => {
  test("finds .ics, webcal and ical=1 links, resolving relative ones", () => {
    const ex = extractCandidates(html(`
      <a href="/files/cal.ics">ics</a>
      <a href="webcal://example.org/sub.ics">sub</a>
      <a href="/events/?ical=1">tribe</a>`), PAGE);
    const vals = ex.candidates.map(c => c.value);
    expect(vals).toContain("https://example.org/files/cal.ics");
    expect(vals).toContain("https://example.org/sub.ics");
    expect(vals).toContain("https://example.org/events/?ical=1");
    expect(ex.candidates.every(c => c.kind === "ics" && c.name === "Example Org" && c.pageUrl === PAGE)).toBe(true);
  });

  test("finds a Google Calendar embed and a bare id in a script", () => {
    const ex = extractCandidates(html(`
      <iframe src="https://calendar.google.com/calendar/embed?src=${encodeURIComponent(ID)}&ctz=America"></iframe>
      <script>var x = "other_9@group.calendar.google.com";</script>`), PAGE);
    expect(ex.candidates.map(c => c.value).sort()).toEqual([ID, "other_9@group.calendar.google.com"].sort());
  });

  test("dedupes the same calendar found twice", () => {
    const ex = extractCandidates(html(
      `<iframe src="https://calendar.google.com/calendar/embed?src=${encodeURIComponent(ID)}"></iframe><script>"${ID}"</script>`), PAGE);
    expect(ex.candidates).toHaveLength(1);
  });

  test("offers event RSS alternates but not blog or comment feeds", () => {
    const ex = extractCandidates(html("", `
      <link rel="alternate" type="application/rss+xml" title="Events" href="/events/rss">
      <link rel="alternate" type="application/rss+xml" title="Blog" href="/feed">
      <link rel="alternate" type="application/rss+xml" title="Comments on events" href="/events/comments/feed">`), PAGE);
    expect(ex.candidates.map(c => c.value)).toEqual(["https://example.org/events/rss"]);
  });

  test("detects platform hints and same-site event links", () => {
    const ex = extractCandidates(html(
      `<script src="https://static1.squarespace.com/x.js"></script><a href="/events-2026">e</a><a href="/events/spring">s</a><a href="https://other.org/events">o</a>`), PAGE);
    expect(ex.hints.squarespace).toBe(true);
    expect(ex.eventLinks).toEqual(["https://example.org/events/spring"]);
  });

  test("returns nothing for a plain page", () => {
    const ex = extractCandidates(html("<a href='/about'>About</a>"), PAGE);
    expect(ex.candidates).toEqual([]);
  });
});

describe("checks", () => {
  test("ics", () => {
    expect(checkIcs("BEGIN:VCALENDAR\nX-WR-CALNAME:Ward\nBEGIN:VEVENT\nEND:VEVENT\nEND:VCALENDAR")).toMatchObject({ ok: true, name: "Ward" });
    expect(checkIcs("<html>")).toMatchObject({ ok: false });
  });
  test("rss needs dated titles", () => {
    const dated = `<rss><channel><item><title>Fair (Saturday, September 19, 2026)</title></item></channel></rss>`;
    const news = `<rss><channel><item><title>We won an award</title></item></channel></rss>`;
    expect(checkRss(dated).ok).toBe(true);
    expect(checkRss(news).ok).toBe(false);
    expect(checkRss("<feed><entry/></feed>").note).toContain("Atom");
  });
  test("squarespace needs events with start dates", () => {
    expect(checkSquarespace(JSON.stringify({ upcoming: [{ startDate: 1 }], past: [] })).ok).toBe(true);
    expect(checkSquarespace(JSON.stringify({ items: [{ title: "post" }] })).ok).toBe(false);
    expect(checkSquarespace("<html>").ok).toBe(false);
  });
});

describe("formatLine", () => {
  test("omits the page when it equals the value and strips pipes from names", () => {
    expect(formatLine({ kind: "squarespace", value: "https://a.org/events", name: "A | B", pageUrl: "https://a.org/events" }))
      .toBe("https://a.org/events | A B");
    expect(formatLine({ kind: "ics", value: ID, name: "Ward", pageUrl: PAGE })).toBe(`${ID} | Ward | ${PAGE}`);
  });
});

describe("normalizeInputUrl", () => {
  test("adds a scheme and converts webcal", () => {
    expect(normalizeInputUrl("example.org/events")).toBe("https://example.org/events");
    expect(normalizeInputUrl("webcal://x.org/a.ics")).toBe("https://x.org/a.ics");
    expect(normalizeInputUrl("  ")).toBe("");
  });
});

describe("discoverFromUrl", () => {
  const icsUrl = "https://example.org/files/cal.ics";
  const fake = (routes: Record<string, FeedResponse>): Fetcher => async (url) =>
    routes[url] ?? reply("", { ok: false, status: 404 });

  test("finds and verifies a linked .ics, using the calendar's own name", async () => {
    const r = await discoverFromUrl(PAGE, fake({
      [PAGE]: reply(html(`<a href="/files/cal.ics">x</a>`)),
      [icsUrl]: reply("BEGIN:VCALENDAR\nX-WR-CALNAME:Village Events\nBEGIN:VEVENT\nEND:VEVENT\nEND:VCALENDAR"),
    }));
    expect(r.found).toHaveLength(1);
    expect(r.found[0]).toMatchObject({ kind: "ics", verified: true, name: "Village Events" });
    expect(r.found[0].line).toBe(`${icsUrl} | Village Events | ${PAGE}`);
  });

  test("a non-public Google calendar is reported, not hidden", async () => {
    const r = await discoverFromUrl(PAGE, fake({
      [PAGE]: reply(html(`<iframe src="https://calendar.google.com/calendar/embed?src=${encodeURIComponent(ID)}"></iframe>`)),
    }));
    expect(r.found[0].verified).toBe(false);
    expect(r.found[0].note).toContain("isn't public");
  });

  test("probes a Squarespace page and keeps it only if it has events", async () => {
    const page = "https://sq.org/events";
    const r = await discoverFromUrl(page, fake({
      [page]: reply(html(`<script src="https://static1.squarespace.com/a.js"></script>`)),
      [`${page}?format=json`]: reply(JSON.stringify({ upcoming: [{ startDate: 5 }] })),
    }));
    expect(r.found).toHaveLength(1);
    expect(r.found[0]).toMatchObject({ kind: "squarespace", verified: true, line: `${page} | Example Org` });
  });

  test("speculative probes that fail are dropped, with a helpful message", async () => {
    const page = "https://sq.org/events";
    const r = await discoverFromUrl(page, fake({
      [page]: reply(html(`<script src="https://static1.squarespace.com/a.js"></script>`)),
      [`${page}?format=json`]: reply(JSON.stringify({ items: [{ title: "post" }] })),
    }));
    expect(r.found).toEqual([]);
    expect(r.message).toContain("No calendar feed");
  });

  test("reports a bot challenge instead of failing silently", async () => {
    const r = await discoverFromUrl(PAGE, fake({ [PAGE]: reply("", { ok: false, status: 403, blocked: true }) }));
    expect(r.blocked).toBe(true);
    expect(r.message).toContain("blocks automated requests");
  });

  test("a pasted feed URL is recognised as the feed", async () => {
    const r = await discoverFromUrl(icsUrl, fake({ [icsUrl]: reply("BEGIN:VCALENDAR\nBEGIN:VEVENT\nEND:VEVENT\nEND:VCALENDAR") }));
    expect(r.found[0]).toMatchObject({ kind: "ics", verified: true, value: icsUrl, name: "example.org" });
  });

  test("verified results sort ahead of unverified ones", async () => {
    const r = await discoverFromUrl(PAGE, fake({
      [PAGE]: reply(html(`<a href="/a.ics">a</a><a href="/b.ics">b</a>`)),
      "https://example.org/b.ics": reply("BEGIN:VCALENDAR\nEND:VCALENDAR"),
    }));
    expect(r.found.map(f => f.verified)).toEqual([true, false]);
  });
});
