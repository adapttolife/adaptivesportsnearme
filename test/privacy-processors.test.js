// The privacy page names the services that hold people's information, and says
// truthfully what cookies are for. Beehiiv is gone: email updates and messages go
// through Resend, signups land in our contact records, and the blog is the site's own.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const HELP = read("public/app/views/help.js");
// The page's text as written in public/app/views/help.js, tags stripped.
const section = (start, end) => HELP.slice(HELP.indexOf(start), HELP.indexOf(end, HELP.indexOf(start)));
const text = (source) => source.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
const PAGES = {
  privacy: section("function privacyPage()", "\nfunction termsPage()"),
  terms: section("function termsPage()", "\nexport async function render("),
};
const page = (name) => text(PAGES[name]);

test("privacy names Resend and our contact records, and no longer names beehiiv", () => {
  const text = page("privacy");
  assert.match(text, /Resend \(our email updates and messages\)/);
  assert.match(text, /Google \(email, fonts and our contact records\)/);
  assert.doesNotMatch(text, /beehiiv/i);
  assert.doesNotMatch(HELP, /beehiiv/i);
});

test("privacy says what the cookies are for: staying signed in, feedback votes and host security", () => {
  const text = page("privacy");
  assert.match(
    text,
    /We use cookies to keep you signed in: beta testers, people who save programs, organization managers and site admins\./,
  );
  assert.match(text, /vote on community feedback counts once/);
  assert.match(text, /Our host may set one for its security checks\./);
  assert.doesNotMatch(text, /We use a cookie only/);
});

test("privacy mentions feedback screenshots and our own visit counter", () => {
  const text = page("privacy");
  assert.match(text, /If you send us feedback, what you write and any screenshots you add\./);
  assert.match(text, /We count visits with our own counter, on our own site\. It doesn't set cookies/);
});

test("the cookies privacy names are the ones the Worker sets", () => {
  const src = ["src/beta-access.js", "src/profile.js", "src/organization-access.js", "src/admin-access.js", "src/feedback-community.js"]
    .map(read)
    .join("\n");
  for (const name of ["asnm_beta", "asnm_p", "asnm_org", "asnm_admin", "asnm_fbvoter"])
    assert.match(src, new RegExp(`"${name}"`), `${name} cookie`);
  // The visit counter proxy sets no cookie.
  assert.doesNotMatch(read("src/analytics-proxy.js"), /set-cookie/i);
});

test("each legal page carries its own date", () => {
  assert.match(HELP, /export const PRIVACY_UPDATED = "December 4, 2026";/);
  assert.match(HELP, /export const TERMS_UPDATED = "October 20, 2026";/);
  assert.match(HELP, /<p class="lg-date">Last updated \$\{updated\}<\/p>/);
  assert.match(PAGES.privacy, /updated: PRIVACY_UPDATED,/);
  assert.match(PAGES.terms, /updated: TERMS_UPDATED,/);
});

test("the privacy page keeps the plain-words voice: no em dashes", () => {
  assert.doesNotMatch(page("privacy"), /—/);
});

test("nothing the site ships still names beehiiv in visible copy", () => {
  for (const file of ["public/app/app.js", "public/app/views/letter-confirmed.js", "public/index.html"]) {
    const visible = read(file)
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "")
      .replace(/<!--[\s\S]*?-->/g, "");
    assert.doesNotMatch(visible, /beehiiv/i, file);
  }
});
