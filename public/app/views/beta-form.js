/* Community feedback (/feedback, also /beta-form) and one ticket's status (/feedback/:code).

   The board shows only what the team published (public_title / public_note, never a reporter's
   own words), with a "Me too" button on each item. The launch switch is /api/config's prelaunch:
   during the beta the Submit tab comes first with beta words; once the site is public the page
   opens on the Community board with evergreen words and a Send feedback button that opens the
   feedback sheet (the Submit tab stays as the no-JS and old-link fallback).

   /feedback/:code shows where a ticket stands. An unpublished ticket shows status, kind, area,
   dates and fix version only; a published one adds its public title and note, Me too, and
   "Email me when this ships". */

import * as A from "../app.js";
import { PAGES, site } from "../page-meta.js";

const APP_VERSION = "0.9.0-beta";
const MAX_FILES = 3;
const MAX_BYTES = 5 * 1024 * 1024;
const ALLOWED_MIME = new Set(["image/png", "image/jpeg", "image/webp"]);
const VOTED_KEY = "asnm.fb.voted";

const COMPONENTS = [
  ["search", "Search & location"],
  ["listings", "Organization or program listing"],
  ["map", "Map view"],
  ["events", "Events"],
  ["grants", "Grants"],
  ["forms", "Add / update forms"],
  ["account", "Saved items & account"],
  ["manage", "Organization dashboard"],
  ["other", "Something else"],
];
const COMP_LABELS = Object.fromEntries(COMPONENTS);

export const INTENT_LABELS = { bug: "Bug", feature: "Feature", suggestion: "Suggestion" };
// The public steps, in order. closed / wont_fix sit outside the timeline.
export const STEPS = [
  ["submitted", "Submitted"],
  ["under_review", "Under review"],
  ["planned", "Planned"],
  ["in_progress", "In progress"],
  ["shipped", "Shipped"],
];
export const STATUS_LABELS = {
  ...Object.fromEntries(STEPS),
  closed: "Closed",
  wont_fix: "Not planned",
};
export const FILTERS = [
  ["all", "All"],
  ["bug", "Bugs"],
  ["feature", "Features"],
  ["suggestion", "Suggestions"],
  ["shipped", "Shipped"],
];
// Words for the launch switch: during the beta, and once the site is public.
export const BOARD_COPY = {
  beta: {
    kicker: "Beta",
    heading: "Beta feedback",
    intro:
      "Spot a bug, a broken link, or an idea that would make Adaptive Sports Near Me easier to use? Send it here. The Community board shows what the team is working on.",
  },
  public: {
    kicker: "Community feedback · help build this directory",
    heading: "Community feedback",
    intro:
      "See what people have asked for, tap Me too on what matters to you, and send your own bug report or idea.",
  },
};

function deviceSummary() {
  const ua = typeof navigator !== "undefined" ? navigator.userAgent || "" : "";
  const w = typeof window !== "undefined" ? window.innerWidth : 0;
  const h = typeof window !== "undefined" ? window.innerHeight : 0;
  const os = /iPhone|iPad/i.test(ua)
    ? "iOS"
    : /Android/i.test(ua)
      ? "Android"
      : /Mac OS X/i.test(ua)
        ? "macOS"
        : /Windows/i.test(ua)
          ? "Windows"
          : "Other";
  const browser = /Edg\//i.test(ua)
    ? "Edge"
    : /Chrome\//i.test(ua)
      ? "Chrome"
      : /Safari\//i.test(ua)
        ? "Safari"
        : /Firefox\//i.test(ua)
          ? "Firefox"
          : "Browser";
  return `${os} · ${browser}${w && h ? ` · ${w}x${h}` : ""}`;
}

function safeLocalPath(raw) {
  const s = String(raw || "").trim();
  return s.startsWith("/") && !s.startsWith("//") ? s : "";
}

/** "ASNM-ABC123" from "asnm-abc123" or "ABC123"; "" when it is not a ticket code. */
export function ticketCode(raw) {
  const m = String(raw || "").trim().toUpperCase().match(/^(?:ASNM-)?([A-Z0-9]{4,10})$/);
  return m ? `ASNM-${m[1]}` : "";
}

function readVoted() {
  try {
    const v = JSON.parse(localStorage.getItem(VOTED_KEY) || "[]");
    return new Set(Array.isArray(v) ? v.slice(-200) : []);
  } catch (_) {
    return new Set();
  }
}
function rememberVote(code) {
  try {
    const v = readVoted();
    v.add(code);
    localStorage.setItem(VOTED_KEY, JSON.stringify([...v].slice(-200)));
  } catch (_) {}
}

/* ---------------- markup ---------------- */

function statusBadge(publicStatus) {
  const done = publicStatus === "shipped";
  return `<span class="bf-badge${done ? " bf-badge--done" : ""}">${A.esc(STATUS_LABELS[publicStatus] || "Submitted")}</span>`;
}
function intentBadge(intent) {
  return `<span class="bf-badge${intent === "bug" ? " bf-badge--bug" : ""}">${A.esc(INTENT_LABELS[intent] || "Suggestion")}</span>`;
}

export function voteButton(code, count, voted) {
  const n = Number(count || 0);
  return `<button type="button" class="bf-vote" data-bf-vote="${A.esc(code)}" aria-pressed="${voted ? "true" : "false"}"${voted ? " disabled" : ""}>${A.icon("thumbs-up", 18)}<span>Me too</span><span class="bf-vote-n" data-bf-vote-n aria-label="${n} ${n === 1 ? "person" : "people"}">${n}</span></button>`;
}

/** Filter the published list the way the pills say. */
export function filterItems(items, filter = "all") {
  if (filter === "shipped") return items.filter((i) => i.public_status === "shipped");
  if (INTENT_LABELS[filter]) return items.filter((i) => i.intent === filter);
  return items;
}

/** The Community board list: published items only, moderated words only. */
export function boardListHtml(items, filter = "all", voted = new Set()) {
  const published = (items || []).filter((i) => Number(i.is_public ?? 1) === 1 && i.public_title);
  const shown = filterItems(published, filter);
  if (!published.length)
    return `<div class="bf-empty"><p><strong>Nothing on the board yet.</strong></p><p>When the team reviews a report or idea and shares it here, you'll be able to follow it and tap Me too. Be the first to send one.</p></div>`;
  if (!shown.length)
    return `<div class="bf-empty">Nothing here yet for this filter. Try All.</div>`;
  return `<ul class="bf-list">${shown
    .map((item) => {
      const date = item.created_at ? A.shortDate(item.created_at) : "";
      const meta = [
        item.fix_version ? `Shipped in ${item.fix_version}` : "",
        date ? `Added ${date}` : "",
      ].filter(Boolean);
      const href = `/feedback/${encodeURIComponent(item.ticket_code)}`;
      return `<li class="bf-item">
        <div class="bf-item-top">${intentBadge(item.intent)}${statusBadge(item.public_status)}</div>
        <a class="bf-item-title" href="${href}">${A.esc(item.public_title)}</a>
        ${item.public_note ? `<p class="bf-item-note">${A.esc(item.public_note)}</p>` : ""}
        <div class="bf-item-foot"><span class="bf-item-meta">${A.esc(meta.join(" · "))}</span>${voteButton(item.ticket_code, item.vote_count, voted.has(item.ticket_code))}</div>
      </li>`;
    })
    .join("")}</ul>`;
}

/** The status timeline for one ticket. */
export function timelineHtml(publicStatus) {
  const off = publicStatus === "closed" || publicStatus === "wont_fix";
  const at = STEPS.findIndex(([k]) => k === publicStatus);
  const steps = STEPS.map(([k, label], i) => {
    const state = off ? "" : i < at ? " is-done" : i === at ? " is-now" : "";
    return `<li class="bf-step${state}"${!off && i === at ? ' aria-current="step"' : ""}><span class="bf-step-dot" aria-hidden="true"></span><span>${A.esc(label)}</span></li>`;
  }).join("");
  return `<ol class="bf-steps" aria-label="Status">${steps}</ol>${off ? `<p class="bf-note">${A.esc(STATUS_LABELS[publicStatus])}. This one isn't moving forward right now.</p>` : ""}`;
}

/** /feedback/:code. Unpublished: status fields only, never reporter text. */
export function ticketHtml(item, { voted = false, signedInEmail = "", prelaunch = false } = {}) {
  const pub = Number(item.is_public || 0) === 1;
  const dates = [
    ["Submitted", item.created_at],
    ["Last update", item.updated_at],
    ["Shipped", item.resolved_at],
  ]
    .filter(([, d]) => d)
    .map(([k, d]) => `<div><dt>${k}</dt><dd>${A.esc(A.shortDate(d))}</dd></div>`)
    .join("");
  const facts = `<dl class="bf-facts">
    <div><dt>Ticket</dt><dd>${A.esc(item.ticket_code)}</dd></div>
    <div><dt>Kind</dt><dd>${A.esc(INTENT_LABELS[item.intent] || "Suggestion")}</dd></div>
    <div><dt>Area</dt><dd>${A.esc(COMP_LABELS[item.component] || "Something else")}</dd></div>
    ${item.fix_version ? `<div><dt>Fix version</dt><dd>${A.esc(item.fix_version)}</dd></div>` : ""}
    ${dates}
  </dl>`;
  const watch = pub && item.public_status !== "shipped" ? watchFormHtml({ signedInEmail, prelaunch }) : "";
  return `<article class="bf-ticket-page" data-bf-ticket-page="${A.esc(item.ticket_code)}">
    <p class="bf-kicker"><a class="tlink" href="/feedback">${A.icon("arrow-left", 18)}<span>Community feedback</span></a></p>
    <h1 tabindex="-1">${pub ? A.esc(item.public_title) : `Ticket ${A.esc(item.ticket_code)}`}</h1>
    <div class="bf-item-top">${intentBadge(item.intent)}${statusBadge(item.public_status)}</div>
    ${pub && item.public_note ? `<p class="bf-intro">${A.esc(item.public_note)}</p>` : ""}
    ${pub ? "" : `<p class="bf-intro">Your report is with the team. This page shows where it stands; what you wrote stays private.</p>`}
    ${timelineHtml(item.public_status)}
    ${pub ? `<div class="bf-ticket-vote">${voteButton(item.ticket_code, item.vote_count, voted)}<span class="bf-hint">Tap Me too if this matters to you too.</span></div>` : ""}
    ${facts}
    ${watch}
    <form class="bf-vote-check" data-bf-vote-form hidden><div class="ts-box"></div></form>
  </article>`;
}

export function watchFormHtml({ signedInEmail = "", prelaunch = false } = {}) {
  const who = signedInEmail
    ? `<p class="bf-hint">We'll use the email you signed in with (${A.esc(signedInEmail)}). One email when it ships, nothing else.</p>`
    : prelaunch
      ? `<p class="bf-hint">Sign in to the beta to get an email when this ships.</p>`
      : `<div class="bf-field"><label class="bf-label" for="bf-watch-email"><span>Your email</span></label><input class="bf-input" id="bf-watch-email" name="email" type="email" autocomplete="email" maxlength="200" inputmode="email" required></div><p class="bf-hint">We'll send a quick link to confirm it's you, then one email when it ships.</p>`;
  return `<form class="bf-watch" data-bf-watch novalidate>
    <h2>Email me when this ships</h2>
    <div class="bf-hp" aria-hidden="true"><label for="bf-watch-company">Company</label><input id="bf-watch-company" name="company" type="text" tabindex="-1" autocomplete="off"></div>
    ${who}
    ${signedInEmail || !prelaunch ? `<div class="ts-box"></div><div class="fm-submit"><button type="submit" class="btn btn--line">${A.icon("mail", 18)}<span>Email me when this ships</span></button></div>` : ""}
    <p class="bf-status-msg" role="status" data-bf-watch-status></p>
  </form>`;
}

function submitPanelHtml({ fromPath, listingId, listingName, initialComp, prelaunch }) {
  const contextBanner =
    listingName || fromPath
      ? `<div class="bf-context" data-bf-context>
          <div class="bf-context-text">
            ${listingName ? `<strong>About listing:</strong> ${A.esc(listingName)}` : `<strong>From page:</strong> ${A.esc(fromPath)}`}
          </div>
          <button type="button" class="bf-context-clear" data-bf-clear-context>Clear</button>
        </div>`
      : "";
  const compOptions = COMPONENTS.map(
    ([val, label]) =>
      `<option value="${A.esc(val)}"${val === initialComp ? " selected" : ""}>${A.esc(label)}</option>`,
  ).join("");
  return `<div class="bf-grid">
        <div class="bf-main">
          ${contextBanner}
          <form class="bf-form" data-bf-form novalidate>
            <input type="hidden" name="page_url" value="${A.esc(fromPath)}">
            <input type="hidden" name="listing_id" value="${A.esc(listingId)}">
            <input type="hidden" name="listing_name" value="${A.esc(listingName)}">
            <input type="hidden" name="release_version" value="${A.esc(APP_VERSION)}">
            <input type="hidden" name="browser_device" value="">
            <div class="bf-hp" aria-hidden="true">
              <label for="bf-company">Company</label>
              <input id="bf-company" name="company" type="text" tabindex="-1" autocomplete="off">
            </div>

            <fieldset class="bf-set">
              <legend>What are you sharing?</legend>
              <div class="bf-type-grid">
                <label class="bf-choice">
                  <input type="radio" name="item_type" value="bug" checked>
                  <span class="bf-choice-title">Report a bug</span>
                  <span class="bf-choice-sub">Something is broken, wrong, or hard to use.</span>
                </label>
                <label class="bf-choice">
                  <input type="radio" name="item_type" value="enhancement">
                  <span class="bf-choice-title">Suggest an improvement</span>
                  <span class="bf-choice-sub">An idea or feature that would make this better.</span>
                </label>
              </div>
            </fieldset>

            <fieldset class="bf-set">
              <legend>Details</legend>
              <div class="bf-field">
                <label class="bf-label" for="bf-title">
                  <span>Short summary *</span>
                  <span class="bf-count" data-bf-title-count>0 / 100</span>
                </label>
                <input class="bf-input" id="bf-title" name="title" type="text" maxlength="100" required placeholder="e.g. Map pins don't open on iPhone">
              </div>

              <div class="bf-field">
                <label class="bf-label" for="bf-component"><span>Where on the site?</span></label>
                <select class="bf-select" id="bf-component" name="component">${compOptions}</select>
              </div>

              <div class="bf-field">
                <label class="bf-label" for="bf-desc"><span>What happened or what would help? *</span></label>
                <textarea class="bf-textarea" id="bf-desc" name="description" required maxlength="4000" placeholder="Tell us what you were trying to do and what you noticed."></textarea>
              </div>
            </fieldset>

            <fieldset class="bf-set" data-bf-bug-only>
              <legend>Bug details (optional)</legend>
              <div class="bf-field">
                <span class="bf-label"><span>How serious is it?</span></span>
                <div class="bf-sev-row" role="radiogroup" aria-label="Severity">
                  <label class="bf-sev"><input type="radio" name="severity" value="low"><span>Low</span></label>
                  <label class="bf-sev"><input type="radio" name="severity" value="medium" checked><span>Medium</span></label>
                  <label class="bf-sev"><input type="radio" name="severity" value="high"><span>High</span></label>
                  <label class="bf-sev"><input type="radio" name="severity" value="critical"><span>Critical</span></label>
                </div>
              </div>

              <div class="bf-field">
                <label class="bf-label" for="bf-steps"><span>Steps to reproduce</span></label>
                <textarea class="bf-textarea" id="bf-steps" name="reproduction_steps" maxlength="2000" placeholder="1. Go to…&#10;2. Tap…&#10;3. See error"></textarea>
              </div>

              <div class="bf-two">
                <div class="bf-field">
                  <label class="bf-label" for="bf-expected"><span>What you expected</span></label>
                  <textarea class="bf-textarea" id="bf-expected" name="expected_result" maxlength="1000"></textarea>
                </div>
                <div class="bf-field">
                  <label class="bf-label" for="bf-actual"><span>What happened instead</span></label>
                  <textarea class="bf-textarea" id="bf-actual" name="actual_result" maxlength="1000"></textarea>
                </div>
              </div>
            </fieldset>

            <fieldset class="bf-set">
              <legend>Screenshots (optional)</legend>
              <label class="bf-drop" for="bf-files">
                ${A.icon("upload", 24)}
                <span class="bf-drop-title">Add up to 3 screenshots</span>
                <span class="bf-drop-sub">PNG, JPG, or WebP · up to 5 MB each</span>
                <input id="bf-files" type="file" accept="image/png,image/jpeg,image/webp" multiple>
              </label>
              <div class="bf-previews" data-bf-previews></div>
              <div class="bf-field">
                <label class="bf-label" for="bf-video"><span>Link to a short screen recording (optional)</span></label>
                <input class="bf-input" id="bf-video" name="video_url" type="url" inputmode="url" placeholder="https://www.loom.com/… or Google Drive link">
                <p class="bf-hint">Starts with https://. Best for multi-step bugs.</p>
              </div>
            </fieldset>

            <fieldset class="bf-set">
              <legend>About you (optional)</legend>
              <div class="bf-two">
                <div class="bf-field">
                  <label class="bf-label" for="bf-name"><span>Your name</span></label>
                  <input class="bf-input" id="bf-name" name="name" type="text" autocomplete="name" maxlength="100">
                </div>
                <div class="bf-field">
                  <label class="bf-label" for="bf-email"><span>Your email</span></label>
                  <input class="bf-input" id="bf-email" name="email" type="email" autocomplete="email" maxlength="200">
                  <p class="bf-hint">For a receipt with your ticket ID. Never shown publicly.</p>
                </div>
              </div>
              <label class="bf-check"><input type="checkbox" name="notify_on_ship" value="1"><span>Email me when this ships</span></label>
              <p class="bf-hint">${prelaunch ? "We'll use the email you signed in to the beta with." : "Add your email above. We'll send a quick link to confirm it first."}</p>
            </fieldset>

            <div class="bf-actions">
              <button type="submit" class="btn btn--ink">${A.icon("send", 18)}<span>Send feedback</span></button>
              ${fromPath ? `<a class="btn btn--line" href="${A.esc(fromPath)}">Back to previous page</a>` : ""}
            </div>
            <p class="bf-status-msg" role="status" data-bf-status></p>
          </form>
        </div>

        <aside class="bf-side">
          <div class="bf-side-card">
            <h2>What happens next</h2>
            <ul>
              <li>You get a ticket number right away, and a page to follow it from Submitted to Shipped.</li>
              <li>The team reviews every report and shares many of them on the Community board.</li>
              <li>Tick <strong>Email me when this ships</strong> to hear the moment it's done.</li>
              <li>Need to fix a specific organization's phone, sports, or website? Use <strong>Something's wrong?</strong> on that listing.</li>
            </ul>
          </div>
        </aside>
      </div>`;
}

function boardPanelHtml() {
  return `<div class="bf-board">
        <div class="bf-board-filters" role="group" aria-label="Filter the board">
          ${FILTERS.map(([k, label], i) => `<button type="button" class="bf-chip" aria-pressed="${i === 0}" data-bf-filter="${k}">${label}</button>`).join("")}
        </div>
        <div data-bf-board-list>
          <div class="bf-empty">Loading the board…</div>
        </div>
        <form class="bf-vote-check" data-bf-vote-form hidden><div class="ts-box"></div></form>
      </div>`;
}

/** The board page's tabs and panels for the launch switch. */
export function boardPageHtml({ prelaunch, tab, submit }) {
  const copy = prelaunch ? BOARD_COPY.beta : BOARD_COPY.public;
  const order = prelaunch ? ["submit", "board"] : ["board", "submit"];
  const initial = tab === "submit" || tab === "board" ? tab : order[0];
  const label = { submit: "Submit feedback", board: "Community board" };
  const tabs = order
    .map(
      (k) =>
        `<button type="button" class="bf-tab" role="tab" id="bf-tab-${k}" aria-controls="bf-panel-${k}" aria-selected="${initial === k}" data-bf-tab="${k}">${label[k]}</button>`,
    )
    .join("");
  const panels = order
    .map(
      (k) =>
        `<div id="bf-panel-${k}" role="tabpanel" aria-labelledby="bf-tab-${k}"${initial === k ? "" : " hidden"}>${k === "submit" ? submit : boardPanelHtml()}</div>`,
    )
    .join("\n");
  const send = prelaunch
    ? ""
    : `<p class="bf-cta"><a class="btn btn--ink" href="/feedback?tab=submit" data-open="feedback" aria-haspopup="dialog" data-fb-source="form">${A.icon("message-square", 18)}<span>Send feedback</span></a></p>`;
  return `<section class="bf" data-bf-mode="${prelaunch ? "beta" : "public"}">
    <header class="bf-head">
      <div class="bf-meta-row">
        <span class="bf-ver" data-bf-version>v${A.esc(APP_VERSION)}</span>
        <span class="bf-kicker">${A.esc(copy.kicker)}</span>
      </div>
      <h1 tabindex="-1">${A.esc(copy.heading)}</h1>
      <p class="bf-intro">${A.esc(copy.intro)}</p>
      ${send}
    </header>
    <div class="bf-tabs" role="tablist" aria-label="Feedback views">${tabs}</div>
    ${panels}
  </section>`;
}

async function loadConfig() {
  return Promise.race([
    A.appConfig(),
    new Promise((r) => setTimeout(() => r({}), 1500)),
  ]).catch(() => ({}));
}

export async function render(ctx) {
  const q = ctx.query || {};
  const cfg = (await loadConfig()) || {};
  const prelaunch = !!cfg.prelaunch;

  const code = ctx.params && ctx.params.code ? ticketCode(ctx.params.code) : "";
  if (ctx.params && ctx.params.code) {
    return {
      title: site(code ? `${code} · ${PAGES.feedbackTicket.title}` : PAGES.feedbackTicket.title),
      description: PAGES.feedbackTicket.description,
      html: `<section class="bf" data-bf-ticket="${A.esc(code)}" data-bf-mode="${prelaunch ? "beta" : "public"}"><div class="bf-empty">${code ? "Loading this ticket…" : "That isn't a ticket number. Ticket numbers look like ASNM-ABC123."}</div></section>`,
    };
  }

  const fromPath = safeLocalPath(q.from);
  const listingId = String(q.listing || "").trim();
  const listingName = String(q.name || "").trim();
  const initialComp = COMP_LABELS[q.component] ? q.component : listingId ? "listings" : "other";
  // ?tab=status is the old name of the board tab.
  const tab = q.tab === "status" ? "board" : q.tab;
  const meta = prelaunch ? PAGES.betaForm : PAGES.feedback;
  return {
    title: site(meta.title),
    description: meta.description,
    html: boardPageHtml({
      prelaunch,
      tab,
      submit: submitPanelHtml({ fromPath, listingId, listingName, initialComp, prelaunch }),
    }),
  };
}

/* ---------------- votes ---------------- */

async function postVote(code, form) {
  const send = (body) =>
    fetch(`/api/feedback/${encodeURIComponent(code)}/vote`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      credentials: "same-origin",
      body: JSON.stringify(body),
    }).then(async (r) => ({ r, out: await r.json().catch(() => ({})) }));
  let { r, out } = await send({});
  // No beta session and no voter cookie yet: one quick check mints the cookie.
  if (r.status === 403 && out.code === "verify-required" && form) {
    // Every vote button shares this one check.
    if (form._checking) throw new Error("Complete the quick check first, then tap Me too again.");
    form._checking = true;
    form.hidden = false;
    try {
      const token = await A.turnstileToken(form);
      ({ r, out } = await send({ cf_token: token }));
    } finally {
      form.hidden = true;
      form._checking = false;
    }
  }
  if (!r.ok || !out.ok) throw new Error(out.error || "We couldn't count that. Please try again.");
  return out;
}

function wireVotes(root) {
  const voteForm = () => root.querySelector("[data-bf-vote-form]");
  const onClick = async (e) => {
    const btn = e.target.closest("[data-bf-vote]");
    if (!btn || btn.disabled || btn._busy) return;
    const code = btn.getAttribute("data-bf-vote");
    btn._busy = true;
    btn.setAttribute("aria-busy", "true");
    try {
      const out = await postVote(code, voteForm());
      rememberVote(code);
      for (const b of root.querySelectorAll(`[data-bf-vote="${CSS.escape(code)}"]`)) {
        b.setAttribute("aria-pressed", "true");
        b.disabled = true;
        const n = b.querySelector("[data-bf-vote-n]");
        if (n) {
          n.textContent = String(out.vote_count);
          n.setAttribute("aria-label", `${out.vote_count} ${out.vote_count === 1 ? "person" : "people"}`);
        }
      }
      A.announce(`Thanks. ${out.vote_count} ${out.vote_count === 1 ? "person says" : "people say"} me too.`);
      A.trackEvent("fb_vote", {});
    } catch (err) {
      A.announce(err && err.message ? err.message : "We couldn't count that. Please try again.");
    } finally {
      btn._busy = false;
      btn.removeAttribute("aria-busy");
    }
  };
  root.addEventListener("click", onClick);
  return () => root.removeEventListener("click", onClick);
}

/* ---------------- /feedback/:code ---------------- */

async function sessionEmail() {
  try {
    const r = await fetch("/api/beta-auth/session", { credentials: "same-origin" });
    const d = r.ok ? await r.json() : null;
    return d && d.signedIn && d.email ? String(d.email) : "";
  } catch (_) {
    return "";
  }
}

function wireWatch(root, code, signedInEmail) {
  const form = root.querySelector("[data-bf-watch]");
  if (!form) return;
  const status = form.querySelector("[data-bf-watch-status]");
  const say = (msg, err = false) => {
    status.classList.toggle("is-err", err);
    status.innerHTML = msg ? `${err ? A.icon("circle-alert", 18) : ""}<span>${A.esc(msg)}</span>` : "";
  };
  if (!signedInEmail && form.elements.email) A.warmTurnstile(form);
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const btn = form.querySelector('button[type="submit"]');
    if (!btn || btn.disabled) return;
    const body = {};
    if (form.elements.company && form.elements.company.value) body.company = form.elements.company.value;
    if (!signedInEmail) {
      const email = form.elements.email ? form.elements.email.value.trim() : "";
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
        A.showFieldError(form.elements.email, "Enter a valid email address.");
        form.elements.email.focus();
        return;
      }
      A.clearFieldError(form.elements.email);
      body.email = email;
    }
    btn.disabled = true;
    say("Saving…");
    try {
      if (!signedInEmail) body.cf_token = await A.turnstileToken(form);
      const r = await fetch(`/api/feedback/${encodeURIComponent(code)}/watch`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify(body),
      });
      const out = await r.json().catch(() => ({}));
      if (!r.ok || !out.ok) throw new Error(out.error || "We couldn't save that. Please try again.");
      say(
        out.watching === "pending"
          ? "Check your email: tap the link we sent to confirm."
          : "You're set. We'll email you when this ships.",
      );
    } catch (err) {
      btn.disabled = false;
      say(err && err.message ? err.message : "We couldn't save that. Please try again.", true);
    }
  });
}

async function mountTicket(root, host) {
  const code = host.getAttribute("data-bf-ticket");
  const prelaunch = host.getAttribute("data-bf-mode") === "beta";
  if (!code) return () => {};
  let dead = false;
  const unwire = wireVotes(host);
  (async () => {
    let item = null,
      status = 0;
    try {
      const r = await fetch(`/api/feedback/${encodeURIComponent(code)}`, { credentials: "same-origin" });
      status = r.status;
      const out = await r.json().catch(() => ({}));
      item = r.ok && out.ok ? out.item : null;
    } catch (_) {}
    if (dead) return;
    if (!item) {
      host.innerHTML =
        status === 404
          ? `<h1 tabindex="-1">We couldn't find ${A.esc(code)}</h1><p class="bf-intro">Check the ticket number in your receipt. It looks like ASNM-ABC123.</p><p><a class="tlink" href="/feedback">See the Community board${A.icon("arrow-right", 18)}</a></p>`
          : `<h1 tabindex="-1">We couldn't load this ticket</h1><p class="bf-intro">Please try again in a moment.</p>`;
      return;
    }
    const email = Number(item.is_public || 0) === 1 ? await sessionEmail() : "";
    if (dead) return;
    host.innerHTML = ticketHtml(item, {
      voted: readVoted().has(item.ticket_code),
      signedInEmail: email,
      prelaunch,
    });
    wireWatch(host, item.ticket_code, email);
  })();
  return () => {
    dead = true;
    unwire();
  };
}

/* ---------------- mount ---------------- */

export function mount(root) {
  const ticketHost = root.querySelector("[data-bf-ticket]");
  if (ticketHost) {
    let cleanup = () => {};
    mountTicket(root, ticketHost).then((c) => (cleanup = c));
    return () => cleanup();
  }

  const unwireVotes = wireVotes(root);

  // Tabs & community board
  let boardItems = [];
  let boardLoaded = false;
  let boardFilter = "all";
  const boardList = root.querySelector("[data-bf-board-list]");

  const drawBoard = () => {
    if (!boardList) return;
    boardList.innerHTML = boardListHtml(boardItems, boardFilter, readVoted());
  };

  const loadBoard = async (force = false) => {
    if (boardLoaded && !force) return;
    try {
      const r = await fetch("/api/feedback?limit=100", { credentials: "same-origin" });
      if (!r.ok) throw new Error(`status ${r.status}`);
      const data = await r.json();
      boardItems = Array.isArray(data.items) ? data.items : [];
      boardLoaded = true;
      drawBoard();
    } catch {
      // Static playground preview fallback
      boardItems = [];
      boardLoaded = true;
      if (boardList) {
        boardList.innerHTML = `<div class="bf-empty">The board appears here once connected to the ASNM API.</div>`;
      }
    }
  };

  const showTab = (target) => {
    root.querySelectorAll("[data-bf-tab]").forEach((t) => {
      t.setAttribute("aria-selected", String(t.dataset.bfTab === target));
    });
    const pSubmit = root.querySelector("#bf-panel-submit");
    const pBoard = root.querySelector("#bf-panel-board");
    if (pSubmit) pSubmit.hidden = target !== "submit";
    if (pBoard) pBoard.hidden = target !== "board";
    if (target === "board") loadBoard();
  };
  root.querySelectorAll("[data-bf-tab]").forEach((tab) => {
    tab.addEventListener("click", () => showTab(tab.dataset.bfTab));
  });

  root.querySelectorAll("[data-bf-filter]").forEach((btn) => {
    btn.addEventListener("click", () => {
      boardFilter = btn.dataset.bfFilter || "all";
      root.querySelectorAll("[data-bf-filter]").forEach((b) => {
        b.setAttribute("aria-pressed", String(b === btn));
      });
      drawBoard();
    });
  });

  if (root.querySelector('#bf-tab-board[aria-selected="true"]')) loadBoard();

  const form = root.querySelector("[data-bf-form]");
  if (!form) return unwireVotes;
  const prelaunch = root.querySelector("[data-bf-mode]")?.getAttribute("data-bf-mode") === "beta";

  A.warmTurnstile(form);

  const deviceInput = form.querySelector('input[name="browser_device"]');
  if (deviceInput) deviceInput.value = deviceSummary();

  // Auto-fill email from signed-in beta session when available
  fetch("/api/beta-auth/session")
    .then((r) => (r.ok ? r.json() : null))
    .then((data) => {
      const emailInput = form.querySelector('input[name="email"]');
      if (data?.signedIn && data.email && emailInput && !emailInput.value) {
        emailInput.value = data.email;
      }
    })
    .catch(() => {});

  // Fetch live config version stamp if available
  A.appConfig()
    .then((cfg) => {
      if (!cfg?.version) return;
      const verEl = root.querySelector("[data-bf-version]");
      const verInput = form.querySelector('input[name="release_version"]');
      if (verEl) verEl.textContent = `v${cfg.version}`;
      if (verInput) verInput.value = cfg.version;
    })
    .catch(() => {});

  // Context banner clear
  const clearBtn = root.querySelector("[data-bf-clear-context]");
  if (clearBtn) {
    clearBtn.addEventListener("click", () => {
      const box = root.querySelector("[data-bf-context]");
      if (box) box.remove();
      for (const k of ["page_url", "listing_id", "listing_name"]) {
        const el = form.querySelector(`input[name="${k}"]`);
        if (el) el.value = "";
      }
    });
  }

  // Title char counter
  const titleInput = form.querySelector('input[name="title"]');
  const titleCount = form.querySelector("[data-bf-title-count]");
  if (titleInput && titleCount) {
    const syncCount = () => {
      titleCount.textContent = `${titleInput.value.length} / 100`;
    };
    titleInput.addEventListener("input", syncCount);
    syncCount();
  }

  // Bug vs Enhancement conditional fields (honoring bugs_schema.csv)
  const bugOnly = form.querySelector("[data-bf-bug-only]");
  const syncType = () => {
    const checked = form.querySelector('input[name="item_type"]:checked');
    const isBug = !checked || checked.value === "bug";
    if (bugOnly) bugOnly.hidden = !isBug;
  };
  form.querySelectorAll('input[name="item_type"]').forEach((r) => {
    r.addEventListener("change", syncType);
  });
  syncType();

  // Screenshot file queue with instant previews + captions
  const fileInput = form.querySelector("#bf-files");
  const previewHost = form.querySelector("[data-bf-previews]");
  const statusEl = form.querySelector("[data-bf-status]");
  /** @type {{ file: File, url: string, caption: string }[]} */
  let attachments = [];

  const setStatus = (msg, isErr = false) => {
    if (!statusEl) return;
    statusEl.classList.toggle("is-err", isErr);
    statusEl.innerHTML = msg
      ? `${isErr ? A.icon("circle-alert", 18) : ""}<span>${A.esc(msg)}</span>`
      : "";
  };

  const renderPreviews = () => {
    if (!previewHost) return;
    previewHost.innerHTML = attachments
      .map(
        (att, idx) => `<div class="bf-att" data-bf-att="${idx}">
          ${att.url ? `<img src="${A.esc(att.url)}" alt="${A.esc(att.file.name)}">` : `<div class="bf-att-placeholder" aria-hidden="true"></div>`}
          <div class="bf-att-meta">
            <div class="bf-att-name">${A.esc(att.file.name)} (${Math.max(1, Math.round(att.file.size / 1024))} KB)</div>
            <input type="text" class="bf-att-cap" data-bf-cap="${idx}" value="${A.esc(att.caption)}" maxlength="240" aria-label="Caption for ${A.esc(att.file.name)}" placeholder="Optional note about this screenshot">
          </div>
          <button type="button" class="bf-att-rm" data-bf-rm="${idx}" aria-label="Remove ${A.esc(att.file.name)}">${A.icon("x", 18)}</button>
        </div>`,
      )
      .join("");
  };

  if (previewHost) {
    previewHost.addEventListener("input", (e) => {
      const cap = e.target.closest("[data-bf-cap]");
      if (!cap) return;
      const idx = Number(cap.dataset.bfCap);
      if (attachments[idx]) attachments[idx].caption = cap.value;
    });
    previewHost.addEventListener("click", (e) => {
      const rm = e.target.closest("[data-bf-rm]");
      if (!rm) return;
      const idx = Number(rm.dataset.bfRm);
      attachments.splice(idx, 1);
      renderPreviews();
    });
  }

  if (fileInput) {
    fileInput.addEventListener("change", () => {
      const picked = Array.from(fileInput.files || []);
      fileInput.value = "";
      for (const file of picked) {
        if (attachments.length >= MAX_FILES) {
          setStatus(`You can attach up to ${MAX_FILES} screenshots.`, true);
          break;
        }
        if (!ALLOWED_MIME.has(file.type)) {
          setStatus("Only PNG, JPG, or WebP screenshots are supported.", true);
          continue;
        }
        if (file.size > MAX_BYTES) {
          setStatus(`"${file.name}" is over 5 MB. Please choose a smaller screenshot.`, true);
          continue;
        }
        const entry = {
          file,
          url: "",
          caption: file.name,
        };
        attachments.push(entry);
        // Use data: URL (allowed by CSP img-src 'self' data: https:) instead of blob:
        const reader = new FileReader();
        reader.onload = () => {
          if (typeof reader.result === "string" && reader.result.startsWith("data:image/")) {
            entry.url = reader.result;
            renderPreviews();
          }
        };
        reader.readAsDataURL(file);
        setStatus("");
      }
      renderPreviews();
    });
  }

  // Submit handler (multipart/form-data with Turnstile)
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const title = form.elements.title.value.trim();
    const desc = form.elements.description.value.trim();
    const video = form.elements.video_url.value.trim();
    const email = form.elements.email.value.trim();
    const notify = form.elements.notify_on_ship && form.elements.notify_on_ship.checked;

    if (title.length < 3) {
      A.showFieldError(form.elements.title, "Add a short summary (at least 3 characters).");
      form.elements.title.focus();
      return;
    }
    A.clearFieldError(form.elements.title);

    if (desc.length < 5) {
      A.showFieldError(form.elements.description, "Describe what happened or what you suggest.");
      form.elements.description.focus();
      return;
    }
    A.clearFieldError(form.elements.description);

    if (video && !/^https:\/\//i.test(video)) {
      A.showFieldError(form.elements.video_url, "Video link must start with https://");
      form.elements.video_url.focus();
      return;
    }
    A.clearFieldError(form.elements.video_url);

    if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
      A.showFieldError(form.elements.email, "Enter a valid email address, or leave it blank.");
      form.elements.email.focus();
      return;
    }
    if (notify && !prelaunch && !email) {
      A.showFieldError(form.elements.email, "Add your email so we can tell you when it ships.");
      form.elements.email.focus();
      return;
    }
    A.clearFieldError(form.elements.email);

    const submitBtn = form.querySelector('button[type="submit"]');
    if (submitBtn) submitBtn.disabled = true;
    setStatus("Sending feedback…");

    try {
      const fd = new FormData();
      for (const el of form.elements) {
        if (!el.name || el.disabled) continue;
        if (el.type === "radio" && !el.checked) continue;
        if (el.type === "checkbox" && !el.checked) continue;
        if (el.type === "file") continue;
        const val = String(el.value || "").trim();
        if (val) fd.append(el.name, val);
      }
      if (!form._sid) {
        form._sid = crypto.randomUUID
          ? crypto.randomUUID()
          : Date.now() + "-" + Math.random().toString(16).slice(2);
      }
      fd.append("sid", form._sid);
      fd.append("source", "asnm-beta-form");
      fd.append("cf_token", await A.turnstileToken(form));

      for (const att of attachments) {
        fd.append("attachments", att.file, att.file.name);
        fd.append("attachment_descriptions", att.caption || att.file.name);
      }

      const r = await fetch("/api/feedback", { method: "POST", body: fd });
      const out = await r.json().catch(() => ({}));
      if (!r.ok || !out.ok) {
        throw new Error(out.error || "We couldn't send that. Please try again.");
      }

      const ticket = out.ticket_code || "Received";
      const fromUrl = safeLocalPath(form.elements.page_url.value);
      attachments = [];
      const watchLine =
        out.watching === "pending"
          ? " Check your email to confirm you'd like to hear when it ships."
          : out.watching === "verified"
            ? " We'll email you when it ships."
            : "";

      form.outerHTML = `<div class="bf-done" role="status">
        <h2>Thanks — we got it.</h2>
        <p class="bf-intro">Your report is logged for the team${email ? `, and we sent a receipt to ${A.esc(email)}` : ""}.${A.esc(watchLine)}</p>
        <div class="bf-ticket">${A.esc(ticket)}</div>
        <div class="bf-actions">
          ${out.ticket_code ? `<a class="btn btn--ink" href="/feedback/${encodeURIComponent(out.ticket_code)}">Track status</a>` : ""}
          <a class="btn btn--line" href="/feedback?tab=board">See the Community board</a>
          ${fromUrl ? `<a class="btn btn--line" href="${A.esc(fromUrl)}">Back to previous page</a>` : `<a class="btn btn--line" href="/">Back to directory</a>`}
        </div>
      </div>`;
      A.announce(`Feedback submitted. Ticket ${ticket}.`);
    } catch (err) {
      setStatus(err instanceof Error && err.message ? err.message : "Could not send feedback. Please try again.", true);
      if (submitBtn) submitBtn.disabled = false;
    }
  });

  return () => {
    attachments = [];
    unwireVotes();
  };
}
