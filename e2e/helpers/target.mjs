// Resolves the active E2E target and enforces strict fail-closed write guards.
// Never guess production from a loose substring check: both target mode and
// hostname must pass an explicit allowlist before any write test may run.

export const DEFAULT_URLS = {
  local: "http://127.0.0.1:8787",
  staging: "https://staging.adaptivesportsnearme.com",
  production: "https://adaptivesportsnearme.com",
};

export const WRITE_ALLOWED_HOSTS = new Set([
  "127.0.0.1",
  "localhost",
  "staging.adaptivesportsnearme.com",
  "staging-adaptivesportsnearme.adapt-to-life.workers.dev",
]);

export function inferTarget(rawTarget, rawBaseUrl) {
  if (rawTarget) {
    const normalized = String(rawTarget).trim().toLowerCase();
    if (normalized === "prod") return "production";
    if (normalized === "local" || normalized === "staging" || normalized === "production") {
      return normalized;
    }
    throw new Error(
      `Unsupported ASNM_TARGET "${rawTarget}". Use "local", "staging", or "production".`,
    );
  }
  if (rawBaseUrl) {
    const host = new URL(rawBaseUrl).hostname.toLowerCase();
    if (host === "127.0.0.1" || host === "localhost") return "local";
    if (host.includes("staging") || host.endsWith(".workers.dev")) return "staging";
    return "production";
  }
  return "local";
}

export function resolveTarget(env = process.env) {
  const mode = inferTarget(env.ASNM_TARGET, env.ASNM_BASE_URL);
  const rawUrl = (env.ASNM_BASE_URL || DEFAULT_URLS[mode]).replace(/\/+$/, "");
  const parsed = new URL(rawUrl);
  const hostname = parsed.hostname.toLowerCase();

  if (mode === "production" && WRITE_ALLOWED_HOSTS.has(hostname)) {
    throw new Error(`ASNM_TARGET=production cannot point at non-production host "${hostname}".`);
  }

  const hostAllowsWrites = WRITE_ALLOWED_HOSTS.has(hostname);
  const allowWritesFlag = env.ASNM_ALLOW_WRITES === "1";
  const canWrite =
    mode !== "production" &&
    hostAllowsWrites &&
    (mode === "local" || allowWritesFlag);

  const isLocalGate = mode === "local" && env.ASNM_GATE_LOCAL === "1";
  const isPi = env.ASNM_PI_MODE === "1" || process.arch === "arm64";

  return {
    mode,
    baseUrl: rawUrl,
    origin: parsed.origin,
    hostname,
    canWrite,
    isLocal: mode === "local",
    isStaging: mode === "staging",
    isProduction: mode === "production",
    isLocalGate,
    isPi,
    // Staging Worker Previews intentionally omit Resend email/webhook secrets.
    expectEmailDelivery: false,
    authStatePath: env.ASNM_STORAGE_STATE || "",
  };
}

export function getAccessCredentials(env = process.env) {
  const clientId = (env.CF_ACCESS_CLIENT_ID || "").trim();
  const clientSecret = (env.CF_ACCESS_CLIENT_SECRET || "").trim();
  if (!clientId || !clientSecret) return null;
  return { clientId, clientSecret };
}
