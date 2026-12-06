// Origin-scoped Cloudflare Access service-token headers.
//
// IMPORTANT: Never attach Access headers with Playwright's context-wide
// header map, which forwards secrets to third-party origins (Google Fonts,
// UserWay, Turnstile, OpenFreeMap). Intercept requests and add headers ONLY
// when the request origin exactly matches the target ASNM origin.

import { getAccessCredentials } from "./target.mjs";

export function accessHeadersForUrl(url, targetOrigin, env = process.env) {
  const creds = getAccessCredentials(env);
  if (!creds) return {};
  try {
    if (new URL(url).origin !== targetOrigin) return {};
  } catch {
    return {};
  }
  return {
    "CF-Access-Client-Id": creds.clientId,
    "CF-Access-Client-Secret": creds.clientSecret,
  };
}

export async function installOriginScopedAccess(context, targetOrigin, env = process.env) {
  const creds = getAccessCredentials(env);
  if (!creds) return false;

  await context.route("**/*", async (route) => {
    const req = route.request();
    let requestOrigin;
    try {
      requestOrigin = new URL(req.url()).origin;
    } catch {
      await route.continue();
      return;
    }

    if (requestOrigin !== targetOrigin) {
      await route.continue();
      return;
    }

    const headers = {
      ...req.headers(),
      ...accessHeadersForUrl(req.url(), targetOrigin, env),
    };
    await route.continue({ headers });
  });
  return true;
}
