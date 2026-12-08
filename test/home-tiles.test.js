// Home page sport tiles (public/app/views/home.js): a sport with exactly one
// listing says "1 program"; any other count says "N programs". That is the
// wording the sport page already uses (public/app/views/sport.js). The view
// itself needs a browser, so the wording is checked at the seam, in the
// source of sports().
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

const home = read("public/app/views/home.js");
const start = home.indexOf("function sports(");
const sportsFn = home.slice(start, home.indexOf("\nfunction ", start + 1));

test("home page sport tiles use the singular for exactly one program", () => {
  assert.match(sportsFn, /count === 1 \? "1 program" : count \+ " programs"/);
  assert.doesNotMatch(sportsFn, /\$\{count\} programs/);
});

test("the home tile wording matches the sport page wording", () => {
  const sport = read("public/app/views/sport.js");
  assert.match(sport, /=== 1 \? "1 program" : [\w.]+ \+ " programs"/);
  for (const literal of ['"1 program"', '" programs"']) {
    assert.ok(sportsFn.includes(literal), `home.js uses ${literal}`);
    assert.ok(sport.includes(literal), `sport.js uses ${literal}`);
  }
});

test("beta landing sport tiles stay uniform square boxes without clipping selection rings", () => {
  const betaCss = read("public/beta/beta-landing.css");
  const railBlock = betaCss.slice(
    betaCss.indexOf(".asnm-st-rail {"),
    betaCss.indexOf("/* Sport emblem micro-animations */"),
  );
  assert.match(railBlock, /\.asnm-st-rail\s*\{[^}]*padding:\s*6px\s+6px\s+4px;/);
  assert.match(railBlock, /\.asnm-st\s*\{[^}]*flex:\s*0 0 88px;[^}]*width:\s*88px;[^}]*min-width:\s*0;/s);
  assert.match(railBlock, /\.asnm-st__plate\s*\{[^}]*width:\s*88px;[^}]*height:\s*88px;[^}]*aspect-ratio:\s*1;[^}]*overflow:\s*hidden;/s);
  assert.match(railBlock, /\.asnm-st__name\s*\{[^}]*overflow-wrap:\s*break-word;/s);
  assert.match(railBlock, /@container\s+asnmwin\s+\(min-width:\s*840px\)\s*\{[\s\S]*grid-template-columns:\s*repeat\(9,\s*minmax\(0,\s*1fr\)\);/);
  assert.match(railBlock, /@container\s+asnmwin\s+\(min-width:\s*840px\)\s*\{[\s\S]*\.asnm-st__plate\s*\{[^}]*width:\s*100%;[^}]*height:\s*auto;[^}]*container-type:\s*size;/s);

  const betaHtml = read("src/beta-landing.js");
  assert.match(betaHtml, /\/beta\/beta-landing\.css\?v=16/);
  assert.match(betaHtml, /\/beta\/beta-landing\.js\?v=21/);

  assert.match(betaCss, /\.asnm-hero__emblems\s*\{[^}]*grid-template-columns:\s*repeat\(8,\s*34px\);/s);
  assert.match(betaCss, /\.asnm-fig\s*\{[^}]*scale:\s*calc\(var\(--fig-s,\s*1\)\s*\*\s*var\(--fig-hover,\s*1\)\);/s);
  assert.match(betaCss, /\.asnm-fig\[data-fig="swimming"\]\s*\{[^}]*--fig-s:\s*1\.09;/);
  assert.match(betaCss, /\.asnm-fig\[data-fig="basketball"\]\s*\{[^}]*--fig-s:\s*0\.84;/);
});

test("home page All sports tile and mobile card rails enforce uniform box sizing", () => {
  const homeCss = read("public/app/views/home.css");
  assert.match(homeCss, /\.v-home\s+\.st-grid\s*>\s*li\s*\{[^}]*min-width:\s*0;/s);
  assert.match(homeCss, /\.v-home\s+\.st-name\s*\{[^}]*overflow-wrap:\s*break-word;/s);
  assert.match(
    homeCss,
    /\.v-home\s+\.st-allbox\s*\{[^}]*width:\s*100%;[^}]*aspect-ratio:\s*1;[^}]*container-type:\s*size;[^}]*overflow:\s*hidden;/s,
  );

  const appCss = read("public/app/app.css");
  assert.match(
    appCss,
    /\.cards\.is-rail\s*>\s*\*\s*\{[^}]*flex:\s*0 0 264px;[^}]*width:\s*264px;[^}]*min-width:\s*0;/s,
  );
});

test("beta landing nav bar stays single-line and hero kicker says Always free", () => {
  const betaHtml = read("src/beta-landing.js");
  const betaCss = read("public/beta/beta-landing.css");
  const navBlock = betaCss.slice(
    betaCss.indexOf("/* ---- Top Bar"),
    betaCss.indexOf("/* ---- Painted Bands"),
  );

  assert.match(betaHtml, /class="beta-nav__hide-sm"\s+href="#preview"/);
  assert.match(betaHtml, /class="beta-nav__hide-md"\s+href="#inside"/);
  assert.match(betaHtml, /Early access &middot; Always free/);
  assert.doesNotMatch(betaHtml, /Free in beta/i);
  assert.match(navBlock, /\.beta-nav__brand\s*\{[^}]*white-space:\s*nowrap;/s);
  assert.match(navBlock, /\.beta-nav__links a\s*\{[^}]*white-space:\s*nowrap;/s);
  assert.match(
    navBlock,
    /@media\s*\(max-width:\s*760px\)\s*\{[\s\S]*\.beta-nav__links\s+\.beta-nav__hide-md\s*\{\s*display:\s*none;\s*\}/,
  );
  assert.match(
    navBlock,
    /@media\s*\(max-width:\s*640px\)\s*\{[\s\S]*\.beta-nav__links\s+\.beta-nav__hide-sm\s*\{\s*display:\s*none;\s*\}/,
  );
});
