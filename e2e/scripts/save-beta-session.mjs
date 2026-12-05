#!/usr/bin/env node
// Interactive helper to save a 5-day beta session cookie (`asnm_beta`) into
// e2e/.auth/prod-beta.json (gitignored) for read-only production persona runs.
//
// Usage:
//   npm --prefix e2e run login
//   ASNM_TARGET=production ASNM_STORAGE_STATE=.auth/prod-beta.json npm --prefix e2e run test:prod

import { mkdirSync } from "node:fs";
import { chromium } from "@playwright/test";

const BASE_URL = (process.env.ASNM_BASE_URL || "https://adaptivesportsnearme.com").replace(/\/+$/, "");
const OUT_FILE = process.env.ASNM_STORAGE_STATE || ".auth/prod-beta.json";

mkdirSync(".auth", { recursive: true });

console.log(`Opening ${BASE_URL} in a visible browser window.`);
console.log("Complete your beta email sign-in, then wait until the directory loads.");

const browser = await chromium.launch({ headless: false });
const context = await browser.newContext();
const page = await context.newPage();

await page.goto(BASE_URL);
await page.waitForFunction(() => !document.querySelector("#beta-login"), null, {
  timeout: 5 * 60_000,
});

await context.storageState({ path: OUT_FILE });
console.log(`Saved beta session to ${OUT_FILE} (valid for 5 days).`);
await browser.close();
