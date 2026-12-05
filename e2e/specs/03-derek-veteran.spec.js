// Avatar 3 — Derek (Rural Veteran: veterans, brain, physical)
// TS-01 + TS-02: Wide-radius search (?mi=250), distance picker chips, interactive
// state map (?map=1) reaching .mp-stage.is-ready with canvas + zero CSP errors,
// and /resources/veteran-owned-businesses.

import { test, expect } from "../helpers/fixtures.mjs";

test.describe("Avatar 3 (Derek) — Rural Veteran", () => {
  test("widens radius, loads the interactive state map cleanly, and visits veteran resources", async ({
    page,
    runtime,
  }) => {
    test.skip(runtime.isGated, "Target is behind the beta gate.");

    const encodedCity = encodeURIComponent(runtime.preferredCity);
    await page.goto(`/near/${encodedCity}?mi=250&w=veterans`);
    await expect(page.locator("h1")).toContainText(/Programs near/i);

    // Open the filters drawer if collapsed so distance picker chips are visible.
    const filterToggle = page.locator('button.fx-btn[aria-controls="nr-fx"]');
    if (await filterToggle.count()) {
      const expanded = await filterToggle.getAttribute("aria-expanded");
      if (expanded !== "true") await filterToggle.click();
    }
    const distChips = page.locator("nav.nr-dist a.chip");
    await expect(distChips.first()).toBeVisible();

    // Interactive map view on the active state (WI on staging, CO/CA/etc. on local sample).
    await page.goto(`/states/${runtime.preferredState}?map=1`);
    await expect(page.locator("main")).toBeVisible();
    await expect(page.locator(".mp-stage.is-ready")).toBeVisible({ timeout: 20_000 });
    await expect(page.locator("#mp-canvas canvas")).toBeVisible();
    await expect(page.locator(".mp-stage.is-failed")).toHaveCount(0);

    // Veteran-owned adaptive businesses resource page.
    await page.goto("/resources/veteran-owned-businesses");
    await expect(page.locator("h1")).toHaveText(/Support Veteran-Owned Businesses/i);
  });
});
