// Fail-closed write protection for Playwright browser contexts and API calls.
// Any non-read request (POST/PUT/PATCH/DELETE) to the target origin is aborted
// unless target.canWrite is explicitly true.

import { accessHeadersForUrl } from "./access.mjs";

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const TELEMETRY_PATHS = [/^\/cdn-cgi\/rum(?:$|\?)/, /^\/api\/a\/send(?:$|\?)/];

export async function installWriteGuard(context, target) {
  if (target.canWrite) return;

  await context.route("**/*", async (route) => {
    const req = route.request();
    let requestUrl;
    try {
      requestUrl = new URL(req.url());
    } catch {
      await route.continue();
      return;
    }

    if (requestUrl.origin !== target.origin) {
      await route.continue();
      return;
    }

    const method = req.method().toUpperCase();
    if (SAFE_METHODS.has(method)) {
      await route.fallback();
      return;
    }
    const pathname = requestUrl.pathname;
    if (TELEMETRY_PATHS.some((re) => re.test(pathname))) {
      // Quietly sink analytics beacons on read-only runs so bots don't pollute
      // production visit counts or trigger ERR_BLOCKED_BY_CLIENT console errors.
      await route.fulfill({ status: 204, body: "" });
      return;
    }
    await route.abort("blockedbyclient");
  });
}

export async function apiGet(request, pathOrUrl, target) {
  const url = pathOrUrl.startsWith("http")
    ? pathOrUrl
    : `${target.baseUrl}${pathOrUrl.startsWith("/") ? "" : "/"}${pathOrUrl}`;
  const headers = accessHeadersForUrl(url, target.origin);
  return request.get(url, { headers });
}

export async function apiPost(request, pathOrUrl, data, target) {
  if (!target.canWrite) {
    throw new Error(
      `Refused POST ${pathOrUrl}: writes are disabled for target "${target.mode}" (${target.baseUrl}).`,
    );
  }
  const url = pathOrUrl.startsWith("http")
    ? pathOrUrl
    : `${target.baseUrl}${pathOrUrl.startsWith("/") ? "" : "/"}${pathOrUrl}`;
  const headers = {
    "content-type": "application/json",
    ...accessHeadersForUrl(url, target.origin),
  };
  return request.post(url, { headers, data });
}
