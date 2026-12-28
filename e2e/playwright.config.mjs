import { defineConfig } from "@playwright/test";
import { existsSync } from "node:fs";
import { resolveTarget } from "./helpers/target.mjs";

const target = resolveTarget();
const port = Number(new URL(target.baseUrl).port || 8787);

const chromiumExecutable = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined;
const launchOptions = {
  ...(chromiumExecutable ? { executablePath: chromiumExecutable } : {}),
  args: [
    "--enable-unsafe-swiftshader",
    "--use-gl=angle",
    "--use-angle=swiftshader",
  ],
};

const storageState =
  target.authStatePath && existsSync(target.authStatePath)
    ? target.authStatePath
    : undefined;

const webServer =
  target.isLocal && process.env.ASNM_NO_SERVER !== "1"
    ? {
        command: target.isLocalGate
          ? `npx wrangler@4 dev --env staging --local --ip 127.0.0.1 --port ${port} --var PRELAUNCH:true --var ADMIN_AUTH_SIGNING_KEY:local-e2e-signing-key-only`
          : `npx wrangler@4 dev --env staging --local --ip 127.0.0.1 --port ${port}`,
        cwd: "..",
        url: `${target.baseUrl}/robots.txt`,
        reuseExistingServer: !process.env.CI && !target.isLocalGate,
        timeout: 120_000,
      }
    : undefined;

export default defineConfig({
  testDir: "./specs",
  testMatch: "**/*.spec.js",
  timeout: target.isPi ? 60_000 : 45_000,
  expect: {
    timeout: target.isPi ? 15_000 : 10_000,
  },
  // Keep workers at 1 on Raspberry Pi (limited RAM/CPU) and whenever writes are
  // enabled so FORM_LIMITER (60 requests/minute) is respected.
  workers: target.isPi || target.canWrite ? 1 : 2,
  retries: process.env.CI ? 1 : 0,
  reporter: [
    ["list"],
    ["html", { open: "never", outputFolder: "playwright-report" }],
    ["json", { outputFile: "playwright-report/results.json" }],
  ],
  use: {
    baseURL: target.baseUrl,
    trace: "on-first-retry",
    screenshot: "only-on-failure",
    launchOptions,
    ...(storageState ? { storageState } : {}),
  },
  projects: [
    {
      name: "desktop-chromium",
      use: {
        browserName: "chromium",
        viewport: { width: 1280, height: 800 },
      },
    },
    {
      name: "mobile-chromium",
      use: {
        browserName: "chromium",
        viewport: { width: 390, height: 844 },
        isMobile: true,
        hasTouch: true,
      },
    },
  ],
  webServer,
});
