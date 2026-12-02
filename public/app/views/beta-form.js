/* Beta feedback form & public status board (/beta-form).
   Captures bugs and improvement ideas with optional screenshots, listing context,
   auto-captured page/device/version metadata, and a zero-PII status tracker. */

import * as A from "../app.js";
import { PAGES, site } from "../page-meta.js";

const APP_VERSION = "0.9.0-beta";
const MAX_FILES = 3;
const MAX_BYTES = 5 * 1024 * 1024;
const ALLOWED_MIME = new Set(["image/png", "image/jpeg", "image/webp"]);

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

const STATUS_LABELS = {
  new: "New",
  open: "Open",
  in_progress: "In progress",
  complete: "Complete",
  closed: "Closed",
  wont_fix: "Not planned",
};

const COMP_LABELS = Object.fromEntries(COMPONENTS);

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

function statusBadgeClass(status) {
  return status === "complete" || status === "closed"
    ? "bf-badge bf-badge--done"
    : "bf-badge";
}

function renderStatusList(items, filter = "all") {
  const filtered =
    filter === "all"
      ? items
      : items.filter((item) => item.item_type === filter);
  if (!filtered.length) {
    return `<div class="bf-empty">No ${filter === "all" ? "reports" : filter === "bug" ? "bugs" : "suggestions"} tracked yet. Use the Submit tab to send the first one.</div>`;
  }
  return `<ul class="bf-list">${filtered
    .map((item) => {
      const typeLabel = item.item_type === "bug" ? "Bug" : "Suggestion";
      const typeCls =
        item.item_type === "bug" ? "bf-badge bf-badge--bug" : "bf-badge";
      const stLabel = STATUS_LABELS[item.status] || item.status || "New";
      const comp = COMP_LABELS[item.component] || item.component || "General";
      const date = item.created_at ? A.shortDate(item.created_at) : "";
      const metaParts = [
        comp,
        item.listing_name ? `Listing: ${item.listing_name}` : "",
        item.fix_version ? `Fixed in ${item.fix_version}` : "",
        item.attachment_count
          ? `${item.attachment_count} screenshot${item.attachment_count === 1 ? "" : "s"}`
          : "",
        date ? `Submitted ${date}` : "",
      ].filter(Boolean);
      return `<li class="bf-item">
        <div class="bf-item-top">
          <span class="bf-badge">${A.esc(item.ticket_code || "")}</span>
          <span class="${typeCls}">${A.esc(typeLabel)}</span>
          <span class="${statusBadgeClass(item.status)}">${A.esc(stLabel)}</span>
        </div>
        <div class="bf-item-title">${A.esc(item.title || "")}</div>
        <div class="bf-item-meta">${A.esc(metaParts.join(" · "))}</div>
      </li>`;
    })
    .join("")}</ul>`;
}

function safeLocalPath(raw) {
  const s = String(raw || "").trim();
  return s.startsWith("/") && !s.startsWith("//") ? s : "";
}

export async function render(ctx) {
  const q = ctx.query || {};
  const fromPath = safeLocalPath(q.from);
  const listingId = String(q.listing || "").trim();
  const listingName = String(q.name || "").trim();
  const initialComp =
    COMP_LABELS[q.component] ? q.component : listingId ? "listings" : "other";
  const initialTab = q.tab === "status" ? "status" : "submit";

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

  const html = `<section class="bf">
    <header class="bf-head">
      <div class="bf-meta-row">
        <span class="bf-ver" data-bf-version>v${A.esc(APP_VERSION)}</span>
      </div>
      <h1 tabindex="-1">Beta feedback</h1>
      <p class="bf-intro">Spot a bug, a broken link, or an idea that would make Adaptive Sports Near Me easier to use? Send it here with a screenshot. Our team reads incoming reports and batches fixes for upcoming releases.</p>
    </header>

    <div class="bf-tabs" role="tablist" aria-label="Feedback views">
      <button type="button" class="bf-tab" role="tab" id="bf-tab-submit" aria-controls="bf-panel-submit" aria-selected="${initialTab === "submit"}" data-bf-tab="submit">Report a bug or idea</button>
      <button type="button" class="bf-tab" role="tab" id="bf-tab-status" aria-controls="bf-panel-status" aria-selected="${initialTab === "status"}" data-bf-tab="status">Track status</button>
    </div>

    <div id="bf-panel-submit" role="tabpanel" aria-labelledby="bf-tab-submit"${initialTab === "status" ? " hidden" : ""}>
      <div class="bf-grid">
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
              <li>You get a ticket number right away (plus an email receipt if you include your email).</li>
              <li>Our engineering team tracks bugs and suggestions in one queue.</li>
              <li>Check the <strong>Track status</strong> tab anytime to see what's open, in progress, or shipped.</li>
              <li>Need to fix a specific organization's phone, sports, or website? Use <strong>Something's wrong?</strong> on that listing.</li>
            </ul>
          </div>
        </aside>
      </div>
    </div>

    <div id="bf-panel-status" role="tabpanel" aria-labelledby="bf-tab-status"${initialTab === "submit" ? " hidden" : ""}>
      <div class="bf-board">
        <div class="bf-board-filters" role="group" aria-label="Filter reports">
          <button type="button" class="bf-chip" aria-pressed="true" data-bf-filter="all">All</button>
          <button type="button" class="bf-chip" aria-pressed="false" data-bf-filter="bug">Bugs</button>
          <button type="button" class="bf-chip" aria-pressed="false" data-bf-filter="enhancement">Suggestions</button>
        </div>
        <div data-bf-board-list>
          <div class="bf-empty">Loading status…</div>
        </div>
      </div>
    </div>
  </section>`;

  return {
    title: site(PAGES.betaForm.title),
    description: PAGES.betaForm.description,
    html,
  };
}

export function mount(root) {
  const form = root.querySelector("[data-bf-form]");
  if (!form) return;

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
  fetch("/api/config")
    .then((r) => (r.ok ? r.json() : null))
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

  // Tabs & status board
  let boardItems = [];
  let boardLoaded = false;
  let boardFilter = "all";
  const boardList = root.querySelector("[data-bf-board-list]");

  const drawBoard = () => {
    if (!boardList) return;
    boardList.innerHTML = renderStatusList(boardItems, boardFilter);
  };

  const loadBoard = async (force = false) => {
    if (boardLoaded && !force) return;
    try {
      const r = await fetch("/api/feedback");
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
        boardList.innerHTML = `<div class="bf-empty">Live status items appear here once connected to the ASNM API.</div>`;
      }
    }
  };

  root.querySelectorAll("[data-bf-tab]").forEach((tab) => {
    tab.addEventListener("click", () => {
      const target = tab.dataset.bfTab;
      root.querySelectorAll("[data-bf-tab]").forEach((t) => {
        t.setAttribute("aria-selected", String(t.dataset.bfTab === target));
      });
      const pSubmit = root.querySelector("#bf-panel-submit");
      const pStatus = root.querySelector("#bf-panel-status");
      if (pSubmit) pSubmit.hidden = target !== "submit";
      if (pStatus) pStatus.hidden = target !== "status";
      if (target === "status") loadBoard();
    });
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

  if (root.querySelector('#bf-tab-status[aria-selected="true"]')) {
    loadBoard();
  }

  // Submit handler (multipart/form-data with Turnstile)
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const title = form.elements.title.value.trim();
    const desc = form.elements.description.value.trim();
    const video = form.elements.video_url.value.trim();
    const email = form.elements.email.value.trim();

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
    A.clearFieldError(form.elements.email);

    const submitBtn = form.querySelector('button[type="submit"]');
    if (submitBtn) submitBtn.disabled = true;
    setStatus("Sending feedback…");

    try {
      const fd = new FormData();
      for (const el of form.elements) {
        if (!el.name || el.disabled) continue;
        if (el.type === "radio" && !el.checked) continue;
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

      form.outerHTML = `<div class="bf-done" role="status">
        <h2>Thanks — we got it.</h2>
        <p class="bf-intro">Your report is logged for the team${email ? `, and we sent a receipt to ${A.esc(email)}` : ""}.</p>
        <div class="bf-ticket">${A.esc(ticket)}</div>
        <div class="bf-actions">
          <button type="button" class="btn btn--ink" data-bf-open-status>View status board</button>
          <a class="btn btn--line" href="/beta-form">Send another</a>
          ${fromUrl ? `<a class="btn btn--line" href="${A.esc(fromUrl)}">Back to previous page</a>` : `<a class="btn btn--line" href="/">Back to directory</a>`}
        </div>
      </div>`;

      const viewStatus = root.querySelector("[data-bf-open-status]");
      if (viewStatus) {
        viewStatus.addEventListener("click", () => {
          const statusTab = root.querySelector("#bf-tab-status");
          if (statusTab) statusTab.click();
          loadBoard(true);
        });
      }
      A.announce(`Feedback submitted. Ticket ${ticket}.`);
    } catch (err) {
      setStatus(err instanceof Error && err.message ? err.message : "Could not send feedback. Please try again.", true);
      if (submitBtn) submitBtn.disabled = false;
    }
  });

  return () => {
    attachments = [];
  };
}
