// Avatar 5 — Jordan (Rehab Clinician / CTRS Referral Partner)
// TS-02 + TS-03 + TS-05: Empty-state sport/state fallback, /events + /events.ics +
// /events.xml feeds, gibberish search error copy, and /update/:uuid?fix=1 step flow.

import { test, expect } from "../helpers/fixtures.mjs";
import { apiGet } from "../helpers/guard.mjs";

test.describe("Avatar 5 (Jordan) — Rehab Clinician", () => {
  test("verifies empty-state fallback, event feeds, gibberish search, and /update?fix=1", async ({
    page,
    request,
    target,
    runtime,
  }) => {
    test.skip(runtime.isGated, "Target is behind the beta gate.");

    // Empty-state fallback on a sport/state pair with zero listings (skiing in Florida).
    await page.goto("/sports/skiing?st=FL");
    await expect(page.locator("main")).toContainText(/No skiing listed in Florida yet/i);
    await expect(page.locator('main a[href^="/add/program"]').first()).toBeVisible();

    // Events page & machine-readable feeds.
    await page.goto("/events");
    await expect(page.locator("h1")).toBeVisible();

    const ics = await apiGet(request, "/events.ics", target);
    expect(ics.status()).toBe(200);
    expect(ics.headers()["content-type"] || "").toContain("text/calendar");

    const rss = await apiGet(request, "/events.xml", target);
    expect(rss.status()).toBe(200);
    expect(rss.headers()["content-type"] || "").toMatch(/xml/i);

    // Gibberish location search error message (note non-breaking hyphen in "5-digit").
    await page.goto("/near/zzzzzz99999");
    await expect(page.locator("h1")).toContainText(/We couldn't find "zzzzzz99999"/i);
    await expect(page.locator("main")).toContainText(/city and state/i);

    // "Something's wrong?" 2-step fix flow on a real listing UUID.
    if (runtime.sampleOrgId) {
      await page.goto(`/update/${runtime.sampleOrgId}?fix=1`);
      await expect(page.locator("h1")).toHaveText(/Something's wrong\?/i);
      await expect(page.locator("main")).toContainText(/Step 1 of 2/i);

      // Scope inputs to the active step (.ck-step:not([hidden])) since hidden steps also hold fields.
      const activeStep = page.locator(".ck-step:not([hidden])");
      await expect(activeStep).toBeVisible();
    }
  });
});
