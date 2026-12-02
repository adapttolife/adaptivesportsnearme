/* In-memory diagnostics for the feedback sheet, and the site's first-party page counts.

   Nothing here is stored or sent on its own. The feedback sheet asks for a snapshot when
   someone opens it, shows them what it holds in plain words, and sends it only with their
   report (and only route.path when they untick "Include this"). The server re-checks every
   field (src/feedback.js validateContext).

   Never kept: who a program serves (?w=, the disability and audience filters; a change to
   it is only "audience=changed"), emails, phone numbers, full ZIP codes (first 3 digits),
   the raw user agent, the time zone, screen-reader guesses, request or response bodies,
   query strings of API calls.

   Page counts: when /api/config names a Umami website (production only), the counter loads
   from our own address (/a/script.js, proxied by the Worker) and posts to /a/api/send, so
   the content-security policy stays 'self'. Events carry no personal data. */

const MAX_CRUMBS = 10;
const MAX_ERRORS = 5;
const MAX_API = 5;

const crumbs = [];
const errors = [];
const api = [];

// The only address keys a report may carry. Not w (who a program serves) and not a.
export const QUERY_ALLOW = new Set([
  "s",
  "mi",
  "st",
  "v",
  "t",
  "q",
  "map",
  "open",
  "tab",
  "fix",
  "rel",
  "component",
  "page",
  "sort",
  "kind",
  "type",
]);
// Filters about who a program serves: recorded only as "changed", never their value.
export const AUDIENCE_KEYS = new Set(["w", "who", "disability", "audience"]);

const EMAIL_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
const PHONE_RE =
  /(?:\+?\d{1,2}[\s.-]?)?(?:\(\d{3}\)|\d{3})[\s.-]?\d{3}[\s.-]?\d{4}\b/g;
const LONG_DIGITS_RE = /\d{6,}/g;
const ZIP_RE = /\b(\d{3})\d{2}(?:-\d{4})?\b/g;

const now = () => Date.now();
function push(list, item, max) {
  list.push(item);
  while (list.length > max) list.shift();
}

/** Emails, phone numbers and long digit runs out; whitespace collapsed; capped. */
export function scrub(value, max = 200) {
  return String(value == null ? "" : value)
    .replace(EMAIL_RE, "[email]")
    .replace(PHONE_RE, "[phone]")
    .replace(LONG_DIGITS_RE, "[number]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}
/** A query value: scrubbed, and a ZIP code keeps only its first 3 digits. */
export function scrubValue(value) {
  return scrub(value, 200).replace(ZIP_RE, "$1").slice(0, 60);
}
/** A page path: no query, no hash; a ZIP in a /near/ address keeps its first 3 digits. */
export function scrubPath(path) {
  let p = String(path || "/").split(/[?#]/)[0] || "/";
  try {
    p = decodeURIComponent(p);
  } catch (_) {}
  if (/^\/near\//.test(p)) p = p.replace(ZIP_RE, "$1");
  return scrub(p, 200);
}
/** Only allowlisted address keys, scrubbed; who-a-program-serves filters never. */
export function safeQuery(q) {
  const out = {};
  let n = 0;
  for (const [k, v] of Object.entries(q || {})) {
    if (n >= 12) break;
    if (!QUERY_ALLOW.has(k) || AUDIENCE_KEYS.has(k)) continue;
    const val = scrubValue(v);
    if (!val) continue;
    out[k] = val;
    n++;
  }
  return out;
}

/* ---------------- breadcrumbs ---------------- */

/** Record a step: nav, sheet, filter, map, click. */
export function crumb(k, v) {
  const key = scrub(k, 40);
  if (!key) return;
  let val = v == null || v === "" ? undefined : scrub(v, 80);
  if (val && /\b(who|disabilit(?:y|ies)|audience)\b/i.test(key + " " + val))
    val = "audience=changed";
  push(crumbs, val ? { t: now(), k: key, v: val } : { t: now(), k: key }, MAX_CRUMBS);
}

/** Filter changes between two queries, as crumbs. Who-a-program-serves: "audience=changed". */
export function filterCrumbs(before = {}, after = {}) {
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  for (const k of keys) {
    if (k === "map" || k === "open" || k === "share") continue;
    if ((before[k] || "") === (after[k] || "")) continue;
    if (AUDIENCE_KEYS.has(k)) crumb("filter", "audience=changed");
    else if (QUERY_ALLOW.has(k))
      crumb("filter", `${k}=${after[k] ? scrubValue(after[k]) : "cleared"}`);
    else crumb("filter", `${scrub(k, 20)}=changed`);
  }
}

/* ---------------- errors ---------------- */

function fileOf(src) {
  if (!src) return undefined;
  try {
    const u = new URL(String(src), location.href);
    if (u.protocol !== "https:" && u.protocol !== "http:") return undefined;
    // No query or hash: the file, never what it was asked for.
    return u.origin === location.origin ? u.pathname : u.origin + u.pathname;
  } catch (_) {
    return undefined;
  }
}
/** Note a script error or a page that could not load. */
export function noteError(msg, { src, line, col } = {}) {
  const m = scrub(msg, 200);
  if (!m) return;
  const e = { t: now(), msg: m };
  const f = fileOf(src);
  if (f) e.src = f;
  if (Number.isFinite(line)) e.line = line;
  if (Number.isFinite(col)) e.col = col;
  push(errors, e, MAX_ERRORS);
}

/* ---------------- failed API calls ---------------- */

/** "/api/feedback/ASNM-AB12CD" -> "/api/feedback/:id"; never a query string. */
export function apiTemplate(pathname) {
  const segs = String(pathname || "")
    .split(/[?#]/)[0]
    .split("/")
    .filter(Boolean);
  return (
    "/" +
    segs
      .slice(0, 6)
      .map((s, i) =>
        i < 2 || (/^[a-z][a-z-]{0,23}$/.test(s) && !/\d/.test(s)) ? s : ":id",
      )
      .join("/")
  );
}
/** The same-origin /api/ path of a fetch() argument, else null. */
export function sameOriginApiPath(input) {
  try {
    const raw =
      typeof input === "string"
        ? input
        : input && typeof input.url === "string"
          ? input.url
          : input && typeof input.href === "string"
            ? input.href
            : "";
    if (!raw) return null;
    const u = new URL(raw, location.href);
    if (u.origin !== location.origin) return null;
    if (!u.pathname.startsWith("/api/")) return null; // never /a/ (page counts) or anything else
    return u.pathname;
  } catch (_) {
    return null;
  }
}
export function noteApiFailure(path, status, ms) {
  push(
    api,
    { t: now(), path: apiTemplate(path), status: status | 0, ms: Math.max(0, Math.round(ms || 0)) },
    MAX_API,
  );
}

/* Watches fetch() without touching it: the caller gets the browser's own promise and Response,
   its AbortController still works, no body is read and nothing is retried. Only failed
   same-origin /api/ calls are noted. */
function wrapFetch() {
  const orig = window.fetch;
  if (typeof orig !== "function" || orig.__asnmWrapped) return;
  const wrapped = function (input, init) {
    const p = orig.apply(this, arguments);
    let path = null;
    try {
      path = sameOriginApiPath(input);
    } catch (_) {}
    if (path && p && typeof p.then === "function") {
      const t0 = performance.now ? performance.now() : now();
      const ms = () => (performance.now ? performance.now() : now()) - t0;
      p.then(
        (r) => {
          if (r && !r.ok) noteApiFailure(path, r.status, ms());
        },
        (err) => {
          if (!err || err.name !== "AbortError") noteApiFailure(path, 0, ms());
        },
      );
    }
    return p;
  };
  wrapped.__asnmWrapped = true;
  window.fetch = wrapped;
}

/* ---------------- device ---------------- */

const mq = (q) => {
  try {
    return window.matchMedia(q).matches;
  } catch (_) {
    return false;
  }
};
function osOf(ua) {
  return /iPhone|iPad|iPod/i.test(ua)
    ? "iOS"
    : /Android/i.test(ua)
      ? "Android"
      : /CrOS/i.test(ua)
        ? "ChromeOS"
        : /Mac OS X/i.test(ua)
          ? navigator.maxTouchPoints > 1
            ? "iPadOS"
            : "macOS"
          : /Windows/i.test(ua)
            ? "Windows"
            : /Linux/i.test(ua)
              ? "Linux"
              : "Other";
}
function browserOf(ua) {
  return /Edg\//i.test(ua)
    ? "Edge"
    : /SamsungBrowser/i.test(ua)
      ? "Samsung Internet"
      : /Firefox\/|FxiOS/i.test(ua)
        ? "Firefox"
        : /Chrome\/|CriOS/i.test(ua)
          ? "Chrome"
          : /Safari\//i.test(ua)
            ? "Safari"
            : "Other";
}
/** Display and input flags only: no raw user agent, no time zone, no screen-reader guess. */
export function device() {
  const ua = navigator.userAgent || "";
  const root = document.documentElement;
  return {
    vw: window.innerWidth,
    vh: window.innerHeight,
    dpr: Math.round((window.devicePixelRatio || 1) * 100) / 100,
    scheme: root.getAttribute("data-theme") || (mq("(prefers-color-scheme: dark)") ? "dark" : "light"),
    themeSet: (() => {
      try {
        return localStorage.getItem("asnm.theme") ? "chosen" : "system";
      } catch (_) {
        return "system";
      }
    })(),
    reducedMotion: mq("(prefers-reduced-motion: reduce)"),
    contrast: mq("(prefers-contrast: more)") ? "more" : mq("(prefers-contrast: less)") ? "less" : "no-preference",
    forcedColors: mq("(forced-colors: active)"),
    pointer: mq("(pointer: coarse)") ? "coarse" : mq("(pointer: fine)") ? "fine" : "none",
    hover: mq("(hover: hover)"),
    orientation: mq("(orientation: portrait)") ? "portrait" : "landscape",
    lang: (navigator.language || "").slice(0, 20),
    os: osOf(ua),
    browser: browserOf(ua),
    online: navigator.onLine !== false,
  };
}

export function buildTag() {
  const m = document.querySelector('meta[name="asnm-build"]');
  return m ? scrub(m.getAttribute("content"), 80) : "";
}

/* ---------------- snapshot ---------------- */

/** What a report would carry, frozen at the moment the sheet opens.
    route: { path, view, tpl, query }; listing: { id, name } on a listing page. */
export function snapshot({ route = {}, listing = null } = {}) {
  const ctx = { v: 1 };
  const r = {
    path: scrubPath(route.path || location.pathname),
  };
  if (route.view && /^[\w-]{1,40}$/.test(route.view)) r.view = route.view;
  if (route.tpl && /^[\w/:.-]{1,80}$/.test(route.tpl)) r.tpl = route.tpl;
  const q = safeQuery(route.query || Object.fromEntries(new URLSearchParams(location.search)));
  if (Object.keys(q).length) r.query = q;
  ctx.route = r;
  if (listing && listing.id && /^[a-z0-9-]{4,80}$/i.test(listing.id)) {
    ctx.listing = { id: listing.id };
    if (listing.name) ctx.listing.name = scrub(listing.name, 120);
  }
  ctx.device = device();
  const build = buildTag();
  if (build) ctx.build = build;
  if (crumbs.length) ctx.crumbs = crumbs.map((c) => ({ ...c }));
  if (errors.length) ctx.errors = errors.map((e) => ({ ...e }));
  if (api.length) ctx.api = api.map((a) => ({ ...a }));
  return ctx;
}

/** The plain-words list the sheet shows under "Included". */
export function describe(ctx) {
  const out = [];
  if (ctx.route) out.push(`This page (${ctx.route.path})`);
  if (ctx.listing && ctx.listing.name) out.push(`The listing: ${ctx.listing.name}`);
  if (ctx.route && ctx.route.query) out.push("The search and filter choices on this page (never who a program serves)");
  if (ctx.device)
    out.push(
      `Display settings: ${ctx.device.vw}×${ctx.device.vh}, ${ctx.device.scheme} mode, ${ctx.device.os}, ${ctx.device.browser}`,
    );
  if (ctx.build) out.push(`Site version ${ctx.build}`);
  if (ctx.crumbs)
    out.push(
      ctx.crumbs.length === 1
        ? "The last screen you visited"
        : `The last ${ctx.crumbs.length} screens and filters you used`,
    );
  if (ctx.errors) out.push(`${ctx.errors.length} recent error message${ctx.errors.length === 1 ? "" : "s"} from this page`);
  if (ctx.api) out.push(`${ctx.api.length} recent request${ctx.api.length === 1 ? "" : "s"} to our site that failed`);
  return out;
}

/* ---------------- first-party page counts (Umami) ---------------- */

let ANALYTICS = false;
/** Load the counter from our own address when /api/config names a website. */
export function initAnalytics(cfg) {
  if (ANALYTICS || !cfg || !cfg.umami_website_id) return false;
  const id = String(cfg.umami_website_id);
  if (!/^[0-9a-f-]{36}$/i.test(id)) return false;
  if (document.querySelector('script[src="/a/script.js"]')) return false;
  const s = document.createElement("script");
  s.defer = true;
  s.src = "/a/script.js";
  s.setAttribute("data-website-id", id);
  s.setAttribute("data-host-url", "/a");
  s.setAttribute("data-auto-track", "true");
  // Addresses are counted without their query (?w= says who a program serves).
  s.setAttribute("data-exclude-search", "true");
  s.setAttribute("data-exclude-hash", "true");
  document.head.appendChild(s);
  ANALYTICS = true;
  return true;
}
const EVENT_NAMES = new Set(["fb_open", "fb_submit", "fb_vote", "search_zero", "outbound_click", "map_open"]);
/** A named event with short, non-personal values. Never throws, never blocks. */
export function trackEvent(name, data) {
  try {
    if (!EVENT_NAMES.has(name)) return;
    const u = window.umami;
    if (!u || typeof u.track !== "function") return;
    const clean = {};
    for (const [k, v] of Object.entries(data || {})) {
      if (AUDIENCE_KEYS.has(k) || /email|phone|name|who|disab|audience/i.test(k)) continue;
      if (typeof v === "number" || typeof v === "boolean") clean[k] = v;
      else if (typeof v === "string") {
        const s = scrubValue(v).slice(0, 40);
        if (s && !/\b(who|disabilit(?:y|ies)|audience)\b/i.test(s)) clean[k] = s;
      }
    }
    u.track(name, clean);
  } catch (_) {}
}

/* ---------------- install ---------------- */

let INSTALLED = false;
export function installTelemetry() {
  if (INSTALLED || typeof window === "undefined") return;
  INSTALLED = true;
  window.addEventListener("error", (e) => {
    if (!e || !e.message) return; // resource load errors carry no message
    noteError(e.message, { src: e.filename, line: e.lineno, col: e.colno });
  });
  window.addEventListener("unhandledrejection", (e) => {
    const r = e && e.reason;
    noteError(r && r.message ? r.message : String(r || "Unhandled rejection"), {});
  });
  wrapFetch();
  document.addEventListener(
    "click",
    (e) => {
      const t = e.target && e.target.closest ? e.target : null;
      if (!t) return;
      const c = t.closest("[data-crumb]");
      if (c) crumb("click", c.getAttribute("data-crumb"));
      const a = t.closest("a[href]");
      if (a) {
        try {
          const u = new URL(a.getAttribute("href"), location.href);
          if ((u.protocol === "https:" || u.protocol === "http:") && u.origin !== location.origin)
            trackEvent("outbound_click", { host: u.hostname.replace(/^www\./, "") });
        } catch (_) {}
      }
    },
    true,
  );
}

/** Tests only. */
export function _reset() {
  crumbs.length = 0;
  errors.length = 0;
  api.length = 0;
}
