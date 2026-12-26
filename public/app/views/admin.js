import * as A from "../app.js";
import { fromDateTimeLocal, toDateTimeLocal } from "../local-datetime.js";
import { PAGES, site } from "../page-meta.js";
import { seasonsText, MONTHS, dateRange } from "../yearly.js";

const esc = A.esc;
const KINDS = ["organizations", "programs", "events", "grants", "blog"];
const LABEL = {
  organizations: "Organizations",
  programs: "Programs",
  events: "Events",
  grants: "Grants",
  blog: "Blog posts",
};
const ONE = {
  organizations: "organization",
  programs: "program",
  events: "event",
  grants: "grant",
  blog: "blog post",
};
const FIELDS = {
  organizations: [
    "name",
    "org_type",
    "website_url",
    "email",
    "claim_email",
    "phone",
    "city",
    "state",
    "zip",
    "address",
    "country",
    "lat",
    "lng",
    "geo_precision",
    "description",
    "cost_note",
    "equipment_provided",
    "ages",
    "data_quality_rating",
    "primary_data_source",
    "verification_status",
    "verification_method",
    "status",
    "is_public",
    "publicity_consent",
    "address_publicity_consent",
    "last_ok_at",
  ],
  programs: [
    "organization_id",
    "name",
    "website_url",
    "email",
    "phone",
    "city",
    "state",
    "zip",
    "address",
    "country",
    "lat",
    "lng",
    "geo_precision",
    "description",
    "cost_note",
    "equipment_provided",
    "ages",
    "verification_status",
    "verification_method",
    "status",
    "is_public",
    "publicity_consent",
    "address_publicity_consent",
    "last_ok_at",
    "kind",
    "listing",
    "seasons_json",
    "usual_month",
    "first_year",
    "slug",
  ],
  events: [
    "title",
    "description",
    "org_id",
    "program_id",
    "sport_key",
    "venue",
    "city",
    "state",
    "url",
    "recap_url",
    "starts_at",
    "ends_at",
    "all_day",
    "status",
    "is_public",
    "source",
  ],
  grants: [
    "name",
    "source",
    "type",
    "audience",
    "amount_min_cents",
    "amount_max_cents",
    "amount_display",
    "deadline_display",
    "deadline_next",
    "description",
    "eligibility_criteria",
    "how_to_apply",
    "application_url",
    "source_url",
    "email",
    "phone",
    "sports_json",
    "is_open",
    "is_renewable",
    "is_public",
    "status",
  ],
  blog: [
    "title",
    "slug",
    "subtitle",
    "publish_at",
    "thumbnail_data_url",
    "content_markdown",
    "status",
    "is_public",
  ],
};
const BOOL = {
  blog: ["is_public"],
  organizations: [
    "equipment_provided",
    "is_public",
    "publicity_consent",
    "address_publicity_consent",
  ],
  programs: [
    "equipment_provided",
    "is_public",
    "publicity_consent",
    "address_publicity_consent",
  ],
  events: ["all_day", "is_public"],
  grants: ["is_open", "is_renewable", "is_public"],
};
// Choices with fixed values (docs/specs/programs-that-come-back.md).
const SELECTS = {
  kind: [
    ["program", "Program"],
    ["event", "Yearly event"],
  ],
  listing: [
    ["own", "Own card"],
    ["with_org", "On the organization's card"],
  ],
};
const FIELD_LABELS = {
  seasons_json: 'Seasons (JSON, like ["winter"])',
  usual_month: "Usual month (1 to 12)",
  first_year: "First year",
  program_id: "Program ID (a yearly event)",
  recap_url: "Results or photos URL",
};
const AREAS = new Set([
  "description",
  "cost_note",
  "sports_json",
  "eligibility_criteria",
  "how_to_apply",
  "subtitle",
  "content_markdown",
]);
const DATETIME = new Set(["starts_at", "ends_at", "last_ok_at", "publish_at"]);
const TOGGLE_LABELS = {
  equipment_provided: "Equipment provided",
  is_public: "Public listing",
  publicity_consent: "Show contact details",
  address_publicity_consent: "Show full address",
  all_day: "All-day event",
  is_open: "Open for applications",
  is_renewable: "Renewable grant",
};

const api = async (path, options) => {
  const result = await fetch(path, {
    ...options,
    headers: {
      "content-type": "application/json",
      ...(options?.headers || {}),
    },
  });
  return { result, body: await result.json().catch(() => ({})) };
};
const title = (field) =>
  field.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
const val = (item, field) => esc(item?.[field] ?? "");

function login(message = "") {
  return {
    title: site(PAGES.admin.title),
    description: PAGES.admin.description,
    railActive: "",
    html: `<section class="adm"><div class="adm-head"><p class="eyebrow">Private area</p><h1 tabindex="-1">Admin dashboard</h1><p>Use an Adaptive Sports Near Me email address. We’ll send a one-time sign-in link.</p></div><form class="adm-card adm-login" novalidate><div class="field"><label for="admin-email">Email address</label><input id="admin-email" name="email" type="email" autocomplete="email" required></div><p class="adm-status" role="status">${esc(message)}</p><div class="ts-box"></div><button class="btn btn--ink" type="submit">Email me a sign-in link</button></form></section>`,
  };
}
/** The /admin home card label: "Feedback (3 new · 2 open · 9 total)". */
export function feedbackHomeLabel(counts = null) {
  if (!counts) return "Feedback";
  const n = (k) => Number(counts[k]) || 0;
  return `Feedback (${n("new")} new · ${n("open")} open · ${n("total")} total)`;
}
function home(email, queueCount = 0, totals = {}, feedbackCounts = null) {
  const queueLabel = `Submission queue${queueCount ? ` (${queueCount})` : ""}`;
  return {
    title: site(PAGES.admin.title),
    description: PAGES.admin.description,
    railActive: "",
    html: `<section class="adm"><div class="adm-head"><p class="eyebrow">Private area</p><h1 tabindex="-1">Admin dashboard</h1><p>Signed in as ${esc(email)}.</p></div><div class="adm-grid"><a class="adm-kind long" href="/admin/queue"><span>${esc(queueLabel)}</span>${A.icon("arrow-right", 20)}</a>${KINDS.map((kind) => `<a class="adm-kind" href="/admin/${kind}"><span>${esc(`${LABEL[kind]} (${Number(totals[kind]) || 0})`)}</span>${A.icon("arrow-right", 20)}</a>`).join("")}<a class="adm-kind long" href="/admin/feedback"><span>${esc(feedbackHomeLabel(feedbackCounts))}</span>${A.icon("arrow-right", 20)}</a><a class="adm-kind long" href="/admin/beta-testers"><span>Beta testers</span>${A.icon("arrow-right", 20)}</a></div><div class="btns"><button class="adm-signout btn btn--line" type="button">Sign out</button><button class="adm-signout-everywhere btn btn--line" type="button">Sign out everywhere</button></div><p class="adm-status" role="status" aria-live="polite"></p></section>`,
  };
}
function betaTesters(items) {
  const rows = items
    .map(
      (item) =>
        `<li><span><b>${esc(item.email)}</b><small>${Number(item.enabled) ? "Active" : "Disabled"}</small></span><button class="btn btn--line adm-beta-toggle" type="button" data-email="${esc(item.email)}" data-enabled="${Number(item.enabled) ? "0" : "1"}">${Number(item.enabled) ? "Disable" : "Enable"}</button></li>`,
    )
    .join("");
  return {
    title: site("Beta testers - Admin"),
    railActive: "",
    html: `<section class="adm"><a class="adm-back" href="/admin">${A.icon("arrow-left", 20)}<span>Admin dashboard</span></a><div class="adm-head"><h1 tabindex="-1">Beta testers</h1><p>Only active email addresses can unlock the production beta while prelaunch mode is on.</p></div><form class="adm-card adm-beta-form" novalidate><div class="field"><label for="beta-email">Email address</label><input id="beta-email" name="email" type="email" autocomplete="email" required></div><p class="adm-status" role="status"></p><button class="btn btn--ink" type="submit">Add beta tester</button></form><ul class="adm-list adm-beta-list">${rows || "<li><span>No beta testers yet.</span></li>"}</ul></section>`,
  };
}

function list(kind, data, q) {
  const rows = data.items
    .map(
      (item) =>
        `<a href="/admin/${kind}/${esc(item.id)}" data-admin-searchable data-search="${esc(String(item.name || "").toLowerCase())}"><span><b>${esc(item.name)}</b><small>${item.is_public == null ? "" : Number(item.is_public) ? "Public" : "Hidden"}${item.status ? ` · ${esc(title(item.status))}` : ""}</small></span>${A.icon("arrow-right", 20)}</a>`,
    )
    .join("");
  return {
    title: site(`${LABEL[kind]} · Admin`),
    railActive: "",
    html: `<section class="adm"><a class="adm-back" href="/admin">${A.icon("arrow-left", 20)}<span>Admin dashboard</span></a><div class="adm-head"><h1 tabindex="-1">${LABEL[kind]}</h1><p>${data.total} total ${kind}.</p></div><form class="adm-search" data-admin-search novalidate><label for="admin-q">Search ${ONE[kind]} names</label><div><input id="admin-q" name="q" value="${esc(q)}"><button class="btn btn--ink" type="submit">Search</button></div></form><div class="btns"><a class="btn btn--line" href="/admin/${kind}/new">Add ${ONE[kind]}</a></div><div class="adm-list" data-admin-list>${rows}<p data-admin-empty${data.items.length ? " hidden" : ""}>No matching items.</p></div></section>`,
  };
}

const sportOptions = (sports = [], current = "") => {
  const choices = sports
    .filter((sport) => sport.key !== "multi")
    .map((sport) => [sport.key, A.sportName(sport.key)])
    .sort((a, b) => a[1].localeCompare(b[1]));
  if (current && !choices.some(([key]) => key === current))
    choices.unshift([current, A.sportName(current) || current]);
  return `<option value="">Choose a sport</option>${choices.map(([key, label]) => `<option value="${esc(key)}"${key === current ? " selected" : ""}>${esc(label)}</option>`).join("")}`;
};
const sportKeys = (item = {}) => {
  let keys = [];
  try {
    keys = Array.isArray(JSON.parse(item.sports_json || ""))
      ? JSON.parse(item.sports_json)
      : [];
  } catch {}
  if (!keys.length && (item.sport_key || item.sport))
    keys = [item.sport_key || item.sport];
  return [
    ...new Set(keys.filter((key) => typeof key === "string" && key.trim())),
  ];
};
const sportFields = (sports, item) => {
  const keys = sportKeys(item);
  const rows = (keys.length ? keys : [""])
    .map(
      (key) =>
        `<div class="adm-sport-row" data-sport-row><select name="sports">${sportOptions(sports, key)}</select><button class="adm-sport-remove" type="button" data-sport-remove aria-label="Remove sport">${A.icon("x", 18)}</button></div>`,
    )
    .join("");
  return `<div class="field adm-sports"><label>Sports</label><div class="adm-sport-list" data-sports-list>${rows}</div><button class="adm-sport-add" type="button" data-sport-add>${A.icon("plus", 18)}<span>Add sport</span></button></div>`;
};

function control(kind, name, item) {
  if (kind === "blog" && name === "thumbnail_data_url")
    return `<div class="field"><span class="field-label">Thumbnail image</span><div class="adm-thumbnail-actions"><label class="adm-upload"><input class="adm-upload-input" name="thumbnail_file" type="file" accept="image/*"><span class="adm-upload-button btn btn--line">${A.icon("upload", 18)}<span data-upload-label>${item?.[name] ? "Replace image" : "Choose image"}</span></span></label><button class="btn btn--line adm-thumbnail-remove" type="button" data-remove-thumbnail${item?.[name] ? "" : " hidden"}>Remove image</button></div><p class="adm-upload-note">PNG, JPG, GIF, WebP, or AVIF.</p><input name="thumbnail_data_url" type="hidden" value="${val(item, name)}"><img class="adm-thumb"${item?.[name] ? ` src="${val(item, name)}"` : " hidden"} alt="Thumbnail preview"></div>`;
  if (kind === "blog" && name === "status") {
    const current = item?.status || "draft";
    return `<div class="field"><label>Publication status<select name="status"><option value="draft"${current === "draft" ? " selected" : ""}>Draft</option><option value="published"${current === "published" ? " selected" : ""}>Published</option></select></label></div>`;
  }
  if (BOOL[kind].includes(name))
    return `<label class="adm-toggle"><span>${esc(TOGGLE_LABELS[name] || title(name))}</span><input name="${esc(name)}" type="checkbox" role="switch" value="1"${Number(item?.[name]) ? " checked" : ""}><span class="dl-switch" aria-hidden="true"></span></label>`;
  if (SELECTS[name]) {
    const current = item?.[name] ?? SELECTS[name][0][0];
    return `<div class="field"><label>${esc(title(name))}<select name="${esc(name)}">${SELECTS[name].map(([v, t]) => `<option value="${esc(v)}"${String(current) === v ? " selected" : ""}>${esc(t)}</option>`).join("")}</select></label></div>`;
  }
  if (kind === "blog" && name === "content_markdown")
    return `<div class="field"><label>Content (Markdown)</label><div class="adm-markdown-tools"><button class="btn btn--line" type="button" data-md="**">Bold</button><button class="btn btn--line" type="button" data-md="*">Italic</button><button class="btn btn--line" type="button" data-md="# ">Heading</button><button class="btn btn--line" type="button" data-md="- ">Unordered list</button><button class="btn btn--line" type="button" data-md="1. ">Ordered list</button><button class="btn btn--line" type="button" data-md="> ">Quote</button></div><textarea name="content_markdown" rows="18" required>${val(item, name)}</textarea></div>`;
  if (AREAS.has(name))
    return `<div class="field"><label>${esc(title(name))}<textarea name="${esc(name)}" rows="4">${val(item, name)}</textarea></label></div>`;
  const type =
    name === "publish_at"
      ? "datetime-local"
      : name.includes("email")
        ? "email"
        : /url$/.test(name)
          ? "url"
          : DATETIME.has(name)
            ? "datetime-local"
            : name === "deadline_next"
              ? "date"
              : [
                    "lat",
                    "lng",
                    "amount_min_cents",
                    "amount_max_cents",
                    "usual_month",
                    "first_year",
                  ].includes(name)
                ? "number"
                : "text";
  const required =
    name === "name" ||
    name === "title" ||
    name === "starts_at" ||
    name === "content_markdown";
  const range =
    name === "usual_month"
      ? ' min="1" max="12" step="1"'
      : name === "first_year"
        ? ' min="1900" max="2100" step="1"'
        : "";
  const value =
    type === "datetime-local"
      ? toDateTimeLocal(item?.[name])
      : type === "date"
        ? item?.[name]
          ? String(item[name]).slice(0, 10)
          : ""
        : val(item, name);
  const when =
    type === "datetime-local"
      ? ` step="1"${item?.[name] ? ` data-utc="${esc(item[name])}"` : ""}`
      : "";
  return `<div class="field"><label>${FIELD_LABELS[name] || esc(title(name))}${required ? ' <span class="req" aria-hidden="true">*</span>' : ""}<input name="${esc(name)}" type="${type}"${required ? " required" : ""}${when}${range} value="${value}"></label></div>`;
}
/* ---------- An organization's activity: the team-only history (docs/specs/programs-that-come-back.md) ---------- */
const ACTIVITY_LABEL = {
  confirmation: "Confirmation received",
  fix: "Fix suggested",
  applied: "Applied",
  self_edit: "Edited by the organization",
  admin_edit: "Edited by the team",
  note: "Note",
};
/** The timeline, newest first: date, what happened, the line, and who. */
export function activityItems(items) {
  if (!items || !items.length)
    return `<p class="adm-act-none">Nothing yet. Confirmations, fixes, edits and your notes show here.</p>`;
  return `<ol class="adm-timeline">${items.map((a) => `<li class="adm-act is-${esc(String(a.kind || "note").replace(/[^a-z_]/g, ""))}"><p class="adm-act-top"><time datetime="${esc(a.created_at || "")}">${esc(dateRange(a.created_at))}</time><b>${esc(ACTIVITY_LABEL[a.kind] || title(String(a.kind || "")))}</b></p>${a.summary ? `<p class="adm-act-sum">${esc(a.summary)}</p>` : ""}${a.actor ? `<small class="adm-act-who">${esc(a.actor)}</small>` : ""}</li>`).join("")}</ol>`;
}
function activityPanel(id, items) {
  return `<section class="adm-card adm-activity" aria-labelledby="adm-act-h"><h2 id="adm-act-h">Activity</h2><p class="adm-act-lead">Team only, never shown on the site.</p><form class="adm-note" data-id="${esc(id)}" novalidate><div class="field"><label for="adm-note-text">Add a note</label><textarea id="adm-note-text" name="note" rows="2" maxlength="500" placeholder="Emailed Oct 26"></textarea></div><p class="adm-status adm-note-status" role="status"></p><button class="btn btn--line" type="submit">Add note</button></form><div class="adm-act-list">${activityItems(items)}</div></section>`;
}
function edit(kind, item = {}, fresh = false, activity = null) {
  const heading = fresh ? `Add ${ONE[kind]}` : `Edit ${ONE[kind]}`;
  const postLink =
    kind === "blog" && !fresh && item.slug
      ? `<a class="btn btn--line" href="/blog/${esc(item.slug)}">Go to post</a>`
      : "";
  return {
    title: site(`${heading} · Admin`),
    railActive: "",
    html: `<section class="adm"><a class="adm-back" href="/admin/${kind}">${A.icon("arrow-left", 20)}<span>${LABEL[kind]}</span></a><div class="adm-head"><h1 tabindex="-1">${heading}</h1><p>Changes are saved directly to this record.</p></div><form class="adm-card adm-form" data-kind="${kind}"${fresh ? "" : ` data-id="${esc(item.id)}"`} novalidate>${FIELDS[kind].map((name) => control(kind, name, item)).join("")}<p class="adm-status" role="status"></p><div class="adm-actions"><button class="btn btn--ink" type="submit">${fresh ? "Create" : "Save changes"}</button>${postLink}</div></form>${activity ? activityPanel(item.id, activity.items) : ""}</section>`,
  };
}
const QUEUE_LABEL = { listing_update: "Organization confirming its listing" };
const queueKind = (kind) =>
  QUEUE_LABEL[kind] || title(String(kind || "").replace("new_", ""));
const sportWord = (key) =>
  A.sportName(key) === "Multi-sport" && key !== "multi"
    ? title(key)
    : A.sportName(key);
/* ---------- The check-up and "Something's wrong?" in the queue (docs/specs/community-kept-directory.md) ----------
   Each item says plainly what Apply would change, so the team reads one list and taps once. */
const STOP_WORDS = {
  closed_for_now: "closed for now",
  closed_for_good: "closed for good",
  merged: "merged with another group",
  moved: "moved",
};
const REASON_WORDS = {
  website: "website moved or broken",
  closed_for_now: "closed for now",
  closed_for_good: "closed for good",
  place: "wrong place",
  sport: "wrong sport",
  duplicate: "listed twice",
  other: "something else",
};
const COST_WORDS = { free: "Free", fee: "There's a fee", varies: "It varies" };
const readJson = (v) => {
  if (v && typeof v === "object") return v;
  try {
    const x = JSON.parse(String(v || ""));
    return x && typeof x === "object" ? x : null;
  } catch {
    return null;
  }
};
const bareUrl = (u) =>
  String(u || "")
    .replace(/^https?:\/\/(www\.)?/i, "")
    .replace(/\/$/, "");
const seasonWords = (seasons) => {
  const t = seasonsText(seasons);
  return t ? t.toLowerCase() : "seasons not given";
};
/** Its sports now, when the item carries them: [{ key, seasons }] or null. */
function sportsNow(org) {
  if (!org) return null;
  if (Array.isArray(org.sports))
    return org.sports
      .filter((s) => s && s.key)
      .map((s) => ({ key: s.key, seasons: s.seasons || [] }));
  const told = readJson(org.sport_seasons_json);
  return told && !Array.isArray(told)
    ? Object.entries(told).map(([key, seasons]) => ({
        key,
        seasons: seasons || [],
      }))
    : null;
}
function sportLines(sports, before) {
  if (!before)
    return sports.length
      ? [
          `Sports and seasons: ${sports.map(([k, v]) => `${sportWord(k)} (${seasonWords(v)})`).join(", ")}`,
        ]
      : [];
  const was = new Map(before.map((s) => [s.key, seasonsText(s.seasons)]));
  const now = new Map(sports.map(([k, v]) => [k, v]));
  const out = [];
  for (const [k, v] of sports) {
    if (!was.has(k)) out.push(`Adds ${sportWord(k)} (${seasonWords(v)})`);
    else if (was.get(k) !== seasonsText(v))
      out.push(`${sportWord(k)}: ${seasonWords(v)}`);
  }
  for (const s of before)
    if (!now.has(s.key)) out.push(`Removes ${sportWord(s.key)}`);
  return out;
}
/** The plain lines for a listing_update: "Confirms everything is still right", "Website: old → new",
    "Adds Skiing (winter)", "Stopped: closed for good, hides the listing", "Reported: website moved or broken". */
export function changeLines(item = {}) {
  const payload = item.payload || {};
  const org = item.organization || null;
  const checkup = readJson(payload.checkup);
  const sports =
    payload.sports &&
    typeof payload.sports === "object" &&
    !Array.isArray(payload.sports)
      ? Object.entries(payload.sports)
      : [];
  const yearly = Array.isArray(payload.yearly)
    ? payload.yearly.filter((y) => y && y.name)
    : [];
  const out = [];
  if (payload.reason && !checkup)
    out.push(`Reported: ${REASON_WORDS[payload.reason] || REASON_WORDS.other}`);
  if (checkup && checkup.verdict === "all_right")
    out.push("Confirms everything is still right");
  if (checkup && checkup.verdict === "stopped")
    out.push(
      `Stopped: ${STOP_WORDS[checkup.stopped && checkup.stopped.reason] || "no longer runs"}, hides the listing`,
    );
  const f = (checkup && checkup.verdict === "changed" && checkup.facts) || {};
  const changed = (k) => f[k] && f[k].status === "change";
  if (changed("website"))
    out.push(
      `Website: ${org && org.website ? bareUrl(org.website) : "none"} → ${bareUrl(f.website.value)}`,
    );
  if (changed("place")) {
    const was = org ? [org.city, org.state].filter(Boolean).join(", ") : "";
    out.push(
      `Where: ${was || "not listed"} → ${[f.place.city, f.place.state].filter(Boolean).join(", ")}`,
    );
  }
  if (changed("sports") || (!checkup && sports.length))
    out.push(...sportLines(sports, sportsNow(org)));
  if (changed("who"))
    out.push(
      `Who it's for: ${
        (f.who.value || [])
          .map((c) => A.WHO.labels[c])
          .filter(Boolean)
          .join(", ") || "not said"
      }`,
    );
  if (changed("cost"))
    out.push(
      `Cost: ${org && org.cost ? org.cost : "none"} → ${COST_WORDS[f.cost.value] || f.cost.value}${f.cost.note ? ` (${f.cost.note})` : ""}`,
    );
  for (const y of yearly) {
    const m = Number(y.month);
    out.push(
      `Adds yearly event ${y.name}${m >= 1 && m <= 12 ? ` (usually ${MONTHS[m - 1]})` : ""}`,
    );
  }
  if (changed("yearly") && !yearly.length)
    out.push("Yearly events: says it holds none");
  if (checkup && checkup.verdict === "changed")
    out.push(
      out.length
        ? "Nothing else changed."
        : "Says something changed, but sent no changes.",
    );
  return out;
}
const isFix = (item) =>
  item.kind === "listing_update" && (item.payload || {}).relation !== "run";
const verdictOf = (item) => {
  const c = readJson((item.payload || {}).checkup);
  return c ? c.verdict : "";
};
/** An organization confirming its listing (rel=run), or anyone's "Something's wrong?": what would change, said plainly. */
function listingUpdate(payload, item = {}) {
  const yearly = Array.isArray(payload.yearly) ? payload.yearly : [];
  const org = payload.update_of
    ? `<a href="/organizations/${esc(encodeURIComponent(payload.update_of))}" target="_blank" rel="noopener">${esc(payload.program || "Open the listing")}</a>`
    : esc(payload.program || "");
  const lines = changeLines({ ...item, payload });
  const change = lines.length
    ? `<ul class="adm-bullets adm-change">${lines.map((l) => `<li>${esc(l)}</li>`).join("")}</ul>`
    : "Nothing said";
  const yearlyList = yearly.length
    ? `<ul class="adm-bullets">${yearly
        .map((y) => {
          const url =
            y && /^https?:\/\//i.test(String(y.url || "")) ? String(y.url) : "";
          return url
            ? `<li><b>${esc(y && y.name)}</b>, <a href="${esc(url)}" target="_blank" rel="noopener">${esc(url)}</a></li>`
            : "";
        })
        .join("")}</ul>`
    : "";
  const who =
    payload.relation === "run"
      ? "Someone who runs this organization"
      : payload.relation === "attend"
        ? "Someone who has been"
        : "Someone else";
  const rest = Object.entries(payload)
    .filter(
      ([key]) =>
        ![
          "intake_id",
          "notes",
          "program",
          "update_of",
          "relation",
          "sports",
          "yearly",
          "checkup",
          "reason",
        ].includes(key) &&
        payload[key] != null &&
        typeof payload[key] !== "object",
    )
    .map(([key, value]) => `<dt>${esc(title(key))}</dt><dd>${esc(value)}</dd>`)
    .join("");
  return `<dt class="adm-wide">What would change</dt><dd class="adm-wide">${change}</dd><dt>Organization</dt><dd>${org}</dd><dt>Who sent it</dt><dd>${who}</dd>${yearlyList.includes("<li>") ? `<dt>Yearly event websites</dt><dd>${yearlyList}</dd>` : ""}${rest}`;
}
function queueLine(item) {
  if (item.kind !== "listing_update") return queueKind(item.kind);
  if (isFix(item))
    return `Something's wrong: ${REASON_WORDS[(item.payload || {}).reason] || "see the note"}`;
  return (
    {
      all_right: "Organization: all still right",
      changed: "Organization: something changed",
      stopped: "Organization: we stopped",
    }[verdictOf(item)] || queueKind(item.kind)
  );
}
function queue(items) {
  const ready = items.filter(
    (item) =>
      item.kind === "listing_update" &&
      !isFix(item) &&
      verdictOf(item) === "all_right",
  );
  const all = ready.length
    ? `<div class="adm-card adm-allright"><p>${ready.length === 1 ? "1 organization says" : `${ready.length} organizations say`} everything is still right. Applying only records the confirmation.</p><p class="adm-status adm-all-status" role="status"></p><button class="btn btn--ink adm-apply-all" type="button" data-ids="${esc(ready.map((x) => x.id).join(","))}">Apply all that are still right (${ready.length})</button></div>`
    : "";
  return {
    title: site("Submission queue · Admin"),
    description: PAGES.admin.description,
    railActive: "",
    html: `<section class="adm"><a class="adm-back" href="/admin">${A.icon("arrow-left", 20)}<span>Admin dashboard</span></a><div class="adm-head"><h1 tabindex="-1">Submission queue</h1><p>${items.length ? `${items.length} submissions need review.` : "No submissions need review."}</p></div>${all}<div class="adm-list">${items.map((item) => `<a href="/admin/queue/${item.id}"><span><b>${esc(item.title)}</b><small>${esc(queueLine(item))}${item.city ? ` · ${esc([item.city, item.state].filter(Boolean).join(", "))}` : ""}</small></span>${A.icon("arrow-right", 20)}</a>`).join("")}</div></section>`,
  };
}
function queueItem(item) {
  const update = item.kind === "listing_update",
    fix = update && isFix(item);
  const details = update
    ? listingUpdate(item.payload || {}, item)
    : Object.entries(item.payload)
        .filter(([key]) => key !== "intake_id" && key !== "notes")
        .map(
          ([key, value]) => `<dt>${esc(title(key))}</dt><dd>${esc(value)}</dd>`,
        )
        .join("");
  const edit = item.draft
    ? `<a class="btn btn--line" href="/admin/${item.draft.kind}/${item.draft.id}">Edit draft</a>`
    : fix && item.payload.update_of
      ? `<a class="btn btn--line" href="/admin/organizations/${esc(encodeURIComponent(item.payload.update_of))}">Edit the listing</a>`
      : "";
  const lead = fix
    ? "Someone says something on this listing is wrong. Check it, edit the listing if it needs it, then mark it Done."
    : update
      ? "Read what would change, then apply it. Applying writes these changes and logs them. It doesn't mark the listing Verified."
      : "Review the details, edit the draft if needed, then accept it.";
  const label = fix ? "Done" : update ? "Apply" : "Accept and publish";
  return {
    title: site("Review submission · Admin"),
    description: PAGES.admin.description,
    railActive: "",
    html: `<section class="adm"><a class="adm-back" href="/admin/queue">${A.icon("arrow-left", 20)}<span>Submission queue</span></a><div class="adm-head"><h1 tabindex="-1">${esc(item.title)}</h1><p>${lead}</p></div><div class="adm-card"><dl class="adm-details">${details}</dl>${item.payload.notes ? `<div class="field"><label>Notes<textarea readonly rows="4">${esc(item.payload.notes)}</textarea></label></div>` : ""}<p class="adm-status" role="status"></p><div class="btns">${edit}<button class="btn btn--ink adm-accept" type="button" data-id="${item.id}"${update ? ` data-apply="${fix ? "done" : "1"}"` : ""}>${label}</button></div></div></section>`,
  };
}

/* ---------- Feedback triage (/admin/feedback): bugs, features and suggestions from the pop-up and /beta-form.
   Reporter text, emails and context are team only; the public board shows only the moderated public title and note. */
const FB_INTENTS = [
  ["all", "All"],
  ["bug", "Bug"],
  ["feature", "Feature"],
  ["suggestion", "Suggestion"],
];
const FB_STATUSES = [
  ["new", "New"],
  ["open", "Open"],
  ["in_progress", "In progress"],
  ["complete", "Complete"],
  ["closed", "Closed"],
  ["wont_fix", "Won't fix"],
];
const FB_SEVERITIES = [
  ["critical", "Critical"],
  ["high", "High"],
  ["medium", "Medium"],
  ["low", "Low"],
];
const FB_AUDIENCES = [
  ["all", "All"],
  ["tester", "Tester"],
  ["public", "Public"],
  ["admin", "Admin"],
];
const FB_VISIBILITY = [
  ["all", "All"],
  ["published", "Published"],
  ["unpublished", "Unpublished"],
];
const FB_SOURCES = {
  popup: "Pop-up",
  map: "Map",
  listing: "Listing",
  "zero-results": "Zero results",
  error: "Error",
  form: "Form",
};
const FB_DEVICE = {
  vw: "Viewport width",
  vh: "Viewport height",
  dpr: "Pixel ratio",
  scheme: "Color scheme",
  themeSet: "Theme chosen",
  reducedMotion: "Reduced motion",
  contrast: "Contrast",
  forcedColors: "Forced colors",
  pointer: "Pointer",
  hover: "Hover",
  orientation: "Orientation",
  lang: "Language",
  os: "System",
  browser: "Browser",
  online: "Online",
};
const pick = (list, v) => (list.some(([k]) => k === v) ? v : "all");
const labelOf = (list, v) => (list.find(([k]) => k === v) || [, title(String(v || ""))])[1];
const fbCode = (item) => item.ticket_code || item.id;
const fbWhen = (iso) => {
  if (!iso) return "";
  const d = new Date(iso);
  return Number.isNaN(d.getTime())
    ? String(iso)
    : d.toLocaleString("en-US", {
        month: "short",
        day: "numeric",
        year: "numeric",
        hour: "numeric",
        minute: "2-digit",
      });
};
const fbBytes = (n) => {
  const b = Number(n) || 0;
  return b >= 1024 * 1024
    ? `${(b / 1024 / 1024).toFixed(1)} MB`
    : `${Math.max(1, Math.round(b / 1024))} KB`;
};
/** Only https links reach an href: reporter video links and the ClickUp link. */
export function safeLink(value) {
  try {
    const u = new URL(String(value || ""));
    return u.protocol === "https:" ? u.toString() : "";
  } catch {
    return "";
  }
}
/** ClickUp task link for a stored id (the server returns clickup_url; this mirrors its rule). */
export function clickupLink(item = {}) {
  const fromServer = safeLink(item.clickup_url);
  if (fromServer && /^https:\/\/app\.clickup\.com\/t\//.test(fromServer))
    return fromServer;
  const id = String(item.clickup_task_id || "").replace(/^#/, "");
  return /^[A-Za-z0-9][A-Za-z0-9_-]{0,59}$/.test(id)
    ? `https://app.clickup.com/t/${encodeURIComponent(id)}`
    : "";
}

/** The filters from a query string ("?intent=bug&status=new&audience=tester&visibility=published"). */
export function feedbackFilters(search = "") {
  const q = new URLSearchParams(search);
  return {
    intent: pick(FB_INTENTS, q.get("intent")),
    status: pick([["all"], ...FB_STATUSES], q.get("status")),
    audience: pick(FB_AUDIENCES, q.get("audience") || q.get("reporter_kind")),
    visibility: pick(FB_VISIBILITY, q.get("visibility")),
  };
}
/** The page's own query (shareable) and the API's query for the same filters. */
export function feedbackQuery(filters, forApi = false) {
  const q = new URLSearchParams();
  if (filters.intent !== "all") q.set("intent", filters.intent);
  if (filters.status !== "all") q.set("status", filters.status);
  if (filters.audience !== "all")
    q.set(forApi ? "reporter_kind" : "audience", filters.audience);
  if (filters.visibility !== "all")
    forApi
      ? q.set("published", filters.visibility === "published" ? "1" : "0")
      : q.set("visibility", filters.visibility);
  const s = q.toString();
  return s ? `?${s}` : "";
}

const badge = (cls, text) =>
  `<span class="adm-badge adm-badge--${esc(cls)}">${esc(text)}</span>`;
/** Intent, status, severity, reporter and published badges for one item. */
export function feedbackBadges(item = {}) {
  const intent = item.intent || (item.item_type === "bug" ? "bug" : "suggestion");
  const kind = item.reporter_kind || "tester";
  return [
    badge(`intent-${intent}`, labelOf(FB_INTENTS, intent)),
    badge(`status-${item.status || "new"}`, labelOf(FB_STATUSES, item.status || "new")),
    badge(`sev-${item.severity || "medium"}`, `${labelOf(FB_SEVERITIES, item.severity || "medium")} severity`),
    badge(`who-${kind}`, labelOf(FB_AUDIENCES, kind)),
    item.planned_at ? badge("planned", "Planned") : "",
    Number(item.is_public) ? badge("public", "Published") : "",
  ].join("");
}
function feedbackCard(item) {
  const meta = [
    FB_SOURCES[item.source] || "",
    fbWhen(item.created_at),
    item.reported_by_name || item.reported_by_email || "",
    Number(item.attachment_count) ? `${Number(item.attachment_count)} screenshot${Number(item.attachment_count) === 1 ? "" : "s"}` : "",
  ].filter(Boolean);
  return `<a class="adm-fb" href="/admin/feedback/${esc(encodeURIComponent(fbCode(item)))}" data-fb-id="${esc(item.id)}"><span class="adm-fb-top"><b class="adm-fb-code">${esc(item.ticket_code || "")}</b><span class="adm-badges">${feedbackBadges(item)}</span></span><span class="adm-fb-title">${esc(item.title || "(no title)")}</span>${Number(item.is_public) && item.public_title ? `<small class="adm-fb-pub">Public: ${esc(item.public_title)}</small>` : ""}<small>${esc(meta.join(" · "))}</small></a>`;
}
export function feedbackItems(items = []) {
  return items.length
    ? items.map(feedbackCard).join("")
    : `<p class="adm-fb-empty">No feedback matches these filters.</p>`;
}
const fbSelect = (name, label, list, current) =>
  `<div class="field"><label for="fb-${name}">${esc(label)}</label><select id="fb-${name}" name="${name}">${list.map(([v, t]) => `<option value="${esc(v)}"${v === current ? " selected" : ""}>${esc(t)}</option>`).join("")}</select></div>`;
export function feedbackSummary(counts = {}, shown = null) {
  const n = (k) => Number(counts[k]) || 0;
  const parts = [`${n("total")} total`, `${n("new")} new`, `${n("open")} open`, `${n("in_progress")} in progress`, `${n("published")} published`];
  return `${shown == null ? "" : `Showing ${shown}. `}${parts.join(" · ")}.`;
}
function feedbackList(items, counts, filters) {
  return {
    title: site("Feedback · Admin"),
    description: PAGES.admin.description,
    railActive: "",
    html: `<section class="adm adm-fbpage"><a class="adm-back" href="/admin">${A.icon("arrow-left", 20)}<span>Admin dashboard</span></a><div class="adm-head"><h1 tabindex="-1">Feedback</h1><p data-fb-summary>${esc(feedbackSummary(counts, items.length))}</p></div><form class="adm-card adm-fb-filters" data-fb-filters novalidate>${fbSelect("intent", "Intent", FB_INTENTS, filters.intent)}${fbSelect("status", "Status", [["all", "All"], ...FB_STATUSES], filters.status)}${fbSelect("audience", "Audience", FB_AUDIENCES, filters.audience)}${fbSelect("visibility", "Visibility", FB_VISIBILITY, filters.visibility)}<p class="adm-status" role="status" data-fb-filter-status></p></form><div class="adm-list adm-fb-list" data-fb-list aria-live="polite">${feedbackItems(items)}</div></section>`,
  };
}

/** Parse context_json without trusting it: null when it is missing or broken. */
export function parseContext(raw) {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) return raw;
  try {
    const v = JSON.parse(String(raw || ""));
    return v && typeof v === "object" && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}
const ctxTimeText = (t) => {
  if (t == null || t === "") return "";
  const d = new Date(typeof t === "number" ? t : String(t));
  return Number.isNaN(d.getTime())
    ? String(t)
    : d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", second: "2-digit" });
};
const ctxRows = (pairs) =>
  pairs.length
    ? `<dl class="adm-details adm-ctx-dl">${pairs.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join("")}</dl>`
    : "";
/** The context viewer: route and query, device, breadcrumbs in order, recent errors, failed API calls, raw JSON. */
export function contextViewer(raw) {
  const ctx = parseContext(raw);
  if (!ctx)
    return `<details class="adm-card adm-ctx"><summary>Context</summary><p class="adm-act-none">${raw ? "The context could not be read." : "No context was sent with this report."}</p></details>`;
  const sections = [];
  const route = ctx.route && typeof ctx.route === "object" ? ctx.route : null;
  if (route) {
    const query =
      route.query && typeof route.query === "object"
        ? Object.entries(route.query).map(([k, v]) => [`Query: ${k}`, Array.isArray(v) ? v.join(", ") : String(v)])
        : [];
    sections.push(
      `<h3>Route</h3>${ctxRows([
        ...(route.path ? [["Path", route.path]] : []),
        ...(route.view ? [["View", route.view]] : []),
        ...(route.tpl ? [["Template", route.tpl]] : []),
        ...query,
      ])}`,
    );
  }
  if (ctx.listing && typeof ctx.listing === "object")
    sections.push(
      `<h3>Listing</h3>${ctxRows([
        ...(ctx.listing.name ? [["Name", ctx.listing.name]] : []),
        ...(ctx.listing.id ? [["ID", ctx.listing.id]] : []),
      ])}`,
    );
  if (ctx.device && typeof ctx.device === "object") {
    const rows = Object.entries(ctx.device).map(([k, v]) => [
      FB_DEVICE[k] || title(k),
      typeof v === "boolean" ? (v ? "Yes" : "No") : String(v),
    ]);
    sections.push(`<h3>Device</h3>${ctxRows(rows)}`);
  }
  const list = (v) => (Array.isArray(v) ? v.filter((x) => x && typeof x === "object") : []);
  const crumbs = list(ctx.crumbs);
  if (crumbs.length)
    sections.push(
      `<h3>Breadcrumbs</h3><ol class="adm-timeline adm-ctx-crumbs">${crumbs.map((c) => `<li class="adm-act"><p class="adm-act-top">${c.t != null ? `<time>${esc(ctxTimeText(c.t))}</time>` : ""}<b>${esc(c.k)}</b></p>${c.v != null ? `<p class="adm-act-sum">${esc(c.v)}</p>` : ""}</li>`).join("")}</ol>`,
    );
  const errors = list(ctx.errors);
  if (errors.length)
    sections.push(
      `<h3>Recent errors</h3><ul class="adm-bullets adm-ctx-errors">${errors.map((e) => `<li>${e.t != null ? `<time>${esc(ctxTimeText(e.t))}</time> ` : ""}<code>${esc(e.msg)}</code>${e.src ? `<small> ${esc(e.src)}${e.line != null ? `:${esc(e.line)}${e.col != null ? `:${esc(e.col)}` : ""}` : ""}</small>` : ""}</li>`).join("")}</ul>`,
    );
  const apiCalls = list(ctx.api);
  if (apiCalls.length)
    sections.push(
      `<h3>Failed API calls</h3><ul class="adm-bullets adm-ctx-api">${apiCalls.map((a) => `<li>${a.t != null ? `<time>${esc(ctxTimeText(a.t))}</time> ` : ""}<code>${esc(a.path)}</code> <b>${esc(a.status ?? "")}</b>${a.ms != null ? `<small> ${esc(a.ms)} ms</small>` : ""}</li>`).join("")}</ul>`,
    );
  return `<details class="adm-card adm-ctx"><summary>Context</summary>${sections.join("") || `<p class="adm-act-none">Nothing in the context to show.</p>`}<details class="adm-ctx-raw"><summary>Raw JSON</summary><pre><code>${esc(JSON.stringify(ctx, null, 2))}</code></pre></details></details>`;
}

const textBlock = (label, value) =>
  value ? `<dt class="adm-wide">${esc(label)}</dt><dd class="adm-wide adm-fb-text">${esc(value)}</dd>` : "";
function feedbackHeader(item) {
  return `<div class="adm-head" data-fb-head><p class="eyebrow">${esc(item.ticket_code || "")}</p><h1 tabindex="-1">${esc(item.title || "(no title)")}</h1><p class="adm-badges">${feedbackBadges(item)}</p><p>Updated ${esc(fbWhen(item.updated_at))}${item.vote_count ? ` · ${Number(item.vote_count)} vote${Number(item.vote_count) === 1 ? "" : "s"}` : ""}</p></div>`;
}
/** Everything about the report (admin only: includes the reporter's name and email). */
export function feedbackReport(item) {
  const video = safeLink(item.video_url);
  const listing = item.listing_id
    ? `<a href="/organizations/${esc(encodeURIComponent(item.listing_id))}" target="_blank" rel="noopener">${esc(item.listing_name || item.listing_id)}</a>`
    : "";
  const reporter = [item.reported_by_name, item.reported_by_email].filter(Boolean);
  const attachments = Array.isArray(item.attachments) ? item.attachments : [];
  const files = attachments.length
    ? `<ul class="adm-bullets">${attachments.map((a) => `<li>${esc(a.original_file_name || a.file_name)} <small>${esc([a.file_type, fbBytes(a.file_size_bytes), fbWhen(a.uploaded_at)].filter(Boolean).join(" · "))}</small></li>`).join("")}</ul><small>Screenshots are emailed to the intake inbox, not stored here.</small>`
    : "";
  return `<div class="adm-card adm-fb-report"><dl class="adm-details">${[
    ["Reporter", reporter.join(" · ") || "Anonymous"],
    ["Source", FB_SOURCES[item.source] || item.source || "Form"],
    ["Component", title(String(item.component || "other"))],
    ["Build", item.build_id || item.release_version || ""],
    ["Environment", item.environment || ""],
    ["Device", item.browser_device || ""],
    ["Created", fbWhen(item.created_at)],
    ["Updated", fbWhen(item.updated_at)],
  ]
    .filter(([, v]) => v)
    .map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`)
    .join("")}${item.page_url ? `<dt>Page</dt><dd><code>${esc(item.page_url)}</code></dd>` : ""}${listing ? `<dt>Listing</dt><dd>${listing}</dd>` : ""}<dt>Screenshots</dt><dd>${Number(item.attachment_count) || attachments.length || "None"}${files}</dd>${textBlock("Title", item.title)}${textBlock("Description", item.description)}${textBlock("Steps to reproduce", item.reproduction_steps)}${textBlock("Expected", item.expected_result)}${textBlock("What happened", item.actual_result)}${video ? `<dt>Video</dt><dd><a href="${esc(video)}" target="_blank" rel="noopener noreferrer">${esc(video)}</a></dd>` : item.video_url ? `<dt>Video</dt><dd>Link hidden (not https)</dd>` : ""}</dl></div>`;
}
const fbOptions = (list, current) =>
  list.map(([v, t]) => `<option value="${esc(v)}"${v === current ? " selected" : ""}>${esc(t)}</option>`).join("");
const fbClickup = (item) => {
  const link = clickupLink(item);
  return link
    ? `<a href="${esc(link)}" target="_blank" rel="noopener noreferrer">${A.icon("external-link", 16)}<span>Open in ClickUp</span></a>`
    : "";
};
/** Triage and publish form (PATCH /api/admin-data/feedback/:id). */
export function triageForm(item) {
  const toggle = (name, label, on) =>
    `<label class="adm-toggle"><span>${esc(label)}</span><input name="${name}" type="checkbox" role="switch" value="1"${on ? " checked" : ""}><span class="dl-switch" aria-hidden="true"></span></label>`;
  return `<form class="adm-card adm-fb-triage" data-fb-triage data-id="${esc(item.id)}" novalidate><h2>Triage</h2><div class="adm-fb-row"><div class="field"><label for="fb-t-status">Status</label><select id="fb-t-status" name="status">${fbOptions(FB_STATUSES, item.status || "new")}</select></div><div class="field"><label for="fb-t-severity">Severity</label><select id="fb-t-severity" name="severity">${fbOptions(FB_SEVERITIES, item.severity || "medium")}</select></div></div>${toggle("planned", "Planned", !!item.planned_at)}<h2>Public board</h2><p class="adm-act-lead">Only the public title and note are shown to the community. Reporter text, names and emails never are.</p>${toggle("is_public", "Publish to public board", Number(item.is_public) === 1)}<div class="field"><label for="fb-t-ptitle">Public title</label><input id="fb-t-ptitle" name="public_title" maxlength="140" value="${esc(item.public_title || "")}" aria-describedby="fb-t-ptitle-err"><p class="adm-field-error" id="fb-t-ptitle-err" data-fb-title-error hidden>Add a public title before publishing this item.</p></div><div class="field"><label for="fb-t-pnote">Public note</label><textarea id="fb-t-pnote" name="public_note" rows="3" maxlength="1000">${esc(item.public_note || "")}</textarea></div><div class="adm-fb-row"><div class="field"><label for="fb-t-fix">Fix version</label><input id="fb-t-fix" name="fix_version" maxlength="60" value="${esc(item.fix_version || "")}"></div><div class="field"><label for="fb-t-clickup">ClickUp task ID</label><input id="fb-t-clickup" name="clickup_task_id" maxlength="200" value="${esc(item.clickup_task_id || "")}" aria-describedby="fb-t-clickup-link"><p class="adm-fb-clickup" id="fb-t-clickup-link" data-fb-clickup>${fbClickup(item)}</p></div></div><h2>Internal</h2><div class="field"><label for="fb-t-root">Root cause</label><textarea id="fb-t-root" name="root_cause" rows="3" maxlength="2000">${esc(item.root_cause || "")}</textarea></div><div class="field"><label for="fb-t-res">Resolution</label><textarea id="fb-t-res" name="resolution" rows="3" maxlength="2000">${esc(item.resolution || "")}</textarea></div><p class="adm-status" role="status" data-fb-save-status></p><div class="adm-actions"><button class="btn btn--ink" type="submit">Save triage</button></div></form>`;
}
let fbListSearch = "";
function feedbackDetail(item) {
  return {
    title: site(`${item.ticket_code || "Feedback"} · Admin`),
    description: PAGES.admin.description,
    railActive: "",
    html: `<section class="adm adm-fbpage"><a class="adm-back" href="/admin/feedback${esc(fbListSearch)}">${A.icon("arrow-left", 20)}<span>Feedback</span></a>${feedbackHeader(item)}${feedbackReport(item)}${contextViewer(item.context_json)}${triageForm(item)}</section>`,
  };
}
/** The triage form's body: every field, checkboxes as true or false. */
export function triagePayload(form) {
  const v = (name) => String(form.elements[name]?.value ?? "");
  return {
    status: v("status"),
    severity: v("severity"),
    planned: !!form.elements.planned?.checked,
    is_public: !!form.elements.is_public?.checked,
    public_title: v("public_title").trim(),
    public_note: v("public_note"),
    fix_version: v("fix_version"),
    clickup_task_id: v("clickup_task_id").trim(),
    root_cause: v("root_cause"),
    resolution: v("resolution"),
  };
}
function mountFeedback(root) {
  const offs = [];
  const filters = root.querySelector("[data-fb-filters]");
  if (filters) {
    let seq = 0;
    const change = async () => {
      const f = feedbackFilters(new URLSearchParams(new FormData(filters)).toString());
      const status = filters.querySelector("[data-fb-filter-status]");
      const n = ++seq;
      status.textContent = "Loading…";
      const { result, body } = await api(`/api/admin-data/feedback${feedbackQuery(f, true)}`).catch(() => ({ result: {}, body: {} }));
      if (n !== seq) return;
      if (!result.ok || !body.ok) {
        status.textContent = body.error || "We couldn't load feedback.";
        return;
      }
      fbListSearch = feedbackQuery(f);
      history.replaceState(history.state, "", `/admin/feedback${fbListSearch}`);
      root.querySelector("[data-fb-list]").innerHTML = feedbackItems(body.items || []);
      root.querySelector("[data-fb-summary]").textContent = feedbackSummary(body.counts, (body.items || []).length);
      status.textContent = "";
    };
    const submit = (event) => event.preventDefault();
    filters.addEventListener("change", change);
    filters.addEventListener("submit", submit);
    offs.push(() => {
      filters.removeEventListener("change", change);
      filters.removeEventListener("submit", submit);
    });
  }
  const form = root.querySelector("[data-fb-triage]");
  if (form) {
    const titleError = form.querySelector("[data-fb-title-error]");
    const titleInput = form.elements.public_title;
    const showTitleError = (on) => {
      titleError.hidden = !on;
      if (on) titleInput.setAttribute("aria-invalid", "true");
      else titleInput.removeAttribute("aria-invalid");
    };
    const submit = async (event) => {
      event.preventDefault();
      const status = form.querySelector("[data-fb-save-status]");
      const data = triagePayload(form);
      if (data.is_public && !data.public_title) {
        showTitleError(true);
        status.textContent = "Add a public title before publishing this item.";
        titleInput.focus();
        return;
      }
      showTitleError(false);
      status.textContent = "Saving triage…";
      const { result, body } = await api(`/api/admin-data/feedback/${encodeURIComponent(form.dataset.id)}`, {
        method: "PATCH",
        body: JSON.stringify(data),
      }).catch(() => ({ result: {}, body: {} }));
      if (!result.ok || !body.ok) {
        if (body.code === "public-title-required") {
          showTitleError(true);
          titleInput.focus();
        }
        status.textContent = body.error || "We couldn't save this triage.";
        return;
      }
      const item = body.item;
      const head = root.querySelector("[data-fb-head]");
      if (head) head.outerHTML = feedbackHeader(item);
      form.querySelector("[data-fb-clickup]").innerHTML = fbClickup(item);
      form.elements.clickup_task_id.value = item.clickup_task_id || "";
      form.elements.public_title.value = item.public_title || "";
      form.elements.planned.checked = !!item.planned_at;
      form.elements.is_public.checked = Number(item.is_public) === 1;
      status.textContent = "Triage saved.";
    };
    const clear = () => titleError.hidden || showTitleError(false);
    form.addEventListener("submit", submit);
    titleInput.addEventListener("input", clear);
    offs.push(() => {
      form.removeEventListener("submit", submit);
      titleInput.removeEventListener("input", clear);
    });
  }
  return () => offs.forEach((off) => off());
}

export async function render(ctx) {
  const path = location.pathname.replace(/\/+$/, "");
  const session = await api("/api/admin-auth/session");
  if (!session.result.ok) return login();
  if (path === "/admin/beta-testers") {
    const result = await api("/api/admin-data/beta-testers");
    return result.result.ok
      ? betaTesters(result.body.items || [])
      : home(session.body.email);
  }
  if (path === "/admin/feedback") {
    const filters = feedbackFilters(location.search);
    fbListSearch = feedbackQuery(filters);
    const result = await api(`/api/admin-data/feedback${feedbackQuery(filters, true)}`);
    return result.result.ok
      ? feedbackList(result.body.items || [], result.body.counts || {}, filters)
      : home(session.body.email);
  }
  const fbItem = path.match(/^\/admin\/feedback\/([A-Za-z0-9-]{4,80})$/);
  if (fbItem) {
    const result = await api(`/api/admin-data/feedback/${encodeURIComponent(fbItem[1])}`);
    if (result.result.ok && result.body.item) return feedbackDetail(result.body.item);
    const back = await api(`/api/admin-data/feedback${feedbackQuery(feedbackFilters(fbListSearch), true)}`);
    return back.result.ok
      ? feedbackList(back.body.items || [], back.body.counts || {}, feedbackFilters(fbListSearch))
      : home(session.body.email);
  }
  if (path === "/admin") {
    const results = await Promise.all([
      api("/api/admin-data/queue"),
      ...KINDS.map((kind) => api(`/api/admin-data/${kind}?limit=1`)),
      api("/api/admin-data/feedback?summary=1"),
    ]);
    const fbSummary = results[KINDS.length + 1];
    const queueCount = results[0].result.ok
      ? (results[0].body.items || []).length
      : 0;
    const totals = Object.fromEntries(
      KINDS.map((kind, index) => [
        kind,
        results[index + 1].result.ok ? results[index + 1].body.total : 0,
      ]),
    );
    return home(
      session.body.email,
      queueCount,
      totals,
      fbSummary.result.ok ? fbSummary.body.counts || null : null,
    );
  }
  const queued = path.match(/^\/admin\/queue(?:\/(\d+))?$/);
  if (queued) {
    const result = await api(
      `/api/admin-data/queue${queued[1] ? `/${queued[1]}` : ""}`,
    );
    return result.result.ok
      ? queued[1]
        ? queueItem(result.body.item)
        : queue(result.body.items)
      : home(session.body.email);
  }
  const match = path.match(
    /^\/admin\/(organizations|programs|events|grants|blog)(?:\/([0-9a-z_-]{1,80}))?$/i,
  );
  if (!match) return home(session.body.email);
  const kind = match[1].toLowerCase(),
    id = match[2];
  if (!id) {
    const q = new URLSearchParams(location.search).get("q") || "";
    const result = await api(`/api/admin-data/${kind}?limit=5000`);
    return result.result.ok
      ? list(kind, result.body, q)
      : home(session.body.email);
  }
  if (id === "new") return edit(kind, {}, true);
  const result = await api(`/api/admin-data/${kind}/${id}`);
  if (!result.result.ok) return list(kind, { total: 0, items: [] }, "");
  if (kind !== "organizations") return edit(kind, result.body.item);
  const log = await api(
    `/api/admin-data/organizations/${encodeURIComponent(id)}/activity`,
  );
  return edit(kind, result.body.item, false, {
    items: log.result.ok ? log.body.items || [] : [],
  });
}
function mountListSearch(root) {
  const form = root.querySelector("[data-admin-search]");
  if (!form) return () => {};
  const input = form.elements.q;
  const rows = [...root.querySelectorAll("[data-admin-searchable]")];
  const empty = root.querySelector("[data-admin-empty]");
  const filter = () => {
    const query = String(input.value || "")
      .trim()
      .toLowerCase();
    let shown = 0;
    rows.forEach((row) => {
      const match = !query || String(row.dataset.search || "").includes(query);
      row.hidden = !match;
      if (match) shown++;
    });
    if (empty) empty.hidden = shown > 0;
  };
  const submit = (event) => {
    event.preventDefault();
    filter();
  };
  form.addEventListener("submit", submit);
  input.addEventListener("input", filter);
  filter();
  return () => {
    form.removeEventListener("submit", submit);
    input.removeEventListener("input", filter);
  };
}

function mountNote(root) {
  const form = root.querySelector(".adm-note");
  if (!form) return () => {};
  const submit = async (event) => {
    event.preventDefault();
    const status = form.querySelector(".adm-note-status"),
      text = form.elements.note;
    if (!text.value.trim()) {
      status.textContent = "Write the note first.";
      text.focus();
      return;
    }
    status.textContent = "Adding your note…";
    const { result, body } = await api(
      `/api/admin-data/organizations/${encodeURIComponent(form.dataset.id)}/activity`,
      { method: "POST", body: JSON.stringify({ note: text.value }) },
    );
    if (!result.ok || !body.ok) {
      status.textContent = body.error || "We couldn't add that note.";
      return;
    }
    root.querySelector(".adm-act-list").innerHTML = activityItems(
      body.items || [],
    );
    text.value = "";
    status.textContent = "Note added.";
  };
  form.addEventListener("submit", submit);
  return () => form.removeEventListener("submit", submit);
}
/** "Apply all that are still right": accept each one in turn, saying how far it got. */
function mountApplyAll(root) {
  const button = root.querySelector(".adm-apply-all");
  if (!button) return () => {};
  const run = async () => {
    const ids = String(button.dataset.ids || "")
      .split(",")
      .filter(Boolean);
    const status = root.querySelector(".adm-all-status");
    button.disabled = true;
    let done = 0,
      failed = 0;
    for (const [n, id] of ids.entries()) {
      status.textContent = `Applying ${n + 1} of ${ids.length}…`;
      const { result, body } = await api(
        `/api/admin-data/queue/${encodeURIComponent(id)}`,
        { method: "POST", body: JSON.stringify({ action: "accept" }) },
      ).catch(() => ({ result: {}, body: {} }));
      if (result.ok && body.ok) {
        done++;
        const row = root.querySelector(
          `.adm-list a[href="/admin/queue/${id}"]`,
        );
        if (row) row.remove();
      } else failed++;
    }
    // Applied ones leave the list; anything that failed stays, to open one by one.
    status.textContent = `Applied ${done} of ${ids.length}.${failed ? ` ${failed === 1 ? "One" : failed} couldn't be applied; open ${failed === 1 ? "it" : "them"} below.` : ""}`;
    if (!failed) button.hidden = true;
    else button.disabled = false;
    const left = root.querySelectorAll(".adm-list a").length,
      head = root.querySelector(".adm-head p");
    if (head)
      head.textContent = left
        ? `${left} submissions need review.`
        : "No submissions need review.";
  };
  button.addEventListener("click", run);
  return () => button.removeEventListener("click", run);
}
function formDataWithSports(form) {
  const data = Object.fromEntries(new FormData(form));
  const keys = [...form.querySelectorAll("[data-sports-list] select")]
    .map((select) => select.value)
    .filter(Boolean);
  data.sports_json = JSON.stringify([...new Set(keys)]);
  data.sport_key = keys[0] || "";
  data.sport = keys[0] ? A.sportName(keys[0]) : "";
  delete data.sports;
  return data;
}

function bindSportControls(root) {
  const options = root.querySelector("[data-sports-list] select")?.innerHTML;
  if (!options) return () => {};
  const change = (event) => {
    const add = event.target.closest("[data-sport-add]");
    const remove = event.target.closest("[data-sport-remove]");
    if (!add && !remove) return;
    const list = (add || remove)
      .closest(".adm-sports")
      .querySelector("[data-sports-list]");
    if (add)
      list.insertAdjacentHTML(
        "beforeend",
        `<div class="adm-sport-row" data-sport-row><select name="sports">${options}</select><button class="adm-sport-remove" type="button" data-sport-remove aria-label="Remove sport">${A.icon("x", 18)}</button></div>`,
      );
    else {
      const row = remove.closest("[data-sport-row]");
      if (list.querySelectorAll("[data-sport-row]").length === 1)
        row.querySelector("select").value = "";
      else row.remove();
    }
  };
  root.addEventListener("click", change);
  return () => root.removeEventListener("click", change);
}

function mountBetaTesters(root) {
  const form = root.querySelector(".adm-beta-form");
  if (!form) return () => {};
  const update = async (email, enabled) => {
    const status = form.querySelector(".adm-status");
    status.textContent = "Saving...";
    const { result, body } = await api("/api/admin-data/beta-testers", {
      method: "POST",
      body: JSON.stringify({ email, enabled }),
    });
    if (!result.ok || !body.ok) {
      status.textContent = body.error || "We could not save this beta tester.";
      return;
    }
    A.nav("/admin/beta-testers");
  };
  const submit = (event) => {
    event.preventDefault();
    if (!form.reportValidity()) return;
    update(form.elements.email.value, true);
  };
  const click = (event) => {
    const button = event.target.closest(".adm-beta-toggle");
    if (button) update(button.dataset.email, button.dataset.enabled === "1");
  };
  form.addEventListener("submit", submit);
  root.addEventListener("click", click);
  return () => {
    form.removeEventListener("submit", submit);
    root.removeEventListener("click", click);
  };
}

function mountBlogTools(root) {
  const form = root.querySelector('[data-kind="blog"]');
  if (!form) return () => {};
  const title = form.elements.title;
  const slug = form.elements.slug;
  const file = form.elements.thumbnail_file;
  const data = form.elements.thumbnail_data_url;
  const image = form.querySelector(".adm-thumb");
  const uploadLabel = form.querySelector("[data-upload-label]");
  const remove = form.querySelector("[data-remove-thumbnail]");
  const content = form.elements.content_markdown;
  const onTitle = () => {
    if (!slug.dataset.edited)
      slug.value = String(title.value || "")
        .toLowerCase()
        .trim()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "");
  };
  const onSlug = () => {
    slug.dataset.edited = "1";
  };
  const onFile = () => {
    const picked = file.files[0];
    if (!picked) return;
    const reader = new FileReader();
    reader.onload = () => {
      data.value = String(reader.result || "");
      image.src = data.value;
      image.hidden = false;
      uploadLabel.textContent = "Replace image";
      remove.hidden = false;
    };
    reader.readAsDataURL(picked);
  };
  const onTool = (event) => {
    if (event.target.closest("[data-remove-thumbnail]")) {
      data.value = "";
      file.value = "";
      image.removeAttribute("src");
      image.hidden = true;
      uploadLabel.textContent = "Choose image";
      remove.hidden = true;
      return;
    }
    const button = event.target.closest("[data-md]");
    if (!button) return;
    const prefix = button.dataset.md;
    const start = content.selectionStart;
    const end = content.selectionEnd;
    const selected = content.value.slice(start, end) || "text";
    content.setRangeText(
      prefix + selected + (prefix === "**" || prefix === "*" ? prefix : ""),
      start,
      end,
      "end",
    );
    content.focus();
  };
  title.addEventListener("input", onTitle);
  slug.addEventListener("input", onSlug);
  file.addEventListener("change", onFile);
  root.addEventListener("click", onTool);
  return () => {
    title.removeEventListener("input", onTitle);
    slug.removeEventListener("input", onSlug);
    file.removeEventListener("change", onFile);
    root.removeEventListener("click", onTool);
  };
}
function mountSignout(root) {
  const buttons = [
    [".adm-signout", "/api/admin-auth/signout"],
    [".adm-signout-everywhere", "/api/admin-auth/signout-everywhere"],
  ]
    .map(([selector, endpoint]) => [root.querySelector(selector), endpoint])
    .filter(([button]) => button);
  // Both wait for the one that was pressed, so signing out here can't end the
  // session that signing out everywhere needs.
  const busy = (on) => buttons.forEach(([button]) => (button.disabled = on));
  const offs = buttons.map(([button, endpoint]) => {
    const leave = async () => {
      const status = root.querySelector(".adm-status");
      const say = (text) => status && (status.textContent = text);
      busy(true);
      say("Signing out…");
      let error = "We couldn't sign you out. Please try again.";
      try {
        const { result, body } = await api(endpoint, { method: "POST" });
        if (result.ok && body.ok)
          return A.nav("/admin", { replace: true, force: true });
        error = body.error || error;
      } catch {
        // Offline or no answer: say so below.
      }
      say(error);
      busy(false);
    };
    button.addEventListener("click", leave);
    return () => button.removeEventListener("click", leave);
  });
  return () => offs.forEach((off) => off());
}
export function mount(root) {
  const offFeedback = mountFeedback(root);
  const offBeta = mountBetaTesters(root);
  const offBlog = mountBlogTools(root);
  const offSearch = mountListSearch(root);
  const offNote = mountNote(root);
  const offSignout = mountSignout(root);
  const accept = root.querySelector(".adm-accept");
  if (accept)
    accept.addEventListener("click", async () => {
      const status = root.querySelector(".adm-status");
      status.textContent =
        accept.dataset.apply === "done"
          ? "Closing it…"
          : accept.dataset.apply
            ? "Applying…"
            : "Accepting submission…";
      const { result, body } = await api(
        `/api/admin-data/queue/${accept.dataset.id}`,
        { method: "POST", body: JSON.stringify({ action: "accept" }) },
      );
      if (!result.ok || !body.ok) {
        status.textContent =
          body.error || "We couldn't accept this submission.";
        return;
      }
      A.nav("/admin/queue", { replace: true });
    });
  const offAll = mountApplyAll(root);
  const loginForm = root.querySelector(".adm-login");
  if (loginForm) {
    A.warmTurnstile(loginForm);
    const submit = async (event) => {
      event.preventDefault();
      const input = loginForm.elements.email,
        button = loginForm.querySelector("button[type=submit]"),
        status = root.querySelector(".adm-status");
      if (!input.checkValidity()) return input.reportValidity();
      status.textContent = "Sending your sign-in link…";
      button.disabled = true;
      try {
        const cf_token = await A.signInToken(loginForm, status);
        const { result, body } = await api("/api/admin-auth/request-link", {
          method: "POST",
          body: JSON.stringify({ email: input.value, cf_token }),
        });
        status.textContent =
          result.ok && body.ok
            ? "Check your email for a one-time sign-in link."
            : body.error || "We couldn't send a sign-in link.";
      } catch (err) {
        status.textContent = A.signInProblem(err);
      } finally {
        button.disabled = false;
      }
    };
    loginForm.addEventListener("submit", submit);
    return () => {
      offFeedback();
      offBeta();
      offBlog();
      offSearch();
      loginForm.removeEventListener("submit", submit);
      offSignout();
    };
  }
  const form = root.querySelector(".adm-form");
  if (form) {
    const sportControls = bindSportControls(root);
    const submit = async (event) => {
      event.preventDefault();
      const required = form.querySelector("[required]");
      if (required && !required.checkValidity())
        return required.reportValidity();
      const data = formDataWithSports(form);
      for (const key of BOOL[form.dataset.kind])
        data[key] = form.elements[key].checked ? 1 : 0;
      for (const key of DATETIME)
        if (form.elements[key])
          data[key] = fromDateTimeLocal(
            form.elements[key].value,
            form.elements[key].dataset.utc,
          );
      const status = form.querySelector(".adm-status"),
        id = form.dataset.id;
      status.textContent = "Saving changes…";
      const { result, body } = await api(
        `/api/admin-data/${form.dataset.kind}${id ? `/${id}` : ""}`,
        { method: id ? "PATCH" : "POST", body: JSON.stringify(data) },
      );
      if (!result.ok || !body.ok)
        return (status.textContent =
          body.error || "We couldn't save this item.");
      if (form.dataset.kind === "blog" && id) {
        status.textContent = "Changes saved.";
        return;
      }
      A.nav(`/admin/${form.dataset.kind}/${body.item.id}`, { replace: true });
    };
    form.addEventListener("submit", submit);
    return () => {
      offFeedback();
      offBeta();
      offBlog();
      offSearch();
      sportControls();
      form.removeEventListener("submit", submit);
      offNote();
      offSignout();
    };
  }
  return () => {
    offFeedback();
    offBeta();
    offBlog();
    offSearch();
    offAll();
    offSignout();
  };
}
