// PR B: the feedback pop-up, its doors, in-memory context, and first-party Umami page counts.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import worker from "../src/index.js";
import {
  handleUmamiSend,
  handleUmamiScript,
  scrubUmamiPayload,
  umamiWebsiteId,
  UMAMI_BODY_MAX,
} from "../src/analytics-proxy.js";
import { validateContext } from "../src/feedback.js";

const read = (p) =>
  readFileSync(new URL(`../${p}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");
const APP = read("public/app/app.js");
const CSS = read("public/app/app.css");
const SHEET = read("public/app/views/feedback-sheet.js");
const SHEET_CSS = read("public/app/views/feedback-sheet.css");
const TEL = read("public/app/telemetry.js");
const between = (s, a, b) => {
  const i = s.indexOf(a);
  assert.ok(i >= 0, `missing: ${a}`);
  const j = s.indexOf(b, i + a.length);
  return s.slice(i, j < 0 ? undefined : j);
};

const WEBSITE = "f8135ae5-03e3-439a-82d7-17799fb09dab";
const PROD = {
  ENV_NAME: "production",
  PRELAUNCH: "false",
  UMAMI_HOST: "https://analytics.adaptivesportsnearme.com",
  UMAMI_WEBSITE_ID: WEBSITE,
  UMAMI_ACCESS_CLIENT_ID: "id.access",
  UMAMI_ACCESS_CLIENT_SECRET: "shh",
  ASSETS: { async fetch() { return new Response("asset"); } },
};
const ORIGIN = "https://adaptivesportsnearme.com";
const ctx = { waitUntil() {} };
const event = (extra = {}) =>
  JSON.stringify({
    type: "event",
    payload: {
      website: WEBSITE,
      hostname: "adaptivesportsnearme.com",
      url: "/near/Chicago%2C%20IL?w=blind&s=tennis",
      referrer: "https://www.google.com/search?q=wheelchair+tennis+me%40example.com",
      title: "Programs near Chicago",
      ...extra,
    },
  });
const sendReq = (body, headers = {}) =>
  new Request(`${ORIGIN}/a/api/send`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "Sec-Fetch-Site": "same-origin",
      "User-Agent": "Mozilla/5.0 Test",
      "CF-Connecting-IP": "203.0.113.9",
      ...headers,
    },
    body,
  });

/* ---------------- Umami proxy ---------------- */

test("Umami send: same-origin only, 8 KB cap, forwards Access headers and x-asnm-client-ip, scrubs addresses", async () => {
  const url = new URL(`${ORIGIN}/a/api/send`);
  const calls = [];
  const ok = async (u, init) => {
    calls.push({ u, init });
    return new Response('{"cache":"abc"}', { status: 200, headers: { "content-type": "application/json" } });
  };
  // Cross-site and header-less posts are refused before anything is read or sent.
  for (const headers of [{ "Sec-Fetch-Site": "cross-site" }, { "Sec-Fetch-Site": "same-site" }]) {
    const r = await handleUmamiSend(sendReq(event(), headers), PROD, url, ok);
    assert.equal(r.status, 403);
  }
  const noMeta = new Request(url, { method: "POST", body: event(), headers: { "content-type": "application/json" } });
  assert.equal((await handleUmamiSend(noMeta, PROD, url, ok)).status, 403);
  const wrongOrigin = new Request(url, { method: "POST", body: event(), headers: { Origin: "https://evil.example" } });
  assert.equal((await handleUmamiSend(wrongOrigin, PROD, url, ok)).status, 403);
  // An older browser with a matching Origin is fine.
  const oldBrowser = new Request(url, { method: "POST", body: event(), headers: { Origin: ORIGIN } });
  assert.equal((await handleUmamiSend(oldBrowser, PROD, url, ok)).status, 200);
  calls.length = 0;
  // Over 8 KB: refused, nothing forwarded (declared, and actual without a declared length).
  const big = "x".repeat(UMAMI_BODY_MAX + 1);
  assert.equal(UMAMI_BODY_MAX, 8192);
  assert.equal((await handleUmamiSend(sendReq(big, { "content-length": String(big.length) }), PROD, url, ok)).status, 413);
  assert.equal((await handleUmamiSend(sendReq(big), PROD, url, ok)).status, 413);
  assert.equal(calls.length, 0);

  const r = await handleUmamiSend(sendReq(event(), { "x-umami-cache": "tok" }), PROD, url, ok);
  assert.equal(r.status, 200);
  assert.equal(await r.text(), '{"cache":"abc"}');
  assert.equal(calls.length, 1);
  const { u, init } = calls[0];
  assert.equal(u, "https://analytics.adaptivesportsnearme.com/api/send");
  assert.equal(init.method, "POST");
  assert.equal(init.redirect, "manual");
  assert.ok(init.signal, "3 s timeout signal");
  assert.equal(init.headers["CF-Access-Client-Id"], "id.access");
  assert.equal(init.headers["CF-Access-Client-Secret"], "shh");
  assert.equal(init.headers["x-asnm-client-ip"], "203.0.113.9");
  assert.equal(init.headers["User-Agent"], "Mozilla/5.0 Test");
  assert.equal(init.headers["Content-Type"], "application/json");
  assert.equal(init.headers["x-umami-cache"], "tok");
  const sent = JSON.parse(init.body);
  assert.equal(sent.payload.url, "/near/Chicago%2C%20IL", "no query: ?w= never leaves");
  assert.equal(sent.payload.referrer, "https://www.google.com", "referrer keeps its origin only");
  assert.equal(sent.payload.website, WEBSITE);
  assert.doesNotMatch(init.body, /blind|example\.com|w=/);
});

test("Umami send fails silently (204) when Umami is down, slow, refusing, or not configured", async () => {
  const url = new URL(`${ORIGIN}/a/api/send`);
  const down = async () => {
    throw new TypeError("network down");
  };
  const login = async () => new Response(null, { status: 302, headers: { location: "https://x.cloudflareaccess.com" } });
  const html = async () => new Response("<html>", { status: 200, headers: { "content-type": "text/html" } });
  const err = async () => new Response("boom", { status: 500 });
  for (const f of [down, login, html, err]) {
    const r = await handleUmamiSend(sendReq(event()), PROD, url, f);
    assert.equal(r.status, 204, f.name);
    assert.equal(await r.text(), "");
  }
  let called = false;
  const spy = async () => {
    called = true;
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  };
  for (const env of [{ ...PROD, UMAMI_HOST: "" }, { ...PROD, UMAMI_WEBSITE_ID: "" }, { ...PROD, ENV_NAME: "staging", UMAMI_HOST: "", UMAMI_WEBSITE_ID: "" }]) {
    assert.equal((await handleUmamiSend(sendReq(event()), env, url, spy)).status, 204);
  }
  // A production-config preview address never counts.
  const preview = new URL("https://abc123-adaptivesportsnearme.adapt-to-life.workers.dev/a/api/send");
  assert.equal((await handleUmamiSend(sendReq(event()), PROD, preview, spy)).status, 204);
  assert.equal(called, false);
  // Bad JSON: silent too.
  assert.equal((await handleUmamiSend(sendReq("{nope"), PROD, url, spy)).status, 204);
  // The 3 s limit aborts a hung Umami.
  const hung = (u, init) =>
    new Promise((_, rej) => init.signal.addEventListener("abort", () => rej(new Error("aborted"))));
  const t0 = Date.now();
  const r = await handleUmamiSend(sendReq(event()), PROD, url, hung);
  assert.equal(r.status, 204);
  assert.ok(Date.now() - t0 >= 2900 && Date.now() - t0 < 6000);
});

test("Umami script: proxied with the Access token and cached an hour; an Access login page is never served", async () => {
  const url = new URL(`${ORIGIN}/a/script.js`);
  let seen = null;
  const js = async (u, init) => {
    seen = { u, init };
    return new Response("(()=>{})()", { status: 200, headers: { "content-type": "application/javascript" } });
  };
  const r = await handleUmamiScript(new Request(url), PROD, url, js);
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("cache-control"), "public, max-age=3600");
  assert.match(r.headers.get("content-type"), /javascript/);
  assert.equal(await r.text(), "(()=>{})()");
  assert.equal(seen.u, "https://analytics.adaptivesportsnearme.com/script.js");
  assert.equal(seen.init.headers["CF-Access-Client-Id"], "id.access");
  assert.equal(seen.init.headers["CF-Access-Client-Secret"], "shh");
  for (const f of [
    async () => new Response("<html>login</html>", { status: 200, headers: { "content-type": "text/html" } }),
    async () => new Response(null, { status: 302, headers: { location: "https://login" } }),
    async () => {
      throw new Error("down");
    },
  ]) {
    const s = await handleUmamiScript(new Request(url), PROD, url, f);
    assert.equal(s.status, 204);
    assert.equal(await s.text(), "");
  }
  assert.equal((await handleUmamiScript(new Request(url), { ...PROD, UMAMI_HOST: "" }, url, js)).status, 204);
});

test("Umami payload scrub drops personal event data and ZIP digits", () => {
  const out = scrubUmamiPayload({
    type: "event",
    payload: {
      url: "https://adaptivesportsnearme.com/near/60614?w=deaf",
      referrer: "android-app://com.google",
      name: "fb_open",
      data: { source: "map", who: "deaf", email: "a@b.co", note: "me@x.org", audience_filter: "x", n: 3, ok: true },
    },
  });
  assert.equal(out.payload.url, "/near/606");
  assert.equal(out.payload.referrer, "");
  assert.deepEqual(out.payload.data, { source: "map", n: 3, ok: true });
  assert.equal(scrubUmamiPayload(null), null);
  assert.equal(scrubUmamiPayload({ type: "event" }), null);
});

test("the Worker routes /a/ before the app, behind the beta gate, and /api/config names the website only in production", async (t) => {
  const realFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = realFetch;
  });
  const calls = [];
  globalThis.fetch = async (u, init) => {
    calls.push(String(u));
    return String(u).endsWith("/script.js")
      ? new Response("umami()", { status: 200, headers: { "content-type": "text/javascript" } })
      : new Response('{"ok":1}', { status: 200, headers: { "content-type": "application/json" } });
  };
  const s = await worker.fetch(new Request(`${ORIGIN}/a/script.js`), PROD, ctx);
  assert.equal(s.status, 200);
  assert.equal(await s.text(), "umami()");
  const p = await worker.fetch(sendReq(event()), PROD, ctx);
  assert.equal(p.status, 200);
  assert.deepEqual(calls, [
    "https://analytics.adaptivesportsnearme.com/script.js",
    "https://analytics.adaptivesportsnearme.com/api/send",
  ]);
  // Any other /a/ address is silent, never the app shell.
  assert.equal((await worker.fetch(new Request(`${ORIGIN}/a/other`), PROD, ctx)).status, 204);

  const cfg = await (await worker.fetch(new Request(`${ORIGIN}/api/config`), PROD, ctx)).json();
  assert.equal(cfg.umami_website_id, WEBSITE);
  const staging = { ...PROD, ENV_NAME: "staging", UMAMI_HOST: "", UMAMI_WEBSITE_ID: "" };
  const scfg = await (await worker.fetch(new Request("https://staging.adaptivesportsnearme.com/api/config"), staging, ctx)).json();
  assert.equal("umami_website_id" in scfg, false);
  assert.equal(umamiWebsiteId(PROD, new URL("https://x.adapt-to-life.workers.dev/")), "");

  // During the beta, page counts are testers only: no session, a silent 204 and no upstream call.
  calls.length = 0;
  const beta = { ...PROD, PRELAUNCH: "true", ENV_NAME: "staging" };
  for (const req of [new Request(`${ORIGIN}/a/script.js`), sendReq(event())]) {
    const r = await worker.fetch(req, beta, ctx);
    assert.equal(r.status, 204);
    assert.equal(await r.text(), "");
  }
  assert.deepEqual(calls, []);
});

/* ---------------- telemetry ---------------- */

test("telemetry keeps who-a-program-serves out of routes, crumbs and API paths", async (t) => {
  const prev = globalThis.location;
  globalThis.location = new URL("https://adaptivesportsnearme.com/near/60614?w=blind&s=tennis");
  t.after(() => {
    globalThis.location = prev;
  });
  const T = await import("../public/app/telemetry.js");
  T._reset();
  assert.deepEqual(T.safeQuery({ w: "blind", who: "deaf", s: "tennis", q: "call 312-555-1212 or me@x.org", st: "60614", a: "athlete" }), {
    s: "tennis",
    q: "call [phone] or [email]",
    st: "606",
  });
  assert.equal(T.scrubPath("/near/60614?w=blind"), "/near/606");
  assert.equal(T.scrubPath("/organizations/org-12345"), "/organizations/org-12345");
  assert.equal(T.apiTemplate("/api/feedback/ASNM-AB12CD?x=1"), "/api/feedback/:id");
  assert.equal(T.apiTemplate("/api/beta-auth/session"), "/api/beta-auth/session");
  assert.equal(T.sameOriginApiPath("/api/listings?x=1"), "/api/listings");
  assert.equal(T.sameOriginApiPath("/a/api/send"), null, "never the page-count proxy");
  assert.equal(T.sameOriginApiPath("https://evil.example/api/x"), null);
  assert.equal(T.sameOriginApiPath(new URL("https://adaptivesportsnearme.com/api/orgs/abc1")), "/api/orgs/abc1");

  T.filterCrumbs({ s: "tennis" }, { s: "golf", w: "blind" });
  T.crumb("filter", "who=deaf");
  T.crumb("nav", "/near/:place");
  T.noteError("Failed for me@x.org", { src: "https://adaptivesportsnearme.com/app/app.js?v=9", line: 3, col: 4 });
  T.noteApiFailure("/api/feedback/ASNM-AB12CD", 500, 12.4);
  for (let i = 0; i < 15; i++) T.crumb("click", "c" + i);
  const raw = { v: 1, route: { path: T.scrubPath(location.pathname), query: T.safeQuery({ w: "blind", s: "tennis" }) } };
  const ctxJson = JSON.stringify(raw);
  assert.doesNotMatch(ctxJson, /blind/);

  // The server keeps what telemetry sends.
  const kept = JSON.parse(
    validateContext({
      ...raw,
      device: { vw: 390, vh: 844, dpr: 3, scheme: "dark", themeSet: "system", reducedMotion: false, contrast: "no-preference", forcedColors: false, pointer: "coarse", hover: false, orientation: "portrait", lang: "en-US", os: "iOS", browser: "Safari", online: true },
      crumbs: [{ t: 1, k: "filter", v: "audience=changed" }, { t: 2, k: "filter", v: "s=golf" }],
      errors: [{ t: 3, msg: "x", src: "/app/app.js", line: 3, col: 4 }],
      api: [{ t: 4, path: "/api/feedback/:id", status: 500, ms: 12 }],
    }),
  );
  assert.equal(kept.route.path, "/near/606");
  assert.deepEqual(kept.route.query, { s: "tennis" });
  assert.equal(kept.device.os, "iOS");
  assert.equal(kept.crumbs[0].v, "audience=changed");
  assert.equal(kept.errors[0].src, "/app/app.js");
  assert.equal(kept.api[0].path, "/api/feedback/:id");
});

test("telemetry's ring buffers stay small and never hold a disability token", () => {
  // Read the module as text: the caps and the audience rule.
  assert.match(TEL, /const MAX_CRUMBS = 10;/);
  assert.match(TEL, /const MAX_ERRORS = 5;/);
  assert.match(TEL, /const MAX_API = 5;/);
  assert.match(TEL, /AUDIENCE_KEYS\.has\(k\)\) crumb\("filter", "audience=changed"\)/);
  assert.ok(!/userAgent\s*[,}]|ua:\s|timeZone|resolvedOptions|screenReader|speechSynthesis/.test(between(TEL, "export function device()", "\n}\n")), "no raw UA, time zone or screen-reader sniffing in device()");
  // The fetch watcher hands back the browser's own promise and never reads a body.
  const wrap = between(TEL, "function wrapFetch()", "\n}\n");
  assert.match(wrap, /const p = orig\.apply\(this, arguments\);/);
  assert.match(wrap, /return p;/);
  assert.doesNotMatch(wrap, /\.clone\(|\.text\(|\.json\(|\.body\b|new Response/);
  assert.match(wrap, /AbortError/);
  // The tracker counts addresses without their query.
  assert.match(TEL, /data-exclude-search", "true"/);
  assert.match(TEL, /s\.src = "\/a\/script\.js"/);
  assert.match(TEL, /"data-host-url", "\/a"/);
});

/* ---------------- header and sheet ---------------- */

test("the header has a one-tap Feedback link between Search and Add; logo only under 430px", () => {
  const hd = between(APP, "export function header() {", "\n}\n");
  assert.match(
    hd,
    /class="iconbtn hd-search"[^]*<a class="iconbtn hd-fb" href="\/beta-form" data-open="feedback" aria-haspopup="dialog" aria-label="Send feedback">[^]*<span>Feedback<\/span><\/a><a class="hd-add"/,
  );
  assert.match(CSS, /\.hd-add \{[^}]*flex: none;/);
  assert.match(CSS, /@media \(max-width: 429px\) \{\s*\.hd-word \{\s*display: none;/);
  assert.doesNotMatch(CSS, /@media \(max-width: 359px\) \{\s*\.hd-word/);
  assert.match(CSS, /@media \(min-width: 768px\) \{\s*\.hd-fb \{[^}]*width: auto;[^]*?\.hd-fb > span \{\s*display: inline;/);
});

test("the feedback sheet stacks above #overlay, keeps the page under it, and Back closes it first", () => {
  // Its own layer: never showOverlay (which would close the map or search sheet).
  const open = between(APP, "export async function openFeedback(", "\n}\n");
  assert.doesNotMatch(open, /showOverlay\(|closeOverlay\(\{ restore: false, mode: "swap"/);
  assert.match(open, /\$\("#feedback-overlay"\)/);
  assert.match(open, /\["overlay", "drawer", "drawer-scrim"\]/);
  assert.match(open, /n\.inert = true/);
  assert.match(open, /trapFocus\(el\)/);
  assert.match(open, /history\.pushState\(\{ asnmSheet: "feedback" \}/);
  assert.match(open, /const ctx = feedbackContext\(door\); \/\/ before anything changes/);
  // Lazy: the sheet's code loads on the first tap; if it cannot, the door is a link.
  assert.match(open, /import\("\.\/views\/feedback-sheet\.js"\)/);
  assert.match(open, /nav\(door\.href \|\| "\/beta-form"\)/);
  assert.match(
    between(APP, 'window.addEventListener("popstate"', "render();\n  });"),
    /if \(FB\) \{\s*closeFeedback\(\{ mode: "pop" \}\);\s*return;/,
  );
  // Only the newest focus trap takes Tab.
  assert.match(APP, /if \(e\.key !== "Tab" \|\| TRAPS\[TRAPS\.length - 1\] !== el\) return;/);
  // The shared FOCUSABLE list is unchanged.
  assert.match(
    APP,
    /const FOCUSABLE =\n  'a\[href\], button:not\(\[disabled\]\), input:not\(\[disabled\]\):not\(\[type="hidden"\]\):not\(\.hp\):not\(\.hpot\), select:not\(\[disabled\]\), textarea:not\(\[disabled\]\), \[tabindex\]:not\(\[tabindex="-1"\]\)';/,
  );
  // Escape closes the feedback sheet before any sheet under it.
  assert.ok(APP.indexOf('if (e.key === "Escape" && FB)') < APP.indexOf('if (e.key === "Escape" && OV)'));
  // z-index above .ov (171); UserWay room only while the feedback sheet is open.
  const z = (sel) => Number((SHEET_CSS.match(new RegExp(sel.replace(/[.#]/g, "\\$&") + " \\{[^}]*z-index: (\\d+)")) || [])[1]);
  assert.ok(z("#feedback-overlay .fb-scrim") > 171 && z("#feedback-overlay .fb-sheet") > z("#feedback-overlay .fb-scrim"));
  assert.match(SHEET_CSS, /body\.fb-open \.fb-foot \{\s*padding-right: calc\(76px/);
  assert.doesNotMatch(SHEET_CSS + CSS, /ov-open[^{]*\.fb-foot|ov-open[^{]*userway/);
  assert.match(SHEET_CSS, /env\(safe-area-inset-bottom\)/);
  assert.match(SHEET_CSS, /@media \(min-width: 768px\) \{\s*#feedback-overlay \.fb-sheet \{[^}]*width: 560px;/);
});

test("feedback doors: header, beta bar, map, map failure, listing (forked), zero results, load error", () => {
  const click = between(APP, "const fbDoor = t.closest(", "return;\n    }");
  assert.match(click, /'\[data-open="feedback"\], \[data-feedback-link\]'/);
  assert.match(click, /e\.metaKey \|\| e\.ctrlKey \|\| e\.shiftKey \|\| e\.altKey \|\| e\.button > 0/);
  assert.ok(APP.indexOf("const fbDoor = t.closest(") < APP.indexOf('const op = t.closest("[data-open]");'));
  assert.match(between(APP, "function loadError()", "\n}\n"), /feedbackDoor\("Report this problem", \{ source: "error", intent: "bug"/);
  const map = read("public/app/views/map.js");
  assert.match(between(map, '<div class="mp-top">', "</div>"), /data-open="feedback"[^>]*data-fb-source="map" data-fb-intent="bug" data-fb-component="map"/);
  assert.match(between(map, "function fail(s)", "\n}\n"), /feedbackDoor\("Report this problem", \{ source: "map", intent: "bug", component: "map"/);
  const program = read("public/app/views/program.js");
  assert.match(program, /`\/update\/\$\{p\.id\}\?fix=1`,\s*"pencil",\s*"Info wrong or outdated\?"/);
  assert.match(program, /"Something broken on this page\?"[^]*data-open="feedback"[^]*data-fb-source="listing" data-fb-intent="bug" data-fb-component="listings" data-fb-listing-id="\$\{A\.esc\(p\.id\)\}" data-fb-listing-name="\$\{A\.esc\(p\.name\)\}"/);
  const detail = read("public/app/views/program-detail.js");
  assert.match(detail, /Info wrong or outdated\?/);
  assert.match(detail, /data-fb-source="listing" data-fb-intent="bug"[^"]*"[^>]*data-fb-listing-id/);
  const near = read("public/app/views/near.js");
  assert.equal((near.match(/feedbackDoor\("Tell us what you were looking for", \{ source: "zero-results", intent: "feature", component: "search"/g) || []).length, 2);
  // A door is a real link to /beta-form, so it still works if the sheet cannot load.
  assert.match(between(APP, "export function feedbackDoor(", "\n}\n"), /<a href="\/beta-form"/);
});

test("the sheet: two fields, progressive disclosure, CSP-safe screenshots, draft in sessionStorage", () => {
  // What kind? Three tiles with plain hints, then one textarea whose label follows the kind.
  assert.match(SHEET, /\["bug", "Bug", "Something isn't working"\]/);
  assert.match(SHEET, /\["feature", "Feature request", "Something new you'd like"\]/);
  assert.match(SHEET, /\["suggestion", "Suggestion", "A way to make this better"\]/);
  assert.match(SHEET, /<fieldset class="fb-kinds"><legend>What kind\?<\/legend>/);
  assert.match(SHEET, /bug: "What happened\?",\s*feature: "What should it do\?",\s*suggestion: "What would make it better\?"/);
  assert.match(SHEET, /heading: "Beta feedback"/);
  assert.match(SHEET, /heading: "Send feedback"/);
  assert.match(SHEET, /const copy = prelaunch \? COPY\.beta : COPY\.public;/);
  assert.match(SHEET, /text\.length < 5/);
  assert.doesNotMatch(SHEET, /name="title"/, "the quick sheet has no title field");
  assert.match(SHEET_CSS, /\.fb-kind \{[^}]*min-height: 56px;/);
  assert.match(SHEET_CSS, /@media \(max-width: 359px\) \{\s*\.fb-kind-grid \{\s*grid-template-columns: minmax\(0, 1fr\);/);
  // Screenshots: picker without capture (camera and library), drop, paste; data: previews; EXIF dropped by redraw.
  assert.match(SHEET, /type="file" accept="image\/png,image\/jpeg,image\/webp" multiple>/);
  assert.doesNotMatch(SHEET, /\bcapture\b/);
  assert.match(SHEET, /el\.addEventListener\("paste", onPaste\)/);
  assert.match(SHEET, /drop\.addEventListener\("drop"/);
  assert.match(SHEET, /matchMedia\("\(pointer: fine\)"\)/);
  assert.match(SHEET, /readAsDataURL/);
  assert.doesNotMatch(SHEET, /createObjectURL/);
  assert.match(SHEET, /const MAX_EDGE = 2000;/);
  assert.match(SHEET, /if \(inputType === "image\/png"\) return \{ type: "image\/png"/);
  assert.match(SHEET, /if \(!blob \|\| !ALLOWED\.has\(blob\.type\)\)/);
  assert.match(SHEET, /g\.drawImage\(img, 0, 0, w, h\)/);
  // Draft and intent survive an iPhone unloading the tab; cleared on send.
  assert.match(SHEET, /sessionStorage\.setItem\(DRAFT_KEY/);
  assert.match(SHEET, /Draft restored/);
  assert.match(between(SHEET, "if (!r.ok || !out.ok)", "el.innerHTML = doneHtml"), /clearDraft\(\);/);
  // Bug details only for bugs; replies to the beta email during the beta, an optional email after.
  assert.match(SHEET, /data-fb-bug/);
  assert.match(SHEET, /name="severity"/);
  assert.match(SHEET, /name="reproduction_steps"/);
  assert.match(SHEET, /if \(!prelaunch && email\) fd\.append\("email", email\)/);
  // "Email me when this ships" (PR E): the beta uses the signed-in email; after launch it needs one.
  assert.match(SHEET, /<input type="checkbox" name="notify_on_ship" value="1"><span>Email me when this ships<\/span>/);
  assert.match(SHEET, /if \(notify\) fd\.append\("notify_on_ship", "1"\)/);
  assert.match(SHEET, /notify && !prelaunch && !email/);
});

test("the sheet: what is included is shown, one box sends only the path; Turnstile before Send; a focused receipt", () => {
  assert.match(SHEET, /<details class="fb-ctx"><summary>Included: this page, display settings, last screens visited…<\/summary>/);
  assert.match(SHEET, /<input type="checkbox" name="include_context" checked><span>Include this<\/span>/);
  assert.match(SHEET, /JSON\.stringify\(include \? ctx : \{ v: 1, route: \{ path \} \}\)/);
  assert.match(SHEET, /<div class="ts-box"><\/div>\n<\/div>\n<div class="fb-foot">/);
  assert.match(SHEET, /A\.warmTurnstile\(form\)/);
  assert.match(SHEET, /fd\.append\("cf_token", await A\.turnstileToken\(form\)\)/);
  const done = between(SHEET, "export function doneHtml(", "\n}\n");
  assert.match(done, /<h2 id="fb-h" tabindex="-1">Thanks — \$\{A\.esc\(code\)\}<\/h2>/);
  assert.doesNotMatch(done, /role="status"/);
  // The receipt links to the ticket's own status page (/feedback/:code).
  assert.match(done, /`\/feedback\/\$\{code\}`/);
  assert.match(done, />Track status\$\{A\.icon/);
  assert.match(done, /data-fb-close>Close<\/button>/);
  assert.match(SHEET, /r\.status === 401[^]*Sign in to the beta/);
  assert.match(SHEET, /A\.showFieldError\(desc,/);
  assert.match(SHEET, /setAttribute\("aria-invalid", "true"\)/);
  assert.match(SHEET, /first\.focus\(\)/);
  assert.match(SHEET, /A\.trackEvent\("fb_submit"/);
  assert.match(APP, /T\.trackEvent\("fb_open"/);
});
