// Keeps the Playwright regression bot suite (e2e/) cleanly isolated from the
// root package and Node's built-in `node --test` runner, and enforces key
// security guardrails (origin-scoped Access headers, all expected persona specs).

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

function walk(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules" || entry === "playwright-report" || entry === "test-results" || entry === ".auth") {
      continue;
    }
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      walk(full, out);
    } else {
      out.push(full);
    }
  }
  return out;
}

test("root package.json keeps Playwright and axe out of root dependencies", () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  const deps = { ...pkg.dependencies, ...pkg.devDependencies };
  for (const name of Object.keys(deps)) {
    assert.doesNotMatch(name, /playwright|axe-core/i, `unexpected root dep: ${name}`);
  }
  assert.equal(pkg.workspaces, undefined, "do not add npm workspaces that pull Playwright into root npm ci");
});

test("no file under e2e/ matches node --test default discovery patterns", () => {
  const files = walk(join(ROOT, "e2e"));
  const nodeTestPattern = /(?:^|\/)(?:test|test-[^/]+|[^/]+[-_.]test)\.[cm]?js$/i;
  for (const file of files) {
    const rel = file.slice(ROOT.length);
    assert.doesNotMatch(
      rel,
      nodeTestPattern,
      `${rel} would be picked up by root \`npm test\` (node --test)`,
    );
  }
});

test("e2e/ never uses context-wide extraHTTPHeaders (prevents Access token leakage)", () => {
  const files = walk(join(ROOT, "e2e")).filter((f) => /\.[cm]?js$/.test(f));
  for (const file of files) {
    const content = readFileSync(file, "utf8");
    const rel = file.slice(ROOT.length);
    assert.doesNotMatch(
      content,
      /\bextraHTTPHeaders\b/,
      `${rel} must use origin-scoped route headers, never extraHTTPHeaders`,
    );
  }
});

test("all expected persona and feature bot specs exist under e2e/specs/", () => {
  const expected = [
    "00-gate.spec.js",
    "01-marcus-athlete.spec.js",
    "02-elena-parent.spec.js",
    "03-derek-veteran.spec.js",
    "04-priya-a11y.spec.js",
    "05-jordan-clinician.spec.js",
    "06-sam-director.spec.js",
    "07-feedback-and-robots.spec.js",
  ];
  const actual = readdirSync(join(ROOT, "e2e/specs")).sort();
  for (const name of expected) {
    assert.ok(actual.includes(name), `missing e2e/specs/${name}`);
  }
});
