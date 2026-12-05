// The menu (phone drawer and desktop rail, drawerList() in public/app/app.js) and the
// footer share one shape (Alec, 2026-10-17: "too messy, and dark mode should be last").
// Five doors first, each with a line saying what is behind it; then Browse, Help build
// this and About this directory; the dark mode switch last. Nothing in it changes from
// page to page, so it reads the same every time (WCAG 3.2.3).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { compactCss } from "./helpers/css.js";

const read = (p) => readFileSync(new URL("../" + p, import.meta.url), "utf8");
const app = read("public/app/app.js");
const css = compactCss(read("public/app/app.css"));
const menu = app.slice(
  app.indexOf("export function drawerList("),
  app.indexOf("function activeItem("),
)
  .replace(/\s+/g, " ")
  .replace(/\(\s+/g, "(");
const footer = app.slice(
  app.indexOf("export function footer()"),
  app.indexOf("export function notFound()"),
);

function inOrder(text, marks, what) {
  let at = -1;
  for (const mark of marks) {
    const i = text.indexOf(mark);
    assert.ok(i >= 0, `${what}: ${mark} is missing`);
    assert.ok(i > at, `${what}: ${mark} comes after the one before it`);
    at = i;
  }
}

test("the menu leads with five doors, then Browse, Help build this, About, and dark mode last", () => {
  inOrder(
    menu,
    [
      '"Programs near you"',
      '"Sports", "Find programs by sport"',
      '"Grants", "Money for gear, travel and fees"',
      '"Events", "Clinics, tryouts, games and meetups"',
      '"Guides", "Getting started, and life beyond sports"',
      'sec("Browse"',
      '"States"',
      '"Organizations"',
      '"Blog"',
      'sec("Help build this"',
      '"Add a program"',
      '"Add an event"',
      '"Claim your organization"',
      'sec("About this directory"',
      '"How we check listings"',
      '"Email updates"',
      "data-theme-toggle",
    ],
    "menu",
  );
  assert.equal(
    menu.lastIndexOf("sec("),
    menu.indexOf('sec("About this directory"'),
    "no group after About this directory",
  );
});

test("the menu reads the same on every page: no recent or popular lists in it", () => {
  assert.doesNotMatch(
    menu,
    /recall\("recent"\)|topGroups|Recently viewed|avatar\(/,
  );
});

test("sports is how people find programs: no separate Programs door in the menu or either footer", () => {
  assert.ok(!menu.includes('"/programs"'), "the menu has no Programs item");
  assert.ok(
    !footer.includes('"/programs"'),
    "the app footer has no Programs link",
  );
  assert.ok(
    !read("src/site-chrome.js").includes('href="/programs"'),
    "the blog footer has no Programs link",
  );
});

test("the footer has the same four groups in the same order", () => {
  inOrder(
    footer,
    [
      '"ft-h">Find<',
      '"Programs near you"',
      '"Sports"',
      '"Grants"',
      '"Events"',
      '"Guides"',
      '"ft-h">Browse<',
      '"States"',
      '"Organizations"',
      '"Blog"',
      '"ft-h">Help build this<',
      '"ft-h">About this directory<',
      '"How we check listings"',
      '"Email updates"',
      '"Accessibility"',
    ],
    "footer",
  );
});

test("Guides is what /resources is called wherever a person reads it", () => {
  const help = read("public/app/views/help.js");
  assert.match(help, /<h1 tabindex="-1">Guides<\/h1>/);
  assert.match(read("public/app/page-meta.js"), /guides:\s*\{\s*title: "Guides"/);
  assert.match(
    read("src/pages.js"),
    /\/\^\\\/resources\\\/\?\$\/, \(\) => \(\{ \.\.\.PAGES\.guides \}\)/,
  );
  assert.match(read("src/site-chrome.js"), /<a href="\/resources">Guides<\/a>/);
  for (const [file, text] of [
    ["app.js", app],
    ["views/help.js", help],
    ["site-chrome.js", read("src/site-chrome.js")],
  ]) {
    assert.doesNotMatch(
      text,
      />Resources<|"Resources"|Resources ·/,
      `${file} still shows the word Resources`,
    );
  }
});

test("the open menu covers the header and the UserWay button", () => {
  const z = (sel) =>
    Number(
      (css.match(
        new RegExp(sel.replace(/[.#]/g, "\\$&") + "\\{[^}]*z-index:(\\d+)"),
      ) || [])[1],
    );
  assert.ok(
    z(".dr-scrim") > z("#top"),
    "the scrim sits above the sticky header",
  );
  assert.ok(z(".dr-scrim") < z(".drawer"), "the drawer sits above its scrim");
  assert.ok(
    css.includes("body.dr-open .uwy{display:none !important;}"),
    "UserWay steps aside while the menu is open",
  );
  assert.match(app, /document\.body\.classList\.add\("ov-open", "dr-open"\)/);
  assert.match(app, /document\.body\.classList\.remove\("dr-open"\)/);
});

test("dark mode is a switch with its state in aria-pressed, not words", () => {
  assert.match(
    menu,
    /<button type="button" class="dl-theme" data-theme-toggle aria-pressed="\$\{dark\}"><span>Dark mode<\/span><span class="dl-switch" aria-hidden="true"><\/span><\/button>/,
  );
  assert.doesNotMatch(app, /dl-theme-state/);
  assert.ok(
    css.includes(
      ".dl-theme[aria-pressed='true'] .dl-switch::after{translate:18px 0;",
    ),
    "the knob moves when on",
  );
});

// Footer copy (Alec, 2026-10-18): a product line that says how to use the site and
// what to expect, and one credit line. "Less is more"; "Made with ❤️ by Adapt To Life."
test("both footers say what the site does and credit Adapt To Life the same way", () => {
  const blog = read("src/site-chrome.js");
  for (const [name, src] of [
    ["app", footer],
    ["blog", blog],
  ]) {
    assert.ok(
      /PRODUCT_LINE/.test(src),
      `the ${name} footer says the product line from page-meta.js`,
    );
    assert.match(
      src,
      /Made with <span role="img" aria-label="love">❤️<\/span> by <a href="https:\/\/adapttolife\.org"[^>]*>Adapt To Life<\/a>\./,
      `the ${name} footer credits Adapt To Life`,
    );
    assert.ok(
      !/we don't run them|a project of|open directory/i.test(src),
      `the ${name} footer drops the old lines`,
    );
  }
});

// Instagram (2026-12-04): all three footers (the app, the blog and the beta front door)
// invite people to follow Adapt To Life on Instagram, in one line, with no money ask.
test("all three footers link Adapt To Life's Instagram and ask for no money", () => {
  const link =
    'Follow along on <a href="https://www.instagram.com/adapt_to_life_org/" target="_blank" rel="noopener">Instagram</a>.';
  const betaLanding = read("src/beta-landing.js");
  const betaFooter = betaLanding.slice(
    betaLanding.indexOf('<footer class="beta-foot">'),
    betaLanding.indexOf("</footer>", betaLanding.indexOf('<footer class="beta-foot">')),
  );
  const blog = read("src/site-chrome.js");
  const blogFooter = blog.slice(blog.indexOf("export function footerHtml()"));
  for (const [name, src] of [
    ["app", footer],
    ["blog", blogFooter],
    ["beta front door", betaFooter],
  ]) {
    assert.ok(src.length > 0, `the ${name} footer is found`);
    assert.equal(src.split(link).length - 1, 1, `the ${name} footer links Instagram once`);
    assert.doesNotMatch(
      src,
      /donat|give now|\bgive\b|support us|fundrais|\$\d|chip in/i,
      `the ${name} footer asks for no money`,
    );
  }
  // The app footer keeps its fine print alongside the new line.
  for (const part of ["© 2026", '<a href="/privacy">Privacy</a>', '<a href="/terms">Terms</a>', "v0.9.0-beta", '"Community feedback", "/feedback"'])
    assert.ok(footer.includes(part), `the app footer keeps ${part}`);
});
