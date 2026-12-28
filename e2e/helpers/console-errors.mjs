const ALLOWED_CONSOLE_URLS = [
  /\/api\/profile-auth\/session(?:\?|$)/,
  /\/api\/org-auth\/session(?:\?|$)/,
  /\/api\/beta-auth\/session(?:\?|$)/,
  /\/api\/beta-auth\/request-link(?:\?|$)/,
  /challenges\.cloudflare\.com\/cdn-cgi\/challenge-platform/,
  /challenges\.cloudflare\.com\/turnstile/,
];

const USERWAY_SOURCE = /https?:\/\/(?:[a-z0-9-]+\.)*userway\.org(?:[/:?#]|$)/i;

export function isAllowedCspViolation(violation) {
  return USERWAY_SOURCE.test(String(violation || ""));
}

export function isAllowedPageError(error) {
  return USERWAY_SOURCE.test(String(error?.stack || ""));
}

export function isAllowedConsoleError(msg, allowNotFound = false) {
  const text = msg.text() || "";
  const url = msg.location()?.url || "";

  if (USERWAY_SOURCE.test(url) || USERWAY_SOURCE.test(text)) return true;
  if (ALLOWED_CONSOLE_URLS.some((pattern) => pattern.test(url))) return true;
  if (/Failed to load resource: the server responded with a status of (401|503)/.test(text)) {
    if (!url || ALLOWED_CONSOLE_URLS.some((pattern) => pattern.test(url))) return true;
  }
  if (allowNotFound && /status of 404/.test(text)) return true;
  if (/challenges\.cloudflare\.com/i.test(text)) return true;
  return false;
}
