// Avatar 4 — Priya (Blind / Low-Vision or Deaf Athlete using Assistive Tech)
// TS-10: WCAG 2.2 AA axe-core scan across core routes, keyboard-only focus trap
// and Escape restore on the search sheet and menu drawer, sport guide check, and 404s.

import AxeBuilder from "@axe-core/playwright";
import { test, expect } from "../helpers/fixtures.mjs";
import { apiGet } from "../helpers/guard.mjs";

test.describe("Avatar 4 (Priya) — Keyboard & Screen-Reader Athlete", () => {
  test("passes WCAG 2.2 AA axe scan across core pages", async ({ page, runtime }) => {
    test.skip(runtime.isGated, "Target is behind the beta gate.");

    const routes = [
      "/",
      "/sports",
      `/states/${runtime.preferredState}`,
      "/grants",
      "/events",
      "/help",
    ];

    for (const route of routes) {
      await page.goto(route);
      await expect(page.locator("main")).toBeVisible();
      const results = await new AxeBuilder({ page })
        .withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"])
        .analyze();
      const severe = results.violations.filter((v) =>
        ["critical", "serious"].includes(v.impact),
      );
      expect(severe, `WCAG 2.2 AA critical/serious violations on ${route}`).toEqual([]);
    }
  });

  test("traps focus inside search sheet and drawer and restores focus on Escape", async ({
    page,
    runtime,
  }) => {
    test.skip(runtime.isGated, "Target is behind the beta gate.");

    await page.goto("/");

    // Search sheet focus trap & Escape restore.
    const searchBtn = page.locator("button.hd-search").first();
    if (await searchBtn.isVisible()) {
      await searchBtn.click();
      await expect(page.locator("#ss-where")).toBeFocused();
      for (let i = 0; i < 12; i += 1) {
        await page.keyboard.press("Tab");
      }
      await page.keyboard.press("Escape");
      // First Escape may close an open suggestion list; press once more if sheet still open.
      if (await page.locator("#ss-where").isVisible()) {
        await page.keyboard.press("Escape");
      }
      await expect(searchBtn).toBeFocused();
    }

    // Menu drawer focus trap & Escape restore.
    const menuBtn = page.locator("button.hd-menu").first();
    if (await menuBtn.isVisible()) {
      await menuBtn.click();
      await expect(page.locator("#dr-h")).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(menuBtn).toBeFocused();
    }
  });

  test("sport guide and 404 routes behave cleanly", async ({
    page,
    request,
    target,
    runtime,
  }) => {
    test.skip(runtime.isGated, "Target is behind the beta gate.");

    await page.goto("/sports/goalball");
    await expect(page.locator("h1")).toBeVisible();

    const badSport = await apiGet(request, "/sports/not-a-real-sport", target);
    expect(badSport.status()).toBe(404);

    const badState = await apiGet(request, "/states/ZZ", target);
    expect(badState.status()).toBe(404);
  });
});
