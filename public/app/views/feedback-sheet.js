/* The feedback pop-up (lazy: app.js openFeedback imports it on the first tap).

   Two things to fill in: what kind, and what happened. Everything else waits behind a
   <details>: a screenshot, bug details, how we reply. The page it opened over stays exactly
   as it was underneath (app.js stacks this sheet above #overlay, so a map, a search sheet or
   a listing keeps its state).

   What is sent with a report is shown above Send in plain words, and one box sends only the
   page's address instead. Screenshots are redrawn on a canvas before they leave the device,
   which drops their EXIF data (camera, GPS); a PNG stays a PNG so screenshot text stays sharp.
   The draft lives in sessionStorage, so an iPhone that unloads the tab while the photo picker
   is open keeps the words. */

import * as A from "../app.js";
import { describe } from "../telemetry.js";

const MAX_FILES = 3;
const MAX_BYTES = 5 * 1024 * 1024; // per file, after re-encoding (server: 5 MB each)
const MAX_INPUT_BYTES = 25 * 1024 * 1024; // what we try to decode at all
const MAX_EDGE = 2000;
const ALLOWED = new Set(["image/png", "image/jpeg", "image/webp"]);
export const DRAFT_KEY = "asnm.fb.draft";

export const INTENTS = [
  ["bug", "Bug", "Something isn't working"],
  ["feature", "Feature request", "Something new you'd like"],
  ["suggestion", "Suggestion", "A way to make this better"],
];
export const TEXT_LABELS = {
  bug: "What happened?",
  feature: "What should it do?",
  suggestion: "What would make it better?",
  "": "What happened?",
};
// Two columns: during the beta (prelaunch) and once the site is public.
export const COPY = {
  beta: {
    heading: "Beta feedback",
    intro: "Thanks for testing. Your note goes straight to the team.",
    reply: "We reply to the email you used to sign in to the beta.",
    ship: "We'll use the email you signed in to the beta with.",
    done: "It's in the beta queue. We read every report.",
  },
  public: {
    heading: "Send feedback",
    intro: "Tell us what's not working, or what would help.",
    reply: "Add your email if you'd like a reply. We never show it publicly.",
    ship: "Add your email above. We'll send a quick link to confirm it first.",
    done: "We read every report.",
  },
};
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
const COMPONENT_KEYS = new Set(COMPONENTS.map(([k]) => k));
const VIEW_COMPONENT = {
  near: "search",
  state: "search",
  states: "search",
  sport: "search",
  sports: "search",
  home: "search",
  organizations: "listings",
  program: "listings",
  "program-detail": "listings",
  programs: "listings",
  events: "events",
  "event-series": "events",
  grants: "grants",
  grant: "grants",
  forms: "forms",
  account: "account",
  manage: "manage",
};

/** The component a door or the page implies. */
export function componentFor(door = {}, view = "") {
  if (COMPONENT_KEYS.has(door.component)) return door.component;
  return VIEW_COMPONENT[view] || "other";
}

function readDraft() {
  try {
    const d = JSON.parse(sessionStorage.getItem(DRAFT_KEY) || "null");
    return d && typeof d === "object" ? d : null;
  } catch (_) {
    return null;
  }
}
function writeDraft(d) {
  try {
    if (!d || (!d.description && !d.steps)) sessionStorage.removeItem(DRAFT_KEY);
    else sessionStorage.setItem(DRAFT_KEY, JSON.stringify(d));
  } catch (_) {}
}
export function clearDraft() {
  try {
    sessionStorage.removeItem(DRAFT_KEY);
  } catch (_) {}
}

/* ---------------- screenshots ---------------- */

function readDataUrl(blob) {
  return new Promise((res, rej) => {
    const r = new FileReader();
    r.onload = () => res(String(r.result || ""));
    r.onerror = () => rej(r.error || new Error("read failed"));
    r.readAsDataURL(blob);
  });
}
function loadImage(src) {
  return new Promise((res, rej) => {
    const img = new Image();
    img.onload = () => res(img);
    img.onerror = () => rej(new Error("decode failed"));
    img.src = src;
  });
}
function toBlob(canvas, type, quality) {
  return new Promise((res) => canvas.toBlob((b) => res(b), type, quality));
}
/** The output type for an input type: a PNG stays PNG (sharp text); photos become JPEG 0.88. */
export function outputType(inputType) {
  if (inputType === "image/png") return { type: "image/png", quality: undefined };
  if (inputType === "image/webp") return { type: "image/webp", quality: 0.9 };
  return { type: "image/jpeg", quality: 0.88 };
}
/** Redraw at most 2000px on the long edge. Drawing drops EXIF and GPS. */
export async function reencode(file) {
  const src = await readDataUrl(file);
  const img = await loadImage(src);
  const w0 = img.naturalWidth || img.width,
    h0 = img.naturalHeight || img.height;
  if (!w0 || !h0) throw new Error("empty image");
  const scale = Math.min(1, MAX_EDGE / Math.max(w0, h0));
  const w = Math.max(1, Math.round(w0 * scale)),
    h = Math.max(1, Math.round(h0 * scale));
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const g = canvas.getContext("2d");
  const want = outputType(file.type);
  if (want.type === "image/jpeg") {
    g.fillStyle = "#fff"; // a transparent PNG drawn as JPEG would turn black
    g.fillRect(0, 0, w, h);
  }
  g.drawImage(img, 0, 0, w, h);
  let blob = await toBlob(canvas, want.type, want.quality);
  // A browser that cannot write WebP hands back a PNG; check what we really got.
  if (!blob || !ALLOWED.has(blob.type)) blob = await toBlob(canvas, "image/png");
  // A huge PNG photo: only then fall back to JPEG to fit the 5 MB limit.
  if (blob && blob.size > MAX_BYTES && blob.type !== "image/jpeg") {
    g.fillStyle = "#fff";
    g.globalCompositeOperation = "destination-over";
    g.fillRect(0, 0, w, h);
    blob = await toBlob(canvas, "image/jpeg", 0.88);
  }
  if (!blob) throw new Error("encode failed");
  const ext = blob.type === "image/png" ? "png" : blob.type === "image/webp" ? "webp" : "jpg";
  const base = String(file.name || "screenshot").replace(/\.[a-z0-9]{2,5}$/i, "").slice(0, 80) || "screenshot";
  return { blob, name: `${base}.${ext}`, preview: await readDataUrl(blob) };
}

/* ---------------- markup ---------------- */

function kindTiles(selected) {
  return INTENTS.map(
    ([v, t, h]) =>
      `<label class="fb-kind"><input type="radio" name="intent" value="${v}"${v === selected ? " checked" : ""}><span class="fb-kind-t">${A.esc(t)}</span><span class="fb-kind-h">${A.esc(h)}</span></label>`,
  ).join("");
}

export function sheetHtml({ copy, intent, component, prelaunch, ctxItems, draft }) {
  const comp = COMPONENTS.map(
    ([v, l]) => `<option value="${v}"${v === component ? " selected" : ""}>${A.esc(l)}</option>`,
  ).join("");
  const sev = ["low", "medium", "high", "critical"]
    .map(
      (v) =>
        `<label class="fb-sev"><input type="radio" name="severity" value="${v}"${v === "medium" ? " checked" : ""}><span>${v[0].toUpperCase() + v.slice(1)}</span></label>`,
    )
    .join("");
  const reply = (prelaunch
    ? `<p class="fb-note">${A.esc(copy.reply)}</p>`
    : `<p class="fb-note">${A.esc(copy.reply)}</p><div class="fb-field"><label for="fb-email">Email (optional)</label><input id="fb-email" name="email" type="email" autocomplete="email" maxlength="200" inputmode="email"></div>`) +
    `<label class="fb-check"><input type="checkbox" name="notify_on_ship" value="1"><span>Email me when this ships</span></label><p class="fb-hint">${A.esc(copy.ship)}</p>`;
  return `<form class="fb-form" data-fb-form novalidate>
<div class="fb-head"><h2 id="fb-h">${A.esc(copy.heading)}</h2><button type="button" class="iconbtn fb-x" data-fb-close aria-label="Close">${A.icon("x", 24)}</button></div>
<div class="fb-body">
<p class="fb-intro">${A.esc(copy.intro)}</p>
<p class="fb-draft" data-fb-draft${draft ? "" : " hidden"}>${A.icon("history", 16)}<span>Draft restored</span></p>
<div class="fb-hp" aria-hidden="true"><label for="fb-company">Company</label><input id="fb-company" name="company" type="text" tabindex="-1" autocomplete="off"></div>
<fieldset class="fb-kinds"><legend>What kind?</legend><div class="fb-kind-grid">${kindTiles(intent)}</div><p class="ferr" id="fb-kinds-err" hidden></p></fieldset>
<div class="fb-field field"><label for="fb-desc" data-fb-desc-label>${A.esc(TEXT_LABELS[intent || ""])}</label><textarea id="fb-desc" name="description" rows="5" maxlength="4000" required aria-describedby="fb-desc-hint"></textarea><p class="fb-hint" id="fb-desc-hint">A sentence or two is plenty.</p></div>
<details class="fb-more" data-fb-shots><summary>Add a screenshot</summary><div class="fb-more-in">
<div class="fb-drop" data-fb-drop><input id="fb-files" class="fb-file" type="file" accept="image/png,image/jpeg,image/webp" multiple><label for="fb-files" class="btn btn--line fb-pick">${A.icon("upload", 20)}<span>Choose images</span></label><p class="fb-hint">PNG, JPG or WebP, up to ${MAX_FILES}. We remove location data before sending.<span class="fb-paste" data-fb-paste-hint hidden> You can also paste or drop an image here.</span></p></div>
<ul class="fb-previews" data-fb-previews></ul>
</div></details>
<details class="fb-more" data-fb-bug${intent && intent !== "bug" ? " hidden" : ""}><summary>Bug details</summary><div class="fb-more-in">
<fieldset class="fb-sevs"><legend>How serious is it?</legend><div class="fb-sev-row">${sev}</div></fieldset>
<div class="fb-field"><label for="fb-steps">Steps to reproduce</label><textarea id="fb-steps" name="reproduction_steps" rows="3" maxlength="2000"></textarea></div>
<div class="fb-field"><label for="fb-comp">Where on the site?</label><select id="fb-comp" name="component">${comp}</select></div>
</div></details>
<details class="fb-more"><summary>Keep me posted</summary><div class="fb-more-in">${reply}</div></details>
<details class="fb-ctx"><summary>Included: this page, display settings, last screens visited…</summary><div class="fb-more-in"><ul class="fb-ctx-list">${ctxItems.map((t) => `<li>${A.esc(t)}</li>`).join("")}</ul><label class="fb-check"><input type="checkbox" name="include_context" checked><span>Include this</span></label><p class="fb-hint">Unticked, we get only this page's address.</p></div></details>
<div class="ts-box"></div>
</div>
<div class="fb-foot"><p class="fb-status" role="status" data-fb-status></p><div class="fm-submit fb-send"><button type="submit" class="btn btn--ink">${A.icon("send", 18)}<span>Send</span></button></div></div>
</form>`;
}

export const WATCH_WORDS = {
  verified: "We'll email you when it ships.",
  pending: "Check your email to confirm you'd like to hear when it ships.",
  capped: "We couldn't send another confirmation email today. Follow it on its status page instead.",
};
export function doneHtml({ code, copy, watching = "" }) {
  const track = /^ASNM-[A-Z0-9]{4,10}$/.test(code) ? `/feedback/${code}` : "/feedback";
  const watch = WATCH_WORDS[watching] ? ` ${WATCH_WORDS[watching]}` : "";
  return `<div class="fb-done"><div class="fb-head fb-head--done"><button type="button" class="iconbtn fb-x" data-fb-close aria-label="Close">${A.icon("x", 24)}</button></div><div class="fb-body"><h2 id="fb-h" tabindex="-1">Thanks — ${A.esc(code)}</h2><p class="fb-receipt">We got your report. Your ticket number is <b>${A.esc(code)}</b>. ${A.esc(copy.done)}${A.esc(watch)}</p><p><a class="tlink" href="${A.esc(track)}">Track status${A.icon("arrow-right", 18)}</a></p><p><a class="tlink" href="/feedback?tab=board">See the Community board${A.icon("arrow-right", 18)}</a></p></div><div class="fb-foot"><div class="fb-send"><button type="button" class="btn btn--ink" data-fb-close>Close</button></div></div></div>`;
}

/* ---------------- mount ---------------- */

/** Draw the sheet into el and wire it. Returns cleanup(). */
export function mount(el, { door = {}, ctx = {}, config = {}, view = "" } = {}) {
  const prelaunch = !!config.prelaunch;
  const copy = prelaunch ? COPY.beta : COPY.public;
  const draft = readDraft();
  const restored = !!(draft && String(draft.description || "").trim());
  const intent = INTENTS.some(([v]) => v === door.intent)
    ? door.intent
    : restored && INTENTS.some(([v]) => v === draft.intent)
      ? draft.intent
      : "";
  const component = componentFor(door, view);
  el.innerHTML = sheetHtml({
    copy,
    intent,
    component,
    prelaunch,
    ctxItems: describe(ctx),
    draft: restored,
  });
  const form = el.querySelector("[data-fb-form]");
  const desc = form.elements.description;
  const steps = form.elements.reproduction_steps;
  if (restored) {
    desc.value = String(draft.description || "").slice(0, 4000);
    if (steps && draft.steps) steps.value = String(draft.steps).slice(0, 2000);
  }
  const status = form.querySelector("[data-fb-status]");
  const previews = form.querySelector("[data-fb-previews]");
  const label = form.querySelector("[data-fb-desc-label]");
  const bug = form.querySelector("[data-fb-bug]");
  const kindsErr = form.querySelector("#fb-kinds-err");
  /** @type {{ blob: Blob, name: string, preview: string }[]} */
  let shots = [];
  let busy = 0;
  let dead = false;

  if (window.matchMedia && matchMedia("(pointer: fine)").matches) {
    const h = form.querySelector("[data-fb-paste-hint]");
    if (h) h.hidden = false;
  }

  const say = (msg, err = false) => {
    status.classList.toggle("is-err", err);
    status.innerHTML = msg ? `${err ? A.icon("circle-alert", 18) : ""}<span>${msg}</span>` : "";
  };
  const currentIntent = () => {
    const c = form.querySelector('input[name="intent"]:checked');
    return c ? c.value : "";
  };
  let sent = false;
  const save = () =>
    !sent &&
    writeDraft({
      intent: currentIntent(),
      description: desc.value,
      steps: steps ? steps.value : "",
    });
  const syncIntent = () => {
    const i = currentIntent();
    label.textContent = TEXT_LABELS[i];
    if (bug) bug.hidden = !!i && i !== "bug";
    if (i) {
      for (const r of form.querySelectorAll('input[name="intent"]')) r.removeAttribute("aria-invalid");
      kindsErr.hidden = true;
      kindsErr.textContent = "";
    }
  };
  form.addEventListener("change", (e) => {
    if (e.target.name === "intent") {
      syncIntent();
      save();
    }
  });
  let saveT = null;
  form.addEventListener("input", (e) => {
    if (e.target === desc || e.target === steps) {
      clearTimeout(saveT);
      saveT = setTimeout(save, 250);
    }
  });

  const drawShots = () => {
    previews.innerHTML = shots
      .map(
        (s, i) =>
          `<li class="fb-shot"><img src="${A.esc(s.preview)}" alt="Screenshot ${i + 1}: ${A.esc(s.name)}"><span class="fb-shot-n">${A.esc(s.name)} · ${Math.max(1, Math.round(s.blob.size / 1024))} KB</span><button type="button" class="iconbtn" data-fb-rm="${i}" aria-label="Remove screenshot ${i + 1}">${A.icon("x", 18)}</button></li>`,
      )
      .join("");
  };
  async function addFiles(list) {
    const files = Array.from(list || []).filter((f) => f && typeof f.type === "string");
    if (!files.length) return;
    const shotsBox = form.querySelector("[data-fb-shots]");
    if (shotsBox) shotsBox.open = true;
    for (const f of files) {
      if (shots.length + busy >= MAX_FILES) {
        say(`You can add up to ${MAX_FILES} screenshots.`, true);
        break;
      }
      if (!ALLOWED.has(f.type)) {
        say("Screenshots can be PNG, JPG or WebP.", true);
        continue;
      }
      if (f.size > MAX_INPUT_BYTES) {
        say("That image is too large. Try a smaller screenshot.", true);
        continue;
      }
      busy++;
      say("Preparing your screenshot…");
      try {
        const out = await reencode(f);
        if (dead) return;
        if (out.blob.size > MAX_BYTES) say("That image is still over 5 MB after shrinking it. Try a smaller one.", true);
        else {
          shots.push(out);
          drawShots();
          say("");
        }
      } catch (_) {
        if (!dead) say("We couldn't read that image. Try another one.", true);
      } finally {
        busy--;
      }
    }
  }
  const fileInput = form.querySelector("#fb-files");
  fileInput.addEventListener("change", () => {
    const picked = Array.from(fileInput.files || []);
    fileInput.value = "";
    addFiles(picked);
  });
  previews.addEventListener("click", (e) => {
    const rm = e.target.closest("[data-fb-rm]");
    if (!rm) return;
    shots.splice(Number(rm.getAttribute("data-fb-rm")), 1);
    drawShots();
    fileInput.focus();
  });
  const drop = form.querySelector("[data-fb-drop]");
  const onDrag = (e) => {
    if (!e.dataTransfer || ![...(e.dataTransfer.types || [])].includes("Files")) return;
    e.preventDefault();
    drop.classList.toggle("is-over", e.type !== "dragleave");
  };
  for (const t of ["dragenter", "dragover", "dragleave"]) drop.addEventListener(t, onDrag);
  drop.addEventListener("drop", (e) => {
    e.preventDefault();
    drop.classList.remove("is-over");
    addFiles(e.dataTransfer && e.dataTransfer.files);
  });
  // Paste anywhere in the dialog: an image goes in as a screenshot; text pastes as usual.
  const onPaste = (e) => {
    const items = e.clipboardData ? Array.from(e.clipboardData.items || []) : [];
    const imgs = items
      .filter((it) => it.kind === "file" && ALLOWED.has(it.type))
      .map((it) => it.getAsFile())
      .filter(Boolean);
    if (!imgs.length) return;
    e.preventDefault();
    addFiles(imgs);
  };
  el.addEventListener("paste", onPaste);

  A.warmTurnstile(form);

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (form._sending) return;
    const hp = form.elements.company;
    const i = currentIntent();
    const text = desc.value.trim();
    // Inline errors, first invalid field focused.
    let first = null;
    if (!i) {
      for (const r of form.querySelectorAll('input[name="intent"]')) {
        r.setAttribute("aria-invalid", "true");
        r.setAttribute("aria-describedby", "fb-kinds-err");
      }
      kindsErr.hidden = false;
      kindsErr.innerHTML = `${A.icon("circle-alert", 18)}<span>Choose what kind of feedback this is.</span>`;
      first = form.querySelector('input[name="intent"]');
    }
    if (text.length < 5) {
      A.showFieldError(desc, "Write at least a few words (5 characters or more).");
      first = first || desc;
    } else A.clearFieldError(desc);
    const email = form.elements.email ? form.elements.email.value.trim() : "";
    if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
      const details = form.elements.email.closest("details");
      if (details) details.open = true;
      A.showFieldError(form.elements.email, "Enter a valid email address, or leave it blank.");
      first = first || form.elements.email;
    }
    const notify = !!(form.elements.notify_on_ship && form.elements.notify_on_ship.checked);
    if (notify && !prelaunch && !email && form.elements.email) {
      const details = form.elements.email.closest("details");
      if (details) details.open = true;
      A.showFieldError(form.elements.email, "Add your email so we can tell you when it ships.");
      first = first || form.elements.email;
    }
    if (first) {
      first.focus();
      return;
    }
    if (busy) {
      say("One moment: your screenshot is still being prepared.");
      return;
    }
    const btn = form.querySelector('button[type="submit"]');
    form._sending = true;
    btn.disabled = true;
    say("Sending…");
    try {
      const fd = new FormData();
      if (hp && hp.value) fd.append("company", hp.value);
      fd.append("intent", i);
      fd.append("description", text);
      fd.append("source", door.source || "popup");
      const comp = form.elements.component ? form.elements.component.value : component;
      fd.append("component", COMPONENT_KEYS.has(comp) ? comp : component);
      if (i === "bug") {
        const sev = form.querySelector('input[name="severity"]:checked');
        if (sev) fd.append("severity", sev.value);
        if (steps && steps.value.trim()) fd.append("reproduction_steps", steps.value.trim());
      }
      if (!prelaunch && email) fd.append("email", email);
      if (notify) fd.append("notify_on_ship", "1");
      const path = (ctx.route && ctx.route.path) || location.pathname;
      fd.append("page_url", path);
      const listing = door.listingId
        ? { id: door.listingId, name: door.listingName || "" }
        : ctx.listing || null;
      if (listing && listing.id) {
        fd.append("listing_id", listing.id);
        if (listing.name) fd.append("listing_name", listing.name);
      }
      if (config.version) fd.append("release_version", String(config.version));
      const include = form.elements.include_context.checked;
      if (include && ctx.device)
        fd.append("browser_device", `${ctx.device.os} · ${ctx.device.browser} · ${ctx.device.vw}x${ctx.device.vh}`);
      fd.append("context", JSON.stringify(include ? ctx : { v: 1, route: { path } }));
      if (!form._sid)
        form._sid = crypto.randomUUID
          ? crypto.randomUUID()
          : Date.now() + "-" + Math.random().toString(16).slice(2);
      fd.append("sid", form._sid);
      fd.append("cf_token", await A.turnstileToken(form));
      for (const s of shots) {
        fd.append("attachments", s.blob, s.name);
        fd.append("attachment_descriptions", s.name);
      }
      const r = await fetch("/api/feedback", { method: "POST", body: fd, credentials: "same-origin" });
      const out = await r.json().catch(() => ({}));
      if (dead) return;
      if (r.status === 401) {
        say(
          `Your beta sign-in has ended. <a href="/" target="_self">Sign in to the beta</a>, then send this again. Your words are saved.`,
          true,
        );
        save();
        form._sending = false;
        btn.disabled = false;
        return;
      }
      if (!r.ok || !out.ok) throw Object.assign(new Error(out.error || ""), { fromServer: true });
      sent = true;
      clearTimeout(saveT);
      clearDraft();
      shots = [];
      A.trackEvent("fb_submit", { source: door.source || "popup", intent: i });
      const code = out.ticket_code || "received";
      el.innerHTML = doneHtml({ code, copy, watching: out.watching || "" });
      const h = el.querySelector("#fb-h");
      if (h) h.focus();
    } catch (err) {
      if (dead) return;
      say(
        A.esc(
          err && err.fromServer && err.message
            ? err.message
            : "We couldn't send that. Check your connection and try again. Your words are saved.",
        ),
        true,
      );
      save();
      form._sending = false;
      btn.disabled = false;
    }
  });

  return function cleanup() {
    dead = true;
    clearTimeout(saveT);
    if (form.isConnected) save();
    el.removeEventListener("paste", onPaste);
    shots = [];
  };
}
