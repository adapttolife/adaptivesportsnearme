// Shared lane plumbing. Every lane PROPOSES into review_queue via proposeStmt and
// records evidence; the only direct organization writes anywhere in the pipeline are
// the two documented evidence columns (last_ok_at, last_checked_at) in validate.

import { fetchableUrl, sameSite } from "./public-url.js";

export const UA =
  "ASNM-Bot/1.0 (+https://adaptivesportsnearme.com/methodology)";

// One query: which of these orgs already have a pending item in this lane?
export async function pendingOrgIds(db, lane, ids) {
  if (!ids.length) return new Set();
  const marks = ids.map(() => "?").join(",");
  const { results } = await db
    .prepare(
      `SELECT DISTINCT organization_id FROM review_queue
     WHERE lane = ? AND status = 'pending' AND organization_id IN (${marks})`,
    )
    .bind(lane, ...ids)
    .all();
  return new Set(results.map((r) => r.organization_id));
}

export function proposeStmt(
  db,
  orgId,
  lane,
  change,
  evidence,
  confidence,
  now,
) {
  return db
    .prepare(
      `INSERT INTO review_queue (organization_id, lane, proposed_change, evidence, confidence, status, created_at)
     VALUES (?, ?, ?, ?, ?, 'pending', ?)`,
    )
    .bind(
      orgId,
      lane,
      JSON.stringify(change),
      JSON.stringify(evidence),
      confidence,
      now,
    );
}

// ---- Fetching an organization's website (ClickUp F-017) ----------------------
// website_url can come from anyone: POST /api/submit-organization stores one on a private draft.
// So the lanes only visit organizations a person has let in, re-check every URL (stored, redirected
// to, or found on a page) right before requesting it, stay on the organization's own domain, and
// run on a fixed allowance of requests.

// SQL: public, verified, or claimed. Drafts from the public form are none of these until an admin
// accepts them (acceptAdminQueueItem) or gives them a claim email.
export const REVIEWED_ORG = `(organizations.is_public = 1 OR organizations.verification_status = 'verified'
       OR TRIM(COALESCE(organizations.claim_email, '')) <> '')`;

// SQL: this lane has not visited the organization's site since ? (bind visitCutoff()). Per lane on
// purpose: enrich and classify page by id, so one lane's visit must not hide a row from the other.
// validate has its own seven-day limit on last_checked_at.
export const notVisitedBy = (
  lane,
) => `NOT EXISTS (SELECT 1 FROM link_checks WHERE link_checks.organization_id = organizations.id
       AND link_checks.checked_at > ? AND link_checks.lane = '${lane}')`;
const ORG_COOLDOWN_MS = 24 * 3600000;
export const visitCutoff = (now = Date.now()) =>
  new Date(now - ORG_COOLDOWN_MS).toISOString();

export const MAX_REDIRECTS = 3;
// One visit is at most two pages (HEAD then GET, or home then contact), each with its redirects.
export const REQUESTS_PER_ORG = 2 * (MAX_REDIRECTS + 1);
// The platform allows 50 subrequests a run, and a lane run makes fewer than 10 D1 calls.
export const REQUESTS_PER_RUN = 40;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const TIMEOUT_MS = 10000;

export function fetchBudget() {
  let run = 0;
  let org = 0;
  return {
    // False when this run can no longer cover a full visit: stop before the organization, not midway.
    startOrg() {
      org = 0;
      return run + REQUESTS_PER_ORG <= REQUESTS_PER_RUN;
    },
    take() {
      if (run >= REQUESTS_PER_RUN || org >= REQUESTS_PER_ORG) return false;
      run++;
      org++;
      return true;
    },
  };
}

// Follows redirects by hand so that every hop passes the same checks as the first URL.
// Resolves to { res, url, hops }, or { blocked, status } when a rule stopped it. Network errors throw.
async function guardedFetch(
  url,
  { site, budget, method = "GET", hops = 0, signal },
) {
  const home = fetchableUrl(site);
  let status = null;
  for (;;) {
    const target = fetchableUrl(url);
    if (!home || !target)
      return { blocked: "not a public web address", status };
    if (!sameSite(target, home))
      return {
        blocked: `goes to another site (${new URL(target).hostname})`,
        status,
      };
    if (hops > MAX_REDIRECTS) return { blocked: "too many redirects", status };
    if (!budget.take()) return { blocked: "request limit reached", status };
    const res = await fetch(target, {
      method,
      redirect: "manual",
      signal,
      headers: { "User-Agent": UA },
    });
    const location = REDIRECTS.has(res.status) && res.headers.get("Location");
    if (!location) return { res, url: target, hops };
    status = res.status;
    await discard(res);
    hops++;
    try {
      url = new URL(location, target).href;
    } catch {
      return { blocked: "unreadable redirect", status };
    }
  }
}

async function discard(res) {
  try {
    await res.body?.cancel();
  } catch {
    // already closed
  }
}

// Reads at most `cap` bytes, so a page cannot fill the Worker's memory.
async function readCapped(res, cap) {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let left = cap;
  while (left > 0) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    text += decoder.decode(value.subarray(0, left), { stream: true });
    left -= value.length;
  }
  await reader.cancel().catch(() => {});
  return text;
}

// Liveness probe. HEAD first, GET fallback for servers that reject HEAD.
// fatal=true means WE ran out of platform budget — the caller must record nothing false.
// blocked=true means one of our rules stopped the visit: that says nothing about whether the
// site is up, so the caller must not call it dead.
export async function checkUrl(url, { budget = fetchBudget() } = {}) {
  let at = url;
  let hops = 0;
  for (const method of ["HEAD", "GET"]) {
    try {
      const out = await guardedFetch(at, {
        site: url,
        budget,
        method,
        hops,
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (out.blocked)
        return {
          ok: false,
          blocked: true,
          status: out.status,
          detail: out.blocked.slice(0, 200),
        };
      const { status, ok } = out.res;
      await discard(out.res);
      if (
        method === "HEAD" &&
        (status === 405 || status === 403 || status >= 500)
      ) {
        at = out.url;
        hops = out.hops;
        continue;
      }
      return {
        ok: status < 400,
        status,
        detail: ok ? null : `HTTP ${status}`,
      };
    } catch (err) {
      const msg = String(err?.message || err);
      if (/too many subrequests/i.test(msg)) return { fatal: true };
      if (method === "GET")
        return { ok: false, status: null, detail: msg.slice(0, 200) };
    }
  }
  return { ok: false, status: null, detail: "unreachable" };
}

// Polite page fetch for extraction lanes. `site` is the organization's own website: a URL taken
// from a page is only fetched when it is on that domain. Resolves to { ok, status, detail }, with
// text and finalUrl when ok; { fatal: true } on subrequest exhaustion so lanes can stop without
// recording falsehoods.
export async function fetchText(
  url,
  { site = url, budget = fetchBudget(), cap = 300000 } = {},
) {
  try {
    const out = await guardedFetch(url, {
      site,
      budget,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (out.blocked)
      return {
        ok: false,
        status: out.status,
        detail: out.blocked.slice(0, 200),
      };
    const { status, ok } = out.res;
    if (!ok) {
      await discard(out.res);
      return { ok: false, status, detail: `HTTP ${status}` };
    }
    return {
      ok: true,
      status,
      detail: null,
      text: await readCapped(out.res, cap),
      finalUrl: out.url,
    };
  } catch (err) {
    const msg = String(err?.message || err);
    if (/too many subrequests/i.test(msg)) return { fatal: true };
    return { ok: false, status: null, detail: msg.slice(0, 200) };
  }
}

// Evidence of a visit. It is also what notVisitedBy() reads, so every visit records one.
export function linkCheckStmt(db, org, lane, check, now) {
  return db
    .prepare(
      `INSERT INTO link_checks (organization_id, url, ok, http_status, detail, lane, checked_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      org.id,
      org.website_url,
      check.ok ? 1 : 0,
      check.status,
      check.detail,
      lane,
      now,
    );
}

// ---- Labelling scraped proposals ---------------------------------------------
// Text read off a website is whatever that website says. These fields travel inside a proposal's
// evidence; every screen or tool that shows a proposal must print scrapedLabel().
export const SCRAPED_LABEL = "From the organization's website, unverified";
export const SCRAPED_EVIDENCE = {
  source: "organization_website",
  unverified: true,
  label: SCRAPED_LABEL,
};

// The label for a proposal, or "" when nothing in it was scraped. Rows filed before the label
// existed are recognised by lane and by where their hits came from.
export function scrapedLabel(lane, evidence) {
  const fromPage =
    evidence?.unverified === true ||
    lane === "enrich" ||
    (lane === "classify" &&
      (evidence?.hits || []).some((hit) => hit?.field === "page"));
  return fromPage ? SCRAPED_LABEL : "";
}
