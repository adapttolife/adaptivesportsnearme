// First-party page counts: the site's own Umami (analytics.adaptivesportsnearme.com, behind
// Cloudflare Access), reached through this Worker so the browser only ever talks to our own
// address and the content-security policy stays 'self'.
//
//   GET  /a/script.js  -> Umami's tracker, fetched with the Access service token, cached an hour.
//   POST /a/api/send   -> one tracker event, same-origin only, at most 8 KB, forwarded with the
//                         visitor's IP in x-asnm-client-ip (Umami: CLIENT_IP_HEADER) and a 3 s limit.
//
// Never breaks the site: unconfigured, unreachable, slow or refused, both answer 204 with an
// empty body. Configured only where wrangler sets UMAMI_HOST and UMAMI_WEBSITE_ID (production);
// staging and previews leave them empty, so they never count into production's numbers.
// Before the tracker's data leaves, addresses lose their query and hash (?w= says who a program
// serves), a /near/ ZIP keeps its first 3 digits, and a referrer keeps only its origin.

export const UMAMI_BODY_MAX = 8192;
export const UMAMI_TIMEOUT_MS = 3000;
const PROD_HOSTS = new Set([
  "adaptivesportsnearme.com",
  "www.adaptivesportsnearme.com",
]);
const SENSITIVE_KEY_RE = /(who|disab|audience|email|phone|name|address|token)/i;

function host(env) {
  const h = String(env.UMAMI_HOST || "").trim().replace(/\/+$/, "");
  return /^https:\/\/[a-z0-9.-]+(?::\d+)?$/i.test(h) ? h : "";
}
function websiteId(env) {
  const id = String(env.UMAMI_WEBSITE_ID || "").trim();
  return /^[0-9a-f-]{36}$/i.test(id) ? id : "";
}

/** Counting is on: both vars set, and in production only on the site's own hostnames
    (a production-config preview URL never counts). */
export function umamiEnabled(env, url) {
  if (!host(env) || !websiteId(env)) return false;
  if ((env.ENV_NAME || "production") === "production" && url && !PROD_HOSTS.has(url.hostname))
    return false;
  return true;
}
/** The website id /api/config hands the app, or "" when counting is off here. */
export function umamiWebsiteId(env, url) {
  return umamiEnabled(env, url) ? websiteId(env) : "";
}

function silent(contentType) {
  const headers = { "cache-control": "no-store" };
  if (contentType) headers["content-type"] = contentType;
  return new Response(null, { status: 204, headers });
}
function accessHeaders(env) {
  const h = {};
  if (env.UMAMI_ACCESS_CLIENT_ID) h["CF-Access-Client-Id"] = String(env.UMAMI_ACCESS_CLIENT_ID);
  if (env.UMAMI_ACCESS_CLIENT_SECRET)
    h["CF-Access-Client-Secret"] = String(env.UMAMI_ACCESS_CLIENT_SECRET);
  return h;
}
async function upstream(fetchImpl, url, init, ms) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    return await fetchImpl(url, { ...init, redirect: "manual", signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
}

/** Same-origin only: Sec-Fetch-Site says so, or (older browsers) Origin matches. */
export function sameOrigin(request, url) {
  const site = request.headers.get("Sec-Fetch-Site");
  if (site) return site === "same-origin";
  const origin = request.headers.get("Origin");
  return !!origin && origin === url.origin;
}

function pathOnly(raw) {
  if (typeof raw !== "string") return raw;
  let p = raw.split(/[?#]/)[0] || "/";
  try {
    // A full URL keeps only its path.
    if (/^https?:\/\//i.test(p)) p = new URL(p).pathname;
  } catch (_) {
    return "/";
  }
  return p.replace(/^(\/near\/[^/]*?)\b(\d{3})\d{2}(?:-\d{4})?\b/, "$1$2").slice(0, 500);
}
function originOnly(raw) {
  if (typeof raw !== "string" || !raw) return raw;
  try {
    const u = new URL(raw);
    return u.protocol === "https:" || u.protocol === "http:" ? u.origin : "";
  } catch (_) {
    return "";
  }
}
/** The tracker's payload with addresses trimmed and personal-looking event data dropped. */
export function scrubUmamiPayload(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const p = body.payload;
  if (!p || typeof p !== "object" || Array.isArray(p)) return null;
  const out = { ...p };
  if ("url" in out) out.url = pathOnly(out.url);
  if ("referrer" in out) out.referrer = originOnly(out.referrer);
  if (out.data && typeof out.data === "object" && !Array.isArray(out.data)) {
    const data = {};
    for (const [k, v] of Object.entries(out.data)) {
      if (SENSITIVE_KEY_RE.test(k)) continue;
      if (typeof v === "string") {
        if (/@|\b(who|disabilit(?:y|ies)|audience)\b/i.test(v)) continue;
        data[k] = v.slice(0, 80);
      } else if (typeof v === "number" || typeof v === "boolean") data[k] = v;
    }
    out.data = data;
  }
  return { type: body.type === "identify" ? "identify" : "event", payload: out };
}

/** GET /a/script.js */
export async function handleUmamiScript(request, env, url, fetchImpl = fetch) {
  if (request.method !== "GET" && request.method !== "HEAD") return silent("text/javascript");
  if (!umamiEnabled(env, url)) return silent("text/javascript");
  try {
    const r = await upstream(
      fetchImpl,
      `${host(env)}/script.js`,
      { method: "GET", headers: accessHeaders(env) },
      UMAMI_TIMEOUT_MS,
    );
    const type = (r.headers.get("content-type") || "").toLowerCase();
    // An Access login page (HTML, or a redirect) is never served as the script.
    if (r.status !== 200 || !/javascript|ecmascript/.test(type)) return silent("text/javascript");
    const body = await r.text();
    return new Response(request.method === "HEAD" ? null : body, {
      status: 200,
      headers: {
        "content-type": "application/javascript; charset=utf-8",
        "cache-control": "public, max-age=3600",
        "x-content-type-options": "nosniff",
      },
    });
  } catch (_) {
    return silent("text/javascript");
  }
}

/** POST /a/api/send */
export async function handleUmamiSend(request, env, url, fetchImpl = fetch) {
  if (request.method !== "POST") return silent();
  if (!sameOrigin(request, url)) return new Response(null, { status: 403, headers: { "cache-control": "no-store" } });
  const declared = Number(request.headers.get("content-length") || 0);
  if (Number.isFinite(declared) && declared > UMAMI_BODY_MAX)
    return new Response(null, { status: 413, headers: { "cache-control": "no-store" } });
  let raw;
  try {
    const buf = await request.arrayBuffer();
    if (buf.byteLength > UMAMI_BODY_MAX)
      return new Response(null, { status: 413, headers: { "cache-control": "no-store" } });
    raw = new TextDecoder().decode(buf);
  } catch (_) {
    return silent();
  }
  if (!umamiEnabled(env, url)) return silent();
  let body;
  try {
    body = scrubUmamiPayload(JSON.parse(raw));
  } catch (_) {
    body = null;
  }
  if (!body) return silent();
  // The tracker names its website; only ours is forwarded.
  body.payload.website = websiteId(env);
  const headers = {
    ...accessHeaders(env),
    "Content-Type": "application/json",
    "User-Agent": request.headers.get("User-Agent") || "",
    "x-asnm-client-ip": request.headers.get("CF-Connecting-IP") || "",
  };
  const cache = request.headers.get("x-umami-cache");
  if (cache && cache.length < 2048) headers["x-umami-cache"] = cache;
  try {
    const r = await upstream(
      fetchImpl,
      `${host(env)}/api/send`,
      { method: "POST", headers, body: JSON.stringify(body) },
      UMAMI_TIMEOUT_MS,
    );
    if (r.status !== 200) return silent();
    const type = (r.headers.get("content-type") || "").toLowerCase();
    if (!type.includes("json")) return silent();
    const text = await r.text();
    if (text.length > 4096) return silent();
    return new Response(text, {
      status: 200,
      headers: { "content-type": "application/json", "cache-control": "no-store" },
    });
  } catch (_) {
    return silent();
  }
}

/** Both /a/ routes, or null for any other address. */
export function handleAnalytics(request, env, url, fetchImpl = fetch) {
  if (url.pathname === "/a/script.js") return handleUmamiScript(request, env, url, fetchImpl);
  if (url.pathname === "/a/api/send") return handleUmamiSend(request, env, url, fetchImpl);
  if (url.pathname.startsWith("/a/")) return Promise.resolve(silent());
  return null;
}
