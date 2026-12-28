// A per-address limit on sign-in links, on top of the per-IP form limiter.
// Without it anyone could make us mail one address over and over from many IPs.
// Each ask is counted atomically (src/rate-limit.js), so asks sent together can't all pass.
// The links already issued to that address, read from the token table each sign-in kind
// writes, are the fallback while the rate_limits table is missing or can't answer.
import { takeHitOr } from "./rate-limit.js";

export const LINKS_PER_WINDOW = 3;
export const WINDOW_MINUTES = 15;

const TABLES = {
  admin: "admin_login_tokens",
  beta: "beta_login_tokens",
  organization: "organization_login_tokens",
  profile: "profile_login_tokens",
};

// True when this address has had LINKS_PER_WINDOW links in the last WINDOW_MINUTES.
// Call it once, right before issuing a link: it counts the ask.
export async function signInLinkLimited(env, kind, email, now = Date.now()) {
  if (!TABLES[kind]) throw new Error("Unknown sign-in kind");
  const address = String(email).toLowerCase();
  const issued = () => tooManyIssued(env.DB, kind, address, now);
  try {
    const taken = await takeHitOr(
      env,
      `signin-${kind}`,
      address,
      { limit: LINKS_PER_WINDOW, windowMs: WINDOW_MINUTES * 60_000 },
      async () => !(await issued()),
      now,
    );
    return !taken;
  } catch (err) {
    console.error("sign-in limit count failed", {
      kind,
      reason: String(err?.message || "").slice(0, 80),
    });
    return issued();
  }
}

// Fails open on a read error: the per-IP limiter fails closed on the same database first,
// and nobody should be locked out of signing in by a counting fault.
async function tooManyIssued(db, kind, address, now) {
  try {
    const since = new Date(now - WINDOW_MINUTES * 60_000).toISOString();
    const row = await db
      .prepare(
        `SELECT COUNT(*) AS n FROM ${TABLES[kind]} WHERE email = ? COLLATE NOCASE AND created_at > ?`,
      )
      .bind(address, since)
      .first();
    return Number(row?.n || 0) >= LINKS_PER_WINDOW;
  } catch (err) {
    console.error("sign-in limit check failed", {
      kind,
      reason: String(err?.message || "").slice(0, 80),
    });
    return false;
  }
}

export const SIGN_IN_LIMITED_MESSAGE = `We've sent a few sign-in links to that address already. Use the newest one, or try again in ${WINDOW_MINUTES} minutes.`;
