import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, statSync } from "node:fs";
import { sim } from "../public/beta/hero-world.js";

const readText = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const readBytes = (p) => readFileSync(new URL(`../${p}`, import.meta.url));

function readWebpSize(buf) {
  assert.equal(buf.subarray(0, 4).toString("ascii"), "RIFF");
  assert.equal(buf.subarray(8, 12).toString("ascii"), "WEBP");
  const chunk = buf.subarray(12, 16).toString("ascii");
  if (chunk === "VP8X") {
    const w = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16));
    const h = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
    return { w, h };
  }
  if (chunk === "VP8 ") {
    const w = buf.readUInt16LE(26) & 0x3fff;
    const h = buf.readUInt16LE(28) & 0x3fff;
    return { w, h };
  }
  if (chunk === "VP8L") {
    const bits = buf.readUInt32LE(21);
    const w = (bits & 0x3fff) + 1;
    const h = ((bits >> 14) & 0x3fff) + 1;
    return { w, h };
  }
  throw new Error(`Unsupported WebP chunk: ${chunk}`);
}

function assertNoScaleKey(obj, trail = "") {
  if (!obj || typeof obj !== "object") return;
  for (const [k, v] of Object.entries(obj)) {
    assert.notEqual(k, "scale", `Manifest must never contain a scale multiplier (found at ${trail}.${k})`);
    if (v && typeof v === "object") assertNoScaleKey(v, `${trail}.${k}`);
  }
}

test("Gouache cast sprite atlas (hero-cast-v1) obeys strict 1:1 real-world metric proportions and size budget", () => {
  const webp = readBytes("public/beta/art/hero-cast-v1.webp");
  assert.ok(webp.byteLength <= 122880, `hero-cast-v1.webp should be <= 120 KB, got ${webp.byteLength}`);
  assert.deepEqual(readWebpSize(webp), { w: 1024, h: 1024 }, "hero-cast-v1.webp dimensions");

  const manifest = JSON.parse(readText("public/beta/art/hero-cast-v1.json"));
  assert.equal(manifest.version, 1);
  assert.equal(manifest.pxPerMeter, 128);
  assertNoScaleKey(manifest);

  assert.ok(
    typeof manifest.dockPlankTopY === "number" &&
      manifest.dockPlankTopY >= 0.48 &&
      manifest.dockPlankTopY <= 0.64,
    `dockPlankTopY out of range: ${manifest.dockPlankTopY}`,
  );

  const requiredSprites = [
    "boat", "skier", "dock",
    "p0_body", "p0_armL", "p0_armR",
    "p1_body", "p1_armL", "p1_armR",
    "p2_body", "p2_armL", "p2_armR",
    "p3_body", "p3_armR",
  ];
  for (const name of requiredSprites) {
    assert.ok(manifest.sprites[name], `Missing required gouache sprite: ${name}`);
  }

  // Strict 1:1 water sit-ski & tournament ski-boat metric checks
  const m = manifest.metric;
  const boatToSki = m.boatOverallM / m.skierLengthM;
  assert.ok(m.skierLengthM >= 1.65 && m.skierLengthM <= 1.98, `Water sit-ski length must be 1.65..1.98m, got ${m.skierLengthM.toFixed(2)}m`);
  assert.ok(m.skierHeightAboveWaterM >= 0.90 && m.skierHeightAboveWaterM <= 1.15, `Sit-skier height must be 0.90..1.15m, got ${m.skierHeightAboveWaterM.toFixed(2)}m`);
  assert.ok(m.boatOverallM >= 4.95 && m.boatOverallM <= 5.55, `Classic ski runabout length must be 4.95..5.55m, got ${m.boatOverallM.toFixed(2)}m`);
  assert.ok(boatToSki >= 2.65 && boatToSki <= 3.30, `Boat-to-ski ratio must be 2.65..3.30, got ${boatToSki.toFixed(2)}`);
  assert.ok(m.pylonHeightM <= 1.48, `Tournament ski pylon must clear card (<= 1.48m), got ${m.pylonHeightM}`);

  // Every adult head across dock must match p0 within ±12%
  const refHeadW = m.adultHeadWidthPx.p0;
  assert.ok(refHeadW >= 24 && refHeadW <= 42, `Unexpected p0 head width px: ${refHeadW}`);
  for (const key of ["p2", "p3"]) {
    const ratio = m.adultHeadWidthPx[key] / refHeadW;
    assert.ok(ratio >= 0.88 && ratio <= 1.12, `${key} head width ratio vs p0 out of ±12%: ${ratio.toFixed(3)}`);
  }

  // Boat pylon & skier handle world anchors must be present for exact tow-rope endpoints
  assert.ok(Array.isArray(manifest.sprites.boat.anchorsWorld?.pylon), "Missing boat pylon anchor");
  assert.ok(Array.isArray(manifest.sprites.skier.anchorsWorld?.handle), "Missing skier handle anchor");
  assert.ok(Array.isArray(manifest.sprites.skier.anchorsWorld?.tail), "Missing skier tail anchor");
});

test("zero wildflowers in grass and banned legacy tokens cannot regress", () => {
  const landing = readText("public/beta/beta-landing.js");
  const world = readText("public/beta/hero-world.js");

  // Hard regression guard: pure lush Ardia grass only, zero wildflowers, and zero dark-mode hue wash
  assert.doesNotMatch(world, /flower|bloom|petal|wildflower/i, "hero-world.js must contain zero flower code or comments");
  const css = readText("public/beta/beta-landing.css");
  const html = readText("src/beta-landing.js");
  assert.doesNotMatch(css, /prefers-color-scheme:\s*dark/i, "beta-landing.css must not trap dark-mode devices in a twilight hue overlay");
  assert.doesNotMatch(world, /prefers-color-scheme:\s*dark/i, "hero-world.js must not override sunrise for dark-mode devices");
  assert.match(html, /<meta name="color-scheme" content="light">/, "beta landing sets light color-scheme like Ardia");
  assert.match(html, /<meta name="theme-color" content="#f1ece2">/, "beta landing sets warm linen theme-color like Ardia");

  for (const banned of [/splitSrcY/, /asnm-sprite-/, /\brigScale\b/, /\bskierScale\b/, /\bdockScale\b/]) {
    assert.doesNotMatch(landing, banned, `beta-landing.js must not contain ${banned}`);
    assert.doesNotMatch(world, banned, `hero-world.js must not contain ${banned}`);
  }
});

test("Ardia dark-to-light sunrise script, analytic headline tone flip, crowd bounce, and 1:1 pocket solver behave cleanly", () => {
  const sky = sim.createSkyBuffer();

  // Verify Ardia exact opening (p=0.0 dark indigo night), morning rest (p=0.58 bright celadon-cream), and dark-mode rest (p=0.935 twilight)
  sim.evalSkyInto(0.0, sky);
  const nightLum = sim.evalSkyLuminanceAtH(sky, 0.72);
  assert.ok(nightLum < 0.05, `p=0.0 pre-dawn indigo must be dark for cream headline (got lum=${nightLum.toFixed(4)})`);
  assert.ok(sky.night >= 0.9, `p=0.0 pre-dawn must be full night with stars (got night=${sky.night})`);

  sim.evalSkyInto(0.58, sky);
  const dayLum = sim.evalSkyLuminanceAtH(sky, 0.72);
  assert.ok(dayLum > 0.60, `p=0.58 Ardia morning must be bright for deep-ink headline (got lum=${dayLum.toFixed(4)})`);
  assert.equal(sky.night, 0, `p=0.58 morning must have zero night/stars (got ${sky.night})`);

  // Simulate full 12s unified dark-to-light sunrise: must rise monotonically and flip headline tone exactly once (dark -> light)
  let prevP = -1;
  let tone = "dark";
  let flips = 0;
  for (let t = 0; t <= 12.0; t += 0.1) {
    const tl = sim.evalDayTimeline(t, { seenBefore: false });
    assert.ok(tl.p >= prevP - 1e-6, `sunrise p must be monotonic (${tl.p} < ${prevP})`);
    prevP = tl.p;
    sim.evalSkyInto(tl.p, sky);
    const lMin = Math.min(sim.evalSkyLuminanceAtH(sky, 0.58), sim.evalSkyLuminanceAtH(sky, 0.85));
    const lMax = Math.max(sim.evalSkyLuminanceAtH(sky, 0.58), sim.evalSkyLuminanceAtH(sky, 0.85));
    const nextTone = sim.pickTone(tone, lMin, lMax);
    if (nextTone !== tone) {
      flips++;
      tone = nextTone;
    }
  }
  assert.equal(flips, 1, `sunrise must flip headline dark -> light exactly once, got ${flips}`);
  assert.equal(tone, "light", "sunrise must end with light sky (dark ink headline)");

  // Crowd bounce invariants
  for (let t = 0; t < 2.2; t += 0.05) {
    for (const [idx, kind] of ["adult", "kid", "wheelchair", "crutch"].entries()) {
      const pose = sim.evalCrowdPose(t, 10 + t, 10.0, idx, kind, 1.0);
      assert.ok(pose.hop >= 0, `${kind} hop went negative: ${pose.hop}`);
      if (kind === "wheelchair") assert.equal(pose.hop, 0);
    }
  }

  // Strict 1:1 3D diagonal pocket solver + right-edge uncropped dock check across 5 viewports
  for (const [w, h, mobile] of [[360, 760, true], [390, 760, true], [768, 860, false], [1440, 836, false], [1920, 900, false]]) {
    const sol = sim.solveRigPlacement(w, h, { measured: false }, mobile);
    assert.ok(sol.rigZ >= 15 && sol.rigZ <= 52, `rigZ reasonable at ${w}px: ${sol.rigZ}`);
    assert.ok(sol.boatZ > sol.rigZ + 2.5, `boat sits deeper in lake than foreground skier at ${w}px`);
    assert.ok(sol.dockZ > sol.boatZ + 4.0, `dock sits behind mid-lake boat at ${w}px`);
    assert.ok(sol.ropeLen >= 8.5 && sol.ropeLen <= 10.5, `true 3D tournament ropeLen reasonable at ${w}px: ${sol.ropeLen}`);
    const wlSkier = sim.projectPoint(sol.cam.viewProj, sol.rigX, 0, sol.rigZ, w, h);
    assert.ok(wlSkier.y >= sol.pocket.top && wlSkier.y <= sol.pocket.bottom, `skier waterline inside pocket at ${w}px (${wlSkier.y.toFixed(1)} not in [${sol.pocket.top.toFixed(1)}, ${sol.pocket.bottom.toFixed(1)}])`);

    // Dock right edge (+3.05m from dockX) must stay safely inside the viewport (never cropped!)
    const dockRight = sim.projectPoint(sol.cam.viewProj, sol.dockX + 3.05, 0.56, sol.dockZ, w, h);
    assert.ok(dockRight.x <= w - 12, `dock right edge must stay inset >= 12px at ${w}px (got x=${dockRight.x.toFixed(1)}px)`);

    // Boat bow must stay cleanly left of dock across mobile, tablet & desktop!
    const bowProj = sim.projectPoint(sol.cam.viewProj, sol.boatX + 2.58, 0.4, sol.boatZ, w, h);
    const dockLeft = sim.projectPoint(sol.cam.viewProj, sol.dockX - 3.12, 0.5, sol.dockZ, w, h);
    assert.ok(bowProj.x <= dockLeft.x - 20, `boat bow must clear dock by >= 20px at ${w}px (bow=${bowProj.x.toFixed(1)}, dockL=${dockLeft.x.toFixed(1)})`);
  }

  // Desktop beta-card clearance check for tournament ski pylon
  const desk = sim.solveRigPlacement(1440, 836, { measured: true, leftColRight: 600, headlineRight: 580, cardLeft: 833, cardBottom: 422, actionsTop: 520 }, false);
  const pylonProj = sim.projectPoint(desk.cam.viewProj, desk.boatX - 0.05, 1.24, desk.boatZ, 1440, 836);
  assert.ok(pylonProj.y > 428, `tournament ski pylon must clear desktop beta card bottom (422px), got y=${pylonProj.y.toFixed(1)}`);
});

test("versioned hero posters match HTML <source> dimensions and _headers caches hero-world.js", () => {
  const html = readText("src/beta-landing.js");
  const expected = [
    ["public/beta/art/hero-day-v1-1920.webp", 1920, 1072],
    ["public/beta/art/hero-day-v1-1280.webp", 1280, 714],
    ["public/beta/art/hero-day-v1-tall-660.webp", 660, 1183],
    ["public/beta/art/hero-dawn-v1-1920.webp", 1920, 1072],
    ["public/beta/art/hero-dawn-v1-1280.webp", 1280, 714],
    ["public/beta/art/hero-dawn-v1-tall-660.webp", 660, 1183],
  ];
  for (const [file, w, h] of expected) {
    const buf = readBytes(file);
    assert.ok(statSync(new URL(`../${file}`, import.meta.url)).size > 2000);
    const dims = readWebpSize(buf);
    assert.deepEqual(dims, { w, h }, `${file} dimensions`);
    const urlPath = file.replace(/^public/, "");
    assert.ok(html.includes(urlPath), `src/beta-landing.js references ${urlPath}`);
  }

  const headers = readText("public/_headers");
  assert.match(headers, /\/beta\/hero-world\.js\r?\n\s+Cache-Control:/);
});

test("prelaunchGate allows /beta/art/ manifest JSON for unauthenticated visitors", () => {
  const worker = readText("src/index.js");
  assert.match(worker, /path\.startsWith\("\/beta\/art\/"\)/);
});
