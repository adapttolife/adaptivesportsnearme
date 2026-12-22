const MAX_URL_LENGTH = 500;

function ipv4Address(hostname) {
  const parts = hostname.split(".");
  return (
    parts.length === 4 &&
    parts.every(
      (part) =>
        /^\d+$/.test(part) && Number(part) >= 0 && Number(part) <= 255,
    )
  );
}

// Names that only ever mean "this machine" or "this private network".
const PRIVATE_SUFFIXES = [
  "localhost",
  "localdomain",
  "local",
  "internal",
  "intranet",
  "private",
  "corp",
  "home",
  "lan",
  "home.arpa",
];

const cleanHost = (hostname) =>
  String(hostname || "").toLowerCase().replace(/\.$/, "");

const underSuffix = (host, suffix) =>
  host === suffix || host.endsWith(`.${suffix}`);

// One DNS label. An empty one ("example..org", "localhost..") never matches.
const LABEL = /^[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?$/;

export function isPublicHostname(hostname) {
  const host = cleanHost(hostname);
  if (PRIVATE_SUFFIXES.some((s) => underSuffix(host, s))) return false;
  if (ipv4Address(host) || host.length > 253) return false;
  const labels = host.split(".");
  return (
    labels.length >= 2 &&
    labels.every((label) => LABEL.test(label)) &&
    !/^\d+$/.test(labels.at(-1))
  );
}

export function normalizePublicUrl(value) {
  const raw = String(value ?? "").trim();
  if (!raw) return "";
  if (raw.length > MAX_URL_LENGTH || /^[/\\]/.test(raw))
    throw new Error("url-invalid");
  const suppliedScheme = /^[a-z][a-z\d+.-]*:/i.test(raw);
  let url;
  try {
    url = new URL(suppliedScheme ? raw : `https://${raw}`);
  } catch {
    throw new Error("url-invalid");
  }
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    !isPublicHostname(url.hostname)
  )
    throw new Error("url-invalid");
  const normalized = url.toString();
  if (normalized.length > MAX_URL_LENGTH) throw new Error("url-invalid");
  return normalized;
}

// The URL a scheduled job may request, or null. Same rules as saving a URL, applied again at fetch
// time because rows stored before those rules were never checked, plus the default port only.
export function fetchableUrl(value) {
  try {
    const url = normalizePublicUrl(value);
    return url && !new URL(url).port ? url : null;
  } catch {
    return null;
  }
}

// Hosts where each customer gets a subdomain: two names under one of these are two different sites.
const SHARED_HOSTS = [
  "blogspot.com",
  "wordpress.com",
  "wixsite.com",
  "wixstudio.com",
  "editorx.io",
  "weebly.com",
  "weeblysite.com",
  "squarespace.com",
  "webflow.io",
  "godaddysites.com",
  "square.site",
  "myshopify.com",
  "strikingly.com",
  "jimdofree.com",
  "jimdosite.com",
  "webnode.com",
  "webs.com",
  "tripod.com",
  "angelfire.com",
  "carrd.co",
  "framer.website",
  "framer.app",
  "notion.site",
  "tumblr.com",
  "substack.com",
  "ghost.io",
  "teamsnapsites.com",
  "sportngin.com",
  "github.io",
  "gitlab.io",
  "netlify.app",
  "vercel.app",
  "pages.dev",
  "workers.dev",
  "trycloudflare.com",
  "ngrok.io",
  "ngrok.app",
  "ngrok-free.app",
  "herokuapp.com",
  "onrender.com",
  "fly.dev",
  "web.app",
  "firebaseapp.com",
  "appspot.com",
  "azurewebsites.net",
];
// Hosts where the customer's name can sit at any depth: only the exact same host is one site.
const EXACT_HOSTS = [
  "google.com",
  "run.app",
  "r2.dev",
  "cloudfront.net",
  "amazonaws.com",
  "windows.net",
  "azurestaticapps.net",
];

// "co.uk", "org.au": a second level that is part of the public suffix, under a two-letter country.
const COUNTRY_SECOND_LEVELS = new Set(
  "ac co com edu gob gouv gov govt ltd me mil net nhs nom or org plc police sch".split(
    " ",
  ),
);
// "k12.ca.us", "lib.ny.us": school, library and town names sit one level deeper under a US state.
const US_STATES = new Set(
  "ak al ar az ca co ct dc de fl ga hi ia id il in ks ky la ma md me mi mn mo ms mt nc nd ne nh nj nm nv ny oh ok or pa ri sc sd tn tx ut va vt wa wi wv wy".split(
    " ",
  ),
);
const US_LOCAL_LEVELS = new Set("cc cog dst gen k12 lib mus pvt tec".split(" "));

// The domain an organization registered: "www.example.org" -> "example.org". A short rule set, not
// the full Public Suffix List (this repo has no build step). An unlisted shared host reads as one
// site, which only widens where a redirect may go among that host's own customers.
export function registrableDomain(hostname) {
  const host = cleanHost(hostname);
  const labels = host.split(".");
  if (labels.length <= 2) return host;
  if (EXACT_HOSTS.some((s) => underSuffix(host, s))) return host;
  const shared = SHARED_HOSTS.find((s) => underSuffix(host, s));
  if (shared) return labels.slice(-(shared.split(".").length + 1)).join(".");
  const [third, second, top] = labels.slice(-3);
  let keep = 2;
  if (top === "us" && US_STATES.has(second))
    keep = US_LOCAL_LEVELS.has(third) ? 4 : 3;
  else if (top.length === 2 && COUNTRY_SECOND_LEVELS.has(second)) keep = 3;
  return labels.slice(-keep).join(".");
}

export function sameSite(a, b) {
  try {
    const [x, y] = [new URL(a).hostname, new URL(b).hostname];
    return (
      isPublicHostname(x) &&
      isPublicHostname(y) &&
      registrableDomain(x) === registrableDomain(y)
    );
  } catch {
    return false;
  }
}
