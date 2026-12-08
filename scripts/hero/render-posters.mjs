#!/usr/bin/env node
// scripts/hero/render-posters.mjs — Renders exact 1:1 WebP posters directly
// from the live WebGL2 engine (dawn p=0 & day p=1 at 1920, 1280, tall-660),
// and optionally captures full-page desktop/mobile + dock zoom review shots.

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { renderBetaLandingHtml } from "../../src/beta-landing.js";

const ROOT = path.resolve(import.meta.dirname, "../..");
const PUBLIC_DIR = path.join(ROOT, "public");
const ART_DIR = path.join(PUBLIC_DIR, "beta/art");
const CAPTURE_HTML = path.join(import.meta.dirname, "capture.html");

function loadPlaywright() {
  const candidates = [
    path.join(ROOT, "e2e/package.json"),
    path.join(ROOT, "package.json"),
    ...(process.env.PLAYWRIGHT_PACKAGE_JSON ? [process.env.PLAYWRIGHT_PACKAGE_JSON] : []),
  ];
  for (const base of candidates) {
    if (!fs.existsSync(base)) continue;
    const req = createRequire(base);
    for (const pkg of ["@playwright/test", "playwright"]) {
      try {
        return req(pkg);
      } catch {}
    }
  }
  throw new Error("Could not resolve playwright or @playwright/test");
}

const { chromium } = loadPlaywright();

const args = process.argv.slice(2);
const reviewIdx = args.indexOf("--review");
const reviewDir = reviewIdx >= 0 ? path.resolve(args[reviewIdx + 1]) : null;
const postersOnly = args.includes("--posters-only");
const reviewOnly = args.includes("--review-only");

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".webp": "image/webp",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".bin": "application/octet-stream",
  ".json": "application/json",
};

function startStaticServer() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (url.pathname === "/capture.html") {
      res.writeHead(200, { "Content-Type": MIME[".html"] });
      fs.createReadStream(CAPTURE_HTML).pipe(res);
      return;
    }
    if (url.pathname === "/preview-page") {
      res.writeHead(200, { "Content-Type": MIME[".html"] });
      res.end(renderBetaLandingHtml(""));
      return;
    }
    const rel = url.pathname.replace(/^\/+/, "");
    const filePath = path.resolve(PUBLIC_DIR, rel);
    if (!filePath.startsWith(PUBLIC_DIR) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      res.writeHead(404);
      res.end("Not found");
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, { "Content-Type": MIME[ext] || "application/octet-stream" });
    fs.createReadStream(filePath).pipe(res);
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${port}` });
    });
  });
}

function pngToWebp(pngPath, webpPath, quality = 80) {
  execFileSync("ffmpeg", [
    "-y",
    "-i", pngPath,
    "-c:v", "libwebp",
    "-quality", String(quality),
    "-compression_level", "6",
    webpPath,
  ], { stdio: "ignore" });
}

const POSTER_SIZES = [
  { tag: "1920", width: 1920, height: 1072 },
  { tag: "1280", width: 1280, height: 714 },
  { tag: "tall-660", width: 660, height: 1183 },
];

const { server, baseUrl } = await startStaticServer();
const browser = await chromium.launch({
  ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
    ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH }
    : {}),
  args: [
    "--enable-unsafe-swiftshader",
    "--use-gl=angle",
    "--use-angle=swiftshader",
    "--ignore-gpu-blocklist",
  ],
});

try {
  if (!reviewOnly) {
    const tmpDir = "/tmp/asnm-hero-posters";
    fs.mkdirSync(tmpDir, { recursive: true });
    for (const sz of POSTER_SIZES) {
      const page = await browser.newPage({
        viewport: { width: sz.width, height: sz.height },
        deviceScaleFactor: 1,
      });
      page.on("pageerror", (e) => console.error("pageerror:", e));
      await page.goto(`${baseUrl}/capture.html`, { waitUntil: "networkidle" });
      await page.evaluate(() => window.__bootHero());

      // Dawn poster (p = 0.0) via direct canvas PNG export (fast & pixel-exact on SwiftShader!)
      const dawnDataUrl = await page.evaluate(() => {
        window.__hero.renderAt(0.0, 2.2, 0.0);
        const c = document.querySelector("canvas");
        c.getContext("webgl2")?.finish();
        return c.toDataURL("image/png");
      });
      const dawnPng = path.join(tmpDir, `dawn-${sz.tag}.png`);
      const dawnWebp = path.join(ART_DIR, `hero-dawn-v1-${sz.tag}.webp`);
      fs.writeFileSync(dawnPng, Buffer.from(dawnDataUrl.split(",")[1], "base64"));
      pngToWebp(dawnPng, dawnWebp, 80);

      // Day poster (p = 1.0, lively carve + cheerful dock)
      const dayDataUrl = await page.evaluate(() => {
        window.__hero.renderAt(1.0, 4.2, 14.0);
        const c = document.querySelector("canvas");
        c.getContext("webgl2")?.finish();
        return c.toDataURL("image/png");
      });
      const dayPng = path.join(tmpDir, `day-${sz.tag}.png`);
      const dayWebp = path.join(ART_DIR, `hero-day-v1-${sz.tag}.webp`);
      fs.writeFileSync(dayPng, Buffer.from(dayDataUrl.split(",")[1], "base64"));
      pngToWebp(dayPng, dayWebp, 80);

      const dSize = fs.statSync(dawnWebp).size;
      const mSize = fs.statSync(dayWebp).size;
      console.log(`Captured ${sz.tag} (${sz.width}x${sz.height}): dawn=${(dSize / 1024).toFixed(1)}KB, day=${(mSize / 1024).toFixed(1)}KB`);
      await page.close();
    }
  }

  if (reviewDir && !postersOnly) {
    fs.mkdirSync(reviewDir, { recursive: true });
    const configs = [
      { label: "desktop-1440", width: 1440, height: 900, dpr: 1 },
      { label: "mobile-390", width: 390, height: 844, dpr: 2 },
    ];
    for (const cfg of configs) {
      const page = await browser.newPage({
        viewport: { width: cfg.width, height: cfg.height },
        deviceScaleFactor: cfg.dpr,
      });
      const consoleErrors = [];
      page.on("console", (m) => { if (m.type() === "error") consoleErrors.push(m.text()); });
      page.on("pageerror", (e) => consoleErrors.push(String(e)));

      // Boot real page in manual hero mode (no competing rAF loop on SwiftShader!)
      await page.goto(`${baseUrl}/preview-page?hero=manual`, { waitUntil: "domcontentloaded" });
      await page.waitForTimeout(400);
      await page.evaluate(async () => {
        const mod = await import("/beta/hero-world.js?v=11");
        const hero = document.querySelector(".asnm-hero");
        const canvas = document.querySelector(".asnm-hero__world");
        canvas.style.transition = "none";
        window.__reviewCtrl = await mod.mountHeroWorld(hero, canvas, {
          manual: true,
          preserveDrawingBuffer: true,
          ignoreSession: true,
        });
      });

      const shotOpts = { animations: "disabled", timeout: 60000 };
      for (const [beat, day, simT] of [["dawn", 0.0, 2.2], ["firstlight", 0.15, 3.2], ["morning", 0.52, 5.4], ["day", 1.0, 4.1]]) {
        await page.evaluate(([d, st]) => {
          window.__reviewCtrl.renderAt(d, st, 14.0);
          document.querySelector(".asnm-hero__world").getContext("webgl2")?.finish();
        }, [day, simT]);
        await page.waitForTimeout(80);
        const outPath = path.join(reviewDir, `${cfg.label}-${beat}.png`);
        await page.screenshot({ path: outPath, ...shotOpts });
        console.log(`Review shot: ${outPath}`);
      }

      // Close-up crop of the dock + 4 cheering spectators during mid-cheer!
      await page.evaluate(() => {
        window.__reviewCtrl.renderAt(1.0, 1.0, 14.0);
        document.querySelector(".asnm-hero__world").getContext("webgl2")?.finish();
      });
      await page.waitForTimeout(80);
      const dockClip =
        cfg.width <= 640
          ? { x: Math.round(cfg.width * 0.50), y: Math.round(cfg.height * 0.36), width: Math.round(cfg.width * 0.50), height: Math.round(cfg.height * 0.28) }
          : { x: Math.round(cfg.width * 0.72), y: Math.round(cfg.height * 0.44), width: Math.round(cfg.width * 0.28), height: Math.round(cfg.height * 0.28) };
      const dockPath = path.join(reviewDir, `${cfg.label}-dock-zoom.png`);
      await page.screenshot({ path: dockPath, clip: dockClip, ...shotOpts });
      console.log(`Dock zoom shot: ${dockPath}`);

      // Close-up crop of the hero sit-skier + tow boat!
      const skierClip =
        cfg.width <= 640
          ? { x: Math.round(cfg.width * 0.04), y: Math.round(cfg.height * 0.44), width: Math.round(cfg.width * 0.72), height: Math.round(cfg.height * 0.22) }
          : { x: Math.round(cfg.width * 0.48), y: Math.round(cfg.height * 0.48), width: Math.round(cfg.width * 0.36), height: Math.round(cfg.height * 0.24) };
      const skierPath = path.join(reviewDir, `${cfg.label}-skier-zoom.png`);
      await page.screenshot({ path: skierPath, clip: skierClip, ...shotOpts });
      console.log(`Skier zoom shot: ${skierPath}`);

      // Dark-OS verification capture: proves dark-mode iOS/macOS still renders luminous Ardia linen canvas!
      await page.emulateMedia({ colorScheme: "dark" });
      await page.evaluate(() => {
        window.__reviewCtrl.renderAt(1.0, 4.1, 14.0);
        document.querySelector(".asnm-hero__world").getContext("webgl2")?.finish();
      });
      await page.waitForTimeout(100);
      const darkPath = path.join(reviewDir, `${cfg.label}-dark-os.png`);
      await page.screenshot({ path: darkPath, ...shotOpts });
      console.log(`Dark-OS verification shot: ${darkPath}`);
      await page.emulateMedia({ colorScheme: "light" });

      if (consoleErrors.length) {
        console.error(`Console errors (${cfg.label}):`, consoleErrors);
      }
      await page.close();
    }
  }
} finally {
  await browser.close();
  server.close();
}
