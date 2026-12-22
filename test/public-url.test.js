import assert from "node:assert/strict";
import test from "node:test";

import {
  fetchableUrl,
  normalizePublicUrl,
  registrableDomain,
  sameSite,
} from "../src/public-url.js";

test("public URL writes normalize permitted HTTP URLs", () => {
  assert.equal(
    normalizePublicUrl("example.org/programs"),
    "https://example.org/programs",
  );
  assert.equal(
    normalizePublicUrl("HTTP://Example.ORG:80/path"),
    "http://example.org/path",
  );
});

test("public URL writes reject unsafe or non-public URLs", () => {
  for (const value of [
    "javascript:alert(1)",
    "data:text/html,hello",
    "//evil.example",
    "http://127.0.0.1/",
    "https://8.8.8.8/",
    "http://localhost/",
    "https://user:pass@example.org/",
    "file:///etc/passwd",
    "ftp://example.org/",
    "http://LOCALHOST./",
    "http://app.localhost/",
    "http://printer.local/",
    "http://metadata.google.internal/",
    "http://router.home.arpa/",
    "http://intranet/",
    "http://[::1]/",
    "http://[::ffff:169.254.169.254]/",
    "http://169.254.169.254/latest/meta-data/",
    "http://2130706433/",
    "http://0x7f.1/",
    "http://127.0.0.1./",
    "http://127.0.0.1../",
    "http://169.254.169.254../",
    "http://localhost../",
    "http://metadata.google.internal../",
    "http://../",
    "http://.a/",
    "http://a..b/",
    "/contact.html",
    "\\about.html",
    `https://example.org/${"a".repeat(500)}`,
  ]) assert.throws(() => normalizePublicUrl(value), /url-invalid/);
});

test("the fetch-time check also refuses other ports, and never throws", () => {
  assert.equal(fetchableUrl("example.org"), "https://example.org/");
  assert.equal(fetchableUrl("https://example.org:443/a"), "https://example.org/a");
  for (const value of [
    "https://example.org:8443/",
    "http://10.0.0.1/",
    "javascript:alert(1)",
    "",
    null,
  ])
    assert.equal(fetchableUrl(value), null);
});

test("registrable domains group an organization's own names and split shared hosts", () => {
  for (const [host, expected] of [
    ["example.org", "example.org"],
    ["www.Example.org.", "example.org"],
    ["a.b.example.org", "example.org"],
    ["www.example.org.uk", "example.org.uk"],
    ["www.example.co", "example.co"],
    ["parks.springfield.k12.il.us", "springfield.k12.il.us"],
    ["www.boulder.co.us", "boulder.co.us"],
    ["club.wixsite.com", "club.wixsite.com"],
    ["www.club.wixsite.com", "club.wixsite.com"],
    ["club.github.io", "club.github.io"],
    ["club.s3.amazonaws.com", "club.s3.amazonaws.com"],
    ["www.school.co", "school.co"],
    ["www.go.us", "go.us"],
  ])
    assert.equal(registrableDomain(host), expected, host);
  assert.ok(sameSite("http://example.org/", "https://www.example.org/x"));
  assert.ok(!sameSite("https://example.org/", "https://example.org.evil.test/"));
  assert.ok(!sameSite("https://example.org/", "https://notexample.org/"));
  assert.ok(!sameSite("https://a.wixsite.com/", "https://b.wixsite.com/"));
  assert.ok(!sameSite("https://a.co.uk/", "https://b.co.uk/"));
  assert.ok(
    !sameSite("https://a.uc.r.appspot.com/", "https://b.uc.r.appspot.com/"),
  );
  assert.ok(!sameSite("https://evil.org../", "https://victim.org../"));
  assert.ok(!sameSite("file:///etc/passwd", "file:///etc/hosts"));
});
