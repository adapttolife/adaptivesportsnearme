// Beta feedback & bug/enhancement reporting (/beta-form, /api/feedback).
// Aligned with bugs_schema.csv + team security rules:
// - Public/tester status reads NEVER expose emails, internal notes, or assignee PII.
// - Screenshot uploads are strictly limited to PNG, JPEG, and WebP (magic-byte verified),
//   max 3 files, max 5 MB each. Video links must use https:// only.
// - Writes to D1 (feedback_items + feedback_attachments) and shared intake (hello@ notice),
//   queues a confirmation receipt when an email is available, and optionally mirrors to ClickUp.

import { validEmail } from "./organization-access.js";
import { mailConfigured, sendMail } from "./mail-transport.js";
import { intakeFrom, intakeInbox } from "./intake.js";
import { newerOrOlder, SCHEMA_FEATURES } from "./schema-probe.js";

export const APP_VERSION = "0.9.0-beta";

export const ITEM_TYPES = new Set(["bug", "enhancement"]);
// intent is the reporter-facing kind; item_type keeps its D1 CHECK ('bug','enhancement').
export const INTENTS = new Set(["bug", "feature", "suggestion"]);
export const SOURCES = new Set(["popup", "form", "listing", "zero-results", "error", "map"]);
export const REPORTER_KINDS = new Set(["admin", "tester", "public"]);
const INTENT_TO_ITEM_TYPE = { bug: "bug", feature: "enhancement", suggestion: "enhancement" };
const ITEM_TYPE_TO_INTENT = { bug: "bug", enhancement: "suggestion" };
export const STATUSES = new Set([
  "new",
  "open",
  "in_progress",
  "complete",
  "closed",
  "wont_fix",
]);
export const SEVERITIES = new Set(["critical", "high", "medium", "low"]);
export const COMPONENTS = new Set([
  "search",
  "listings",
  "map",
  "events",
  "grants",
  "forms",
  "account",
  "manage",
  "other",
]);

export const MAX_ATTACHMENTS = 3;
export const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;
export const MAX_TOTAL_ATTACHMENT_BYTES = 12 * 1024 * 1024;
export const MAX_UPLOAD_BODY_BYTES = 16 * 1024 * 1024;
const ALLOWED_IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/webp"]);
const LISTING_ID_RE = /^[a-z0-9-]{4,80}$/i;

const str = (v, max = 4000) => String(v ?? "").trim().slice(0, max);
const FEEDBACK_COMMUNITY = SCHEMA_FEATURES.feedbackCommunity;

/**
 * Build tag for this deploy: the Workers version tag, else its version id, else APP_VERSION.
 * Requires the `version_metadata` binding CF_VERSION_METADATA (all wrangler*.json configs).
 */
export function resolveBuildId(env) {
  return (
    String(env?.CF_VERSION_METADATA?.tag || env?.CF_VERSION_METADATA?.id || APP_VERSION).slice(0, 80)
  );
}

/** Title from the first sentence/line of the description (whitespace collapsed, <= 100 chars). */
export function deriveTitle(description, max = 100) {
  const text = String(description ?? "").trim();
  if (!text) return "";
  const firstLine = text.split(/\r?\n/).find((l) => l.trim()) || "";
  const collapsed = firstLine.replace(/\s+/g, " ").trim();
  const sentence = collapsed.match(/^(.+?[.!?])(?:\s|$)/);
  let title = (sentence ? sentence[1] : collapsed).trim();
  if (title.length > max) {
    const cut = title.slice(0, max - 1);
    const lastSpace = cut.lastIndexOf(" ");
    title = `${(lastSpace > max * 0.6 ? cut.slice(0, lastSpace) : cut).trimEnd()}…`;
  }
  return title;
}

// ---- Diagnostic context (strict allowlist, privacy scrubbed, <= 8 KB) ----------
export const CONTEXT_MAX_BYTES = 8 * 1024;
const CONTEXT_MAX_INPUT = 64 * 1024;
// Health data never sits next to an email: audience/disability filters are dropped.
const SENSITIVE_KEY_RE = /^(who|disability|disabilities|audience)$/i;
const SENSITIVE_TEXT_RE = /\b(who|disabilit(?:y|ies)|audience)\b/i;
const PII_KEY_RE = /(email|phone|name|token|password|secret|address|session|auth)/i;
const EMAIL_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
const PHONE_RE = /(?:\+?\d{1,2}[\s.-]?)?(?:\(\d{3}\)|\d{3})[\s.-]?\d{3}[\s.-]?\d{4}\b/g;
const LONG_DIGITS_RE = /\d{6,}/g;
const ZIP_RE = /\b(\d{3})\d{2}(?:-\d{4})?\b/g;
const TOKEN_RE = /^[\w .:/-]{1,40}$/;

const byteLength = (s) => new TextEncoder().encode(s).length;

function scrubText(value, max) {
  return String(value ?? "")
    .replace(EMAIL_RE, "[email]")
    .replace(PHONE_RE, "[phone]")
    .replace(LONG_DIGITS_RE, "[number]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

function scrubQueryValue(value) {
  return scrubText(value, 200).replace(ZIP_RE, "$1").slice(0, 60);
}

function ctxNum(v, min, max, digits = 0) {
  const n = typeof v === "string" && v.trim() ? Number(v) : v;
  if (typeof n !== "number" || !Number.isFinite(n)) return undefined;
  const clamped = Math.min(Math.max(n, min), max);
  const f = 10 ** digits;
  return Math.round(clamped * f) / f;
}

function ctxToken(v, max = 40) {
  if (typeof v === "boolean") return v;
  if (typeof v === "number") return Number.isFinite(v) ? v : undefined;
  if (typeof v !== "string") return undefined;
  const t = v.trim().slice(0, max);
  return TOKEN_RE.test(t) ? t : undefined;
}

function ctxBool(v) {
  if (typeof v === "boolean") return v;
  if (v === "true" || v === 1) return true;
  if (v === "false" || v === 0) return false;
  return undefined;
}

function ctxTime(v) {
  if (typeof v === "number") return ctxNum(v, 0, 1e13);
  if (typeof v === "string" && /^[\dT:.Z+-]{1,30}$/.test(v.trim())) return v.trim();
  return undefined;
}

function ctxLocalPath(v, max = 200) {
  if (typeof v !== "string") return undefined;
  let raw = v.trim();
  try {
    if (/^https:\/\//i.test(raw)) raw = new URL(raw).pathname;
  } catch {
    return undefined;
  }
  raw = raw.split(/[?#]/)[0];
  if (!raw.startsWith("/") || raw.startsWith("//")) return undefined;
  return scrubText(raw, max);
}

function ctxSourceRef(v, max = 200) {
  if (typeof v !== "string") return undefined;
  const raw = v.trim().split(/[?#]/)[0];
  if (!raw) return undefined;
  if (raw.startsWith("/") && !raw.startsWith("//")) return scrubText(raw, max);
  try {
    const u = new URL(raw);
    if (u.protocol !== "https:" && u.protocol !== "http:") return undefined;
    return scrubText(`${u.origin}${u.pathname}`, max);
  } catch {
    return undefined;
  }
}

function compact(obj) {
  const out = {};
  for (const [k, v] of Object.entries(obj)) if (v !== undefined && v !== "") out[k] = v;
  return Object.keys(out).length ? out : undefined;
}

function ctxQuery(q) {
  if (!q || typeof q !== "object" || Array.isArray(q)) return undefined;
  const out = {};
  let n = 0;
  for (const [rawKey, rawVal] of Object.entries(q)) {
    if (n >= 12) break;
    const key = String(rawKey).trim();
    if (!/^[a-z0-9_-]{1,24}$/i.test(key)) continue;
    if (SENSITIVE_KEY_RE.test(key) || PII_KEY_RE.test(key)) continue;
    if (typeof rawVal !== "string" && typeof rawVal !== "number" && typeof rawVal !== "boolean") continue;
    const val = scrubQueryValue(rawVal);
    if (!val) continue;
    out[key] = val;
    n += 1;
  }
  return Object.keys(out).length ? out : undefined;
}

const DEVICE_FIELDS = {
  vw: (v) => ctxNum(v, 0, 20000),
  vh: (v) => ctxNum(v, 0, 20000),
  dpr: (v) => ctxNum(v, 0, 10, 2),
  scheme: (v) => ctxToken(v, 20),
  themeSet: (v) => ctxToken(v, 20),
  reducedMotion: (v) => ctxBool(v) ?? ctxToken(v, 20),
  contrast: (v) => ctxToken(v, 20),
  forcedColors: (v) => ctxBool(v) ?? ctxToken(v, 20),
  pointer: (v) => ctxToken(v, 20),
  hover: (v) => ctxBool(v) ?? ctxToken(v, 20),
  orientation: (v) => ctxToken(v, 30),
  lang: (v) => (typeof v === "string" && /^[a-z]{2,3}(?:-[a-z0-9]{2,8}){0,2}$/i.test(v.trim()) ? v.trim() : undefined),
  os: (v) => ctxToken(v, 30),
  browser: (v) => ctxToken(v, 30),
  online: (v) => ctxBool(v),
};

function ctxList(raw, max, mapItem) {
  if (!Array.isArray(raw)) return undefined;
  // Keep the most recent entries.
  const items = raw.slice(-max * 4).map(mapItem).filter(Boolean).slice(-max);
  return items.length ? items : undefined;
}

/**
 * Strictly validate client diagnostic context. Accepts a JSON string or object and
 * returns serialized JSON (<= 8 KB) or null. Unknown keys are dropped; emails, phone
 * numbers and full ZIPs are scrubbed; audience/disability filter values are never kept.
 */
export function validateContext(raw) {
  let input = raw;
  if (typeof raw === "string") {
    if (!raw.trim() || raw.length > CONTEXT_MAX_INPUT) return null;
    try {
      input = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;

  const out = {};
  const v = ctxNum(input.v, 0, 1000);
  if (v !== undefined) out.v = v;

  if (input.route && typeof input.route === "object" && !Array.isArray(input.route)) {
    const r = input.route;
    const route = compact({
      path: ctxLocalPath(r.path),
      view: typeof r.view === "string" && /^[\w-]{1,40}$/.test(r.view.trim()) ? r.view.trim() : undefined,
      tpl: typeof r.tpl === "string" && /^[\w/:.-]{1,80}$/.test(r.tpl.trim()) ? r.tpl.trim() : undefined,
      query: ctxQuery(r.query),
    });
    if (route) out.route = route;
  }

  if (input.listing && typeof input.listing === "object" && !Array.isArray(input.listing)) {
    const id = str(input.listing.id, 80);
    const listing = compact({
      id: LISTING_ID_RE.test(id) ? id : undefined,
      name: input.listing.name ? scrubText(input.listing.name, 120) : undefined,
    });
    if (listing) out.listing = listing;
  }

  if (input.device && typeof input.device === "object" && !Array.isArray(input.device)) {
    const device = {};
    for (const [key, fn] of Object.entries(DEVICE_FIELDS)) {
      const val = fn(input.device[key]);
      if (val !== undefined) device[key] = val;
    }
    if (Object.keys(device).length) out.device = device;
  }

  const crumbs = ctxList(input.crumbs, 10, (c) => {
    if (!c || typeof c !== "object") return null;
    const k = typeof c.k === "string" ? scrubText(c.k, 40) : "";
    if (!k) return null;
    let val = c.v === undefined || c.v === null ? undefined : scrubText(c.v, 80);
    // Audience/disability filter changes are recorded only as "changed".
    // The pop-up's own marker ("audience=changed") is kept as is: it names no value.
    if (SENSITIVE_TEXT_RE.test(k) || (val && SENSITIVE_TEXT_RE.test(val)))
      val = val === "audience=changed" ? val : "changed";
    return compact({ t: ctxTime(c.t), k, v: val });
  });
  if (crumbs) out.crumbs = crumbs;

  const errors = ctxList(input.errors, 5, (e) => {
    if (!e || typeof e !== "object") return null;
    const msg = scrubText(e.msg, 200);
    if (!msg) return null;
    return compact({
      t: ctxTime(e.t),
      msg,
      src: ctxSourceRef(e.src),
      line: ctxNum(e.line, 0, 1e7),
      col: ctxNum(e.col, 0, 1e7),
    });
  });
  if (errors) out.errors = errors;

  const api = ctxList(input.api, 5, (a) => {
    if (!a || typeof a !== "object" || typeof a.path !== "string") return null;
    const path = a.path.trim().split(/[?#]/)[0];
    if (!path.startsWith("/api/") || !/^[\w/.:-]{5,120}$/.test(path)) return null;
    return compact({
      t: ctxTime(a.t),
      path,
      status: ctxNum(a.status, 0, 999),
      ms: ctxNum(a.ms, 0, 600000),
    });
  });
  if (api) out.api = api;

  if (!Object.keys(out).length) return null;

  // Stay under 8 KB: shed the oldest breadcrumbs, then api calls, then errors, then the query.
  let json = JSON.stringify(out);
  const shed = ["crumbs", "api", "errors"];
  while (byteLength(json) > CONTEXT_MAX_BYTES) {
    const key = shed.find((k) => Array.isArray(out[k]) && out[k].length);
    if (key) {
      out[key].shift();
      if (!out[key].length) delete out[key];
    } else if (out.route?.query) {
      delete out.route.query;
    } else if (out.listing?.name) {
      delete out.listing.name;
    } else {
      return null;
    }
    json = JSON.stringify(out);
  }
  return json;
}

/** Map the internal triage status to what testers and the public see. */
export function derivePublicStatus(status, plannedAt) {
  switch (status) {
    case "new":
      return "submitted";
    case "open":
      return plannedAt ? "planned" : "under_review";
    case "in_progress":
      return "in_progress";
    case "complete":
      return "shipped";
    case "closed":
      return "closed";
    case "wont_fix":
      return "wont_fix";
    default:
      return "submitted";
  }
}

/** Normalize "asnm-abc123" / "ABC123" to "ASNM-ABC123", or "" when it is not a ticket code. */
export function normalizeTicketCode(value) {
  const raw = String(value ?? "").trim().toUpperCase();
  const m = raw.match(/^(?:ASNM-)?([A-Z0-9]{4,10})$/);
  return m ? `ASNM-${m[1]}` : "";
}

/** Verify magic bytes match PNG, JPEG, or WebP so disguised scripts/HTML are rejected. */
export function detectImageType(bytes) {
  if (!bytes || bytes.length < 12) return null;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "image/png";
  }
  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  // WebP: RIFF .... WEBP
  if (
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp";
  }
  return null;
}

export function safeHttpsUrl(value, max = 500) {
  const raw = str(value, max);
  if (!raw) return "";
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "https:") return null;
    return parsed.toString().slice(0, max);
  } catch {
    return null;
  }
}

export function safePageUrl(value, max = 500) {
  const raw = str(value, max);
  if (!raw) return "";
  if (raw.startsWith("/") && !raw.startsWith("//")) return raw;
  return safeHttpsUrl(raw, max) || "";
}

function sanitizeFilename(name, ext) {
  const base = str(name, 160)
    .replace(/[^a-z0-9._-]+/gi, "-")
    .replace(/^-+|-+$/g, "");
  return base || `screenshot.${ext}`;
}

async function sha256Hex(bytes) {
  const buf = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(buf)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export function makeTicketCode() {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  let suffix = "";
  for (const b of bytes) suffix += alphabet[b % alphabet.length];
  return `ASNM-${suffix}`;
}

/**
 * Parse either multipart/form-data (with optional screenshot files) or application/json.
 * Returns { ok: true, fields, files } or { ok: false, status, error }.
 */
export async function parseFeedbackRequest(request) {
  const rawLength = Number(request.headers.get("content-length") || 0);
  if (Number.isFinite(rawLength) && rawLength > MAX_UPLOAD_BODY_BYTES) {
    return {
      ok: false,
      status: 413,
      error: "Submission is too large. Please keep total screenshots under 12 MB.",
    };
  }
  const contentType = (request.headers.get("content-type") || "").toLowerCase();
  if (contentType.includes("multipart/form-data")) {
    let form;
    try {
      form = await request.formData();
    } catch {
      return { ok: false, status: 400, error: "Could not read your feedback form." };
    }
    const fields = {};
    const captions = form.getAll("attachment_descriptions").map((v) => str(v, 240));
    const rawFiles = [];
    for (const [k, v] of form.entries()) {
      if (k === "attachments" || k === "screenshot" || k === "screenshots") {
        if (v && typeof v === "object" && typeof v.arrayBuffer === "function" && v.size > 0) {
          rawFiles.push(v);
        }
      } else if (k !== "attachment_descriptions") {
        fields[k] = typeof v === "string" ? v : "";
      }
    }
    if (rawFiles.length > MAX_ATTACHMENTS) {
      return {
        ok: false,
        status: 422,
        error: `Please attach at most ${MAX_ATTACHMENTS} screenshots.`,
      };
    }
    const files = [];
    let totalBytes = 0;
    for (let i = 0; i < rawFiles.length; i++) {
      const f = rawFiles[i];
      if (f.size > MAX_ATTACHMENT_BYTES) {
        return {
          ok: false,
          status: 413,
          error: "Each screenshot must be 5 MB or smaller.",
        };
      }
      totalBytes += f.size;
      if (totalBytes > MAX_TOTAL_ATTACHMENT_BYTES) {
        return {
          ok: false,
          status: 413,
          error: "Total screenshots must be 12 MB or smaller.",
        };
      }
      const bytes = new Uint8Array(await f.arrayBuffer());
      const detected = detectImageType(bytes);
      if (!detected || !ALLOWED_IMAGE_TYPES.has(detected)) {
        return {
          ok: false,
          status: 422,
          error: "Screenshots must be PNG, JPEG, or WebP images.",
        };
      }
      const ext = detected === "image/png" ? "png" : detected === "image/webp" ? "webp" : "jpg";
      const originalName = str(f.name, 200) || `screenshot-${i + 1}.${ext}`;
      files.push({
        original_file_name: originalName,
        file_name: sanitizeFilename(originalName, ext),
        file_type: detected,
        file_size_bytes: bytes.byteLength,
        file_hash: await sha256Hex(bytes),
        description: captions[i] || originalName,
        bytes,
      });
    }
    return { ok: true, fields, files };
  }

  let fields;
  try {
    fields = await request.json();
  } catch {
    return { ok: false, status: 400, error: "Could not read your feedback submission." };
  }
  if (!fields || typeof fields !== "object" || Array.isArray(fields)) {
    return { ok: false, status: 400, error: "Could not read your feedback submission." };
  }
  return { ok: true, fields, files: [] };
}

/**
 * Validate normalized fields against the feedback schema contract.
 * - intent (bug | feature | suggestion) maps to item_type (bug | enhancement).
 * - title is optional: derived from the description's first sentence when empty.
 * - sessionEmail (verified beta/admin session) always wins over a typed email.
 */
export function validateFeedbackInput(
  fields,
  { envName = "production", sessionEmail = "", reporterKind = "public", buildId = "" } = {},
) {
  const rawIntent = str(fields.intent, 20).toLowerCase();
  let intent;
  let itemType;
  if (rawIntent) {
    if (!INTENTS.has(rawIntent)) {
      return { ok: false, status: 422, error: "Choose a bug, a feature idea, or a suggestion." };
    }
    intent = rawIntent;
    itemType = INTENT_TO_ITEM_TYPE[intent];
  } else {
    itemType = str(fields.item_type || fields.type || "bug", 20).toLowerCase();
    if (!ITEM_TYPES.has(itemType)) {
      return { ok: false, status: 422, error: "Choose whether this is a bug or a suggestion." };
    }
    intent = ITEM_TYPE_TO_INTENT[itemType];
  }

  const description = str(fields.description, 4000);
  if (description.length < 5) {
    return { ok: false, status: 422, error: "Describe what happened or what you suggest." };
  }
  let title = str(fields.title, 100).replace(/\s+/g, " ");
  if (!title) title = deriveTitle(description, 100);
  if (title.length < 3) {
    return { ok: false, status: 422, error: "Add a short title (at least 3 characters)." };
  }

  const rawSource = str(fields.source, 40).toLowerCase();
  const source = SOURCES.has(rawSource) ? rawSource : "form";

  const rawSeverity = str(fields.severity || "medium", 20).toLowerCase();
  const severity =
    itemType === "enhancement"
      ? "low"
      : SEVERITIES.has(rawSeverity)
        ? rawSeverity
        : "medium";
  const priority = severity;

  const rawComponent = str(fields.component || "other", 40).toLowerCase();
  const component = COMPONENTS.has(rawComponent) ? rawComponent : "other";

  // Session email lock: a verified session's address cannot be replaced by fields.email.
  const lockedEmail = sessionEmail ? validEmail(str(sessionEmail, 200)) : "";
  const rawEmail = lockedEmail
    ? ""
    : str(fields.email || fields.reported_by_email, 200).replace(/^mailto:/i, "");
  let reportedByEmail = lockedEmail || "";
  if (rawEmail) {
    const valid = validEmail(rawEmail);
    if (!valid) {
      return { ok: false, status: 422, error: "Enter a valid email address, or leave it blank." };
    }
    reportedByEmail = valid;
  }

  const videoUrl = safeHttpsUrl(fields.video_url, 500);
  if (videoUrl === null) {
    return {
      ok: false,
      status: 422,
      error: "Video link must be a valid https:// address.",
    };
  }

  const rawListingId = str(fields.listing_id, 80);
  const listingId = LISTING_ID_RE.test(rawListingId) ? rawListingId : "";

  return {
    ok: true,
    value: {
      item_type: itemType,
      title,
      description,
      status: "new",
      priority,
      severity,
      reported_by_email: reportedByEmail || null,
      reported_by_name: str(fields.name || fields.reported_by_name, 100),
      component,
      environment: envName === "staging" ? "staging" : "production",
      page_url: safePageUrl(fields.page_url, 500) || null,
      listing_id: listingId || null,
      listing_name: str(fields.listing_name, 160) || null,
      browser_device: str(fields.browser_device, 240) || null,
      reproduction_steps: itemType === "bug" ? str(fields.reproduction_steps, 2000) || null : null,
      expected_result: itemType === "bug" ? str(fields.expected_result, 1000) || null : null,
      actual_result: itemType === "bug" ? str(fields.actual_result, 1000) || null : null,
      video_url: videoUrl || null,
      release_version: str(fields.release_version, 60) || APP_VERSION,
      intent,
      source,
      context_json: validateContext(fields.context ?? fields.context_json),
      reporter_kind: REPORTER_KINDS.has(reporterKind) ? reporterKind : "public",
      build_id: str(buildId, 80) || null,
    },
  };
}

/** Save feedback item and attachment metadata in D1 atomically. */
function isTicketCodeCollision(err) {
  const msg = String(err?.message || err || "");
  return /UNIQUE constraint failed/i.test(msg) && /ticket_code/i.test(msg);
}

const BASE_INSERT_COLUMNS = [
  "id", "ticket_code", "item_type", "title", "description", "status", "priority", "severity",
  "reported_by_email", "reported_by_name", "component", "environment",
  "page_url", "listing_id", "listing_name", "browser_device",
  "reproduction_steps", "expected_result", "actual_result", "video_url",
  "release_version", "created_at", "updated_at",
];
// Added by migration 0030; written only once the database has them (src/schema-probe.js).
const COMMUNITY_INSERT_COLUMNS = ["intent", "source", "context_json", "reporter_kind", "build_id"];

export async function createFeedbackItem(db, item, files = [], { codeGenerator = makeTicketCode } = {}) {
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  const maxAttempts = 5;

  const insertWith = async (extended) => {
    const columns = extended
      ? [...BASE_INSERT_COLUMNS, ...COMMUNITY_INSERT_COLUMNS]
      : BASE_INSERT_COLUMNS;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const ticketCode = codeGenerator();
      const row = {
        ...item,
        id,
        ticket_code: ticketCode,
        created_at: now,
        updated_at: now,
        intent: item.intent || ITEM_TYPE_TO_INTENT[item.item_type] || "bug",
        source: item.source || null,
        context_json: item.context_json || null,
        reporter_kind: item.reporter_kind || "public",
        build_id: item.build_id || null,
      };
      const statements = [
        db
          .prepare(
            `INSERT INTO feedback_items (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
          )
          .bind(...columns.map((c) => (row[c] === undefined ? null : row[c]))),
      ];

      const savedAttachments = [];
      for (const f of files) {
        const attachmentId = crypto.randomUUID();
        statements.push(
          db
            .prepare(
              `INSERT INTO feedback_attachments (
                attachment_id, bug_id, file_name, original_file_name, file_type,
                file_size_bytes, storage_path, file_hash, description, uploaded_by, uploaded_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .bind(
              attachmentId,
              id,
              f.file_name,
              f.original_file_name,
              f.file_type,
              f.file_size_bytes,
              null,
              f.file_hash,
              f.description || f.original_file_name,
              item.reported_by_name || (item.reported_by_email ? "beta-tester" : null),
              now,
            ),
        );
        savedAttachments.push({ attachment_id: attachmentId, ...f });
      }

      try {
        if (typeof db.batch === "function") {
          await db.batch(statements);
        } else {
          for (const stmt of statements) await stmt.run();
        }
        return {
          id,
          ticket_code: ticketCode,
          created_at: now,
          attachments: savedAttachments,
        };
      } catch (err) {
        if (attempt < maxAttempts && isTicketCodeCollision(err)) {
          continue;
        }
        throw err;
      }
    }
    throw new Error("Could not generate a unique feedback ticket code.");
  };

  return newerOrOlder(db, FEEDBACK_COMMUNITY, () => insertWith(true), () => insertWith(false));
}

/**
 * Public status list (moderated): ONLY rows an admin published (is_public = 1), and ONLY
 * moderated text (public_title, public_note). NEVER returns title, description,
 * listing_name, reported_by_email, context_json, assigned_to, root_cause, or resolution.
 */
export async function listPublicFeedback(db, { limit = 50, type = "", intent = "", status = "" } = {}) {
  const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 100);
  const clauses = ["f.is_public = 1"];
  const params = [];
  if (ITEM_TYPES.has(type)) {
    clauses.push("f.item_type = ?");
    params.push(type);
  }
  if (INTENTS.has(intent)) {
    clauses.push("f.intent = ?");
    params.push(intent);
  }
  if (STATUSES.has(status)) {
    clauses.push("f.status = ?");
    params.push(status);
  }
  return newerOrOlder(
    db,
    FEEDBACK_COMMUNITY,
    async () => {
      const { results } = await db
        .prepare(
          `SELECT
             f.ticket_code,
             f.item_type,
             f.intent,
             f.component,
             f.status,
             f.public_title,
             f.public_note,
             f.vote_count,
             f.fix_version,
             f.planned_at,
             f.created_at,
             f.updated_at,
             f.resolved_at,
             (SELECT count(*) FROM feedback_attachments a WHERE a.bug_id = f.id) AS attachment_count
           FROM feedback_items f
           WHERE ${clauses.join(" AND ")}
           ORDER BY f.vote_count DESC, f.created_at DESC
           LIMIT ?`,
        )
        .bind(...params, safeLimit)
        .all();
      return (results || []).map((r) => ({
        ticket_code: r.ticket_code,
        item_type: r.item_type,
        intent: r.intent,
        component: r.component,
        status: r.status,
        public_status: derivePublicStatus(r.status, r.planned_at),
        public_title: r.public_title,
        public_note: r.public_note,
        vote_count: Number(r.vote_count || 0),
        fix_version: r.fix_version,
        planned_at: r.planned_at,
        created_at: r.created_at,
        updated_at: r.updated_at,
        resolved_at: r.resolved_at,
        attachment_count: Number(r.attachment_count || 0),
      }));
    },
    // Before migration 0030 nothing can be published yet.
    async () => [],
  );
}

/**
 * Single ticket lookup by code (e.g. a reporter checking their own ticket).
 * Status fields always; moderated public_title/public_note/vote_count only when published.
 * NEVER returns raw reporter text, emails, or internal notes.
 */
export async function getPublicFeedbackByCode(db, ticketCode) {
  const code = normalizeTicketCode(ticketCode);
  if (!code) return null;
  const base = `f.ticket_code, f.item_type, f.component, f.status, f.fix_version,
    f.created_at, f.updated_at, f.resolved_at,
    (SELECT count(*) FROM feedback_attachments a WHERE a.bug_id = f.id) AS attachment_count`;
  const row = await newerOrOlder(
    db,
    FEEDBACK_COMMUNITY,
    () =>
      db
        .prepare(
          `SELECT ${base}, f.intent, f.planned_at, f.is_public, f.public_title, f.public_note, f.vote_count
           FROM feedback_items f WHERE f.ticket_code = ?`,
        )
        .bind(code)
        .first(),
    () =>
      db
        .prepare(`SELECT ${base} FROM feedback_items f WHERE f.ticket_code = ?`)
        .bind(code)
        .first(),
  );
  if (!row) return null;
  const isPublic = Number(row.is_public || 0) === 1 ? 1 : 0;
  const out = {
    ticket_code: row.ticket_code,
    item_type: row.item_type,
    intent: row.intent || ITEM_TYPE_TO_INTENT[row.item_type] || "bug",
    component: row.component,
    status: row.status,
    public_status: derivePublicStatus(row.status, row.planned_at),
    fix_version: row.fix_version ?? null,
    planned_at: row.planned_at ?? null,
    created_at: row.created_at,
    updated_at: row.updated_at,
    resolved_at: row.resolved_at ?? null,
    attachment_count: Number(row.attachment_count || 0),
    is_public: isPublic,
  };
  if (isPublic) {
    out.public_title = row.public_title;
    out.public_note = row.public_note ?? null;
    out.vote_count = Number(row.vote_count || 0);
  }
  return out;
}

export class FeedbackValidationError extends Error {
  constructor(message, code) {
    super(message);
    this.name = "FeedbackValidationError";
    this.status = 422;
    this.code = code;
  }
}

function patchFlag(v) {
  if (v === true || v === 1 || v === "1" || v === "true" || v === "on") return true;
  if (v === false || v === 0 || v === "0" || v === "false" || v === "off" || v === null) return false;
  throw new Error("flag-invalid");
}

const COMMUNITY_PATCH_KEYS = ["planned", "is_public", "public_title", "public_note"];

/**
 * Admin triage update (called only behind verified asnm_admin session).
 * Publishing (is_public) requires a moderated public_title (patched or already saved);
 * otherwise throws FeedbackValidationError (status 422).
 */
export async function updateFeedbackTriage(db, id, patch) {
  const needsCommunity = COMMUNITY_PATCH_KEYS.some((k) => patch[k] !== undefined);
  const select = (cols) =>
    db
      .prepare(`SELECT ${cols} FROM feedback_items WHERE id = ? OR ticket_code = ?`)
      .bind(id, id)
      .first();
  const baseCols = "id, status, resolved_at, closed_at, clickup_task_id";
  const existing = needsCommunity
    ? await select(`${baseCols}, is_public, public_title, planned_at`)
    : await newerOrOlder(
        db,
        FEEDBACK_COMMUNITY,
        () => select(`${baseCols}, is_public, public_title, planned_at`),
        () => select(baseCols),
      );
  if (!existing) return null;

  const updates = [];
  const params = [];
  const now = new Date().toISOString();

  if (patch.status !== undefined) {
    const s = str(patch.status, 20).toLowerCase();
    if (!STATUSES.has(s)) throw new Error("status-invalid");
    updates.push("status = ?");
    params.push(s);
    if (s === "complete" && !existing.resolved_at) {
      updates.push("resolved_at = ?");
      params.push(now);
    }
    if ((s === "closed" || s === "wont_fix") && !existing.closed_at) {
      updates.push("closed_at = ?");
      params.push(now);
    }
  }
  if (patch.priority !== undefined) {
    const p = str(patch.priority, 20).toLowerCase();
    if (!SEVERITIES.has(p)) throw new Error("priority-invalid");
    updates.push("priority = ?");
    params.push(p);
  }
  if (patch.severity !== undefined) {
    const sv = str(patch.severity, 20).toLowerCase();
    if (!SEVERITIES.has(sv)) throw new Error("severity-invalid");
    updates.push("severity = ?");
    params.push(sv);
  }
  for (const [col, max] of [
    ["assigned_to", 100],
    ["root_cause", 2000],
    ["resolution", 2000],
    ["fix_version", 60],
  ]) {
    if (patch[col] !== undefined) {
      updates.push(`${col} = ?`);
      params.push(str(patch[col], max) || null);
    }
  }
  if (patch.clickup_task_id !== undefined) {
    const raw = str(patch.clickup_task_id, 200);
    const taskId = raw ? normalizeClickupTaskId(raw) : null;
    if (raw && !taskId)
      throw new FeedbackValidationError(
        "Use a ClickUp task ID (like 86b2x7k) or a task link from app.clickup.com.",
        "clickup-invalid",
      );
    // An empty form value never clears an active in-flight ClickUp filing claim (`pending:*`).
    const isPendingClaim = String(existing.clickup_task_id || "").startsWith("pending:");
    if (taskId !== null || !isPendingClaim) {
      updates.push("clickup_task_id = ?");
      params.push(taskId);
    }
  }
  if (patch.planned !== undefined) {
    if (patchFlag(patch.planned)) {
      if (!existing.planned_at) {
        updates.push("planned_at = ?");
        params.push(now);
      }
    } else {
      updates.push("planned_at = ?");
      params.push(null);
    }
  }
  let publicTitle = existing.public_title ?? null;
  if (patch.public_title !== undefined) {
    publicTitle = str(patch.public_title, 140).replace(/\s+/g, " ") || null;
    updates.push("public_title = ?");
    params.push(publicTitle);
  }
  if (patch.public_note !== undefined) {
    updates.push("public_note = ?");
    params.push(str(patch.public_note, 1000) || null);
  }
  let isPublic = Number(existing.is_public || 0) === 1;
  if (patch.is_public !== undefined) {
    isPublic = patchFlag(patch.is_public);
    updates.push("is_public = ?");
    params.push(isPublic ? 1 : 0);
  }
  if (isPublic && !publicTitle) {
    throw new FeedbackValidationError(
      "Add a public title before publishing this item.",
      "public-title-required",
    );
  }
  if (!updates.length) return getAdminFeedback(db, existing.id);

  updates.push("updated_at = ?");
  params.push(now, existing.id);

  await db
    .prepare(`UPDATE feedback_items SET ${updates.join(", ")} WHERE id = ?`)
    .bind(...params)
    .run();

  return getAdminFeedback(db, existing.id);
}

/**
 * ClickUp task id from a bare id ("86b2x7k", "#86b2x7k", a custom id like "ASNM-42")
 * or a pasted task link (https://app.clickup.com/t/86b2x7k, .../t/<team>/ASNM-42).
 * Returns null when it is neither.
 */
export function normalizeClickupTaskId(value) {
  let v = str(value, 200);
  const link = v.match(/^https:\/\/app\.clickup\.com\/t\/(?:\d+\/)?([A-Za-z0-9_-]{1,60})\/?(?:[?#].*)?$/i);
  if (link) v = link[1];
  v = v.replace(/^#/, "");
  return /^[A-Za-z0-9][A-Za-z0-9_-]{0,59}$/.test(v) ? v : null;
}

/** The ClickUp link for a stored task id (only ever built from a normalized id). */
export function clickupTaskUrl(taskId) {
  const id = normalizeClickupTaskId(taskId);
  return id ? `https://app.clickup.com/t/${encodeURIComponent(id)}` : null;
}

// What the admin triage view reads. Admin-only: includes reporter email and context.
const ADMIN_BASE_COLS = `f.id, f.ticket_code, f.item_type, f.title, f.description, f.status,
  f.priority, f.severity, f.reported_by_email, f.reported_by_name, f.assigned_to, f.component,
  f.environment, f.page_url, f.listing_id, f.listing_name, f.browser_device,
  f.reproduction_steps, f.expected_result, f.actual_result, f.video_url, f.root_cause,
  f.resolution, f.release_version, f.fix_version, f.clickup_task_id, f.created_at,
  f.updated_at, f.resolved_at, f.closed_at,
  (SELECT count(*) FROM feedback_attachments a WHERE a.bug_id = f.id) AS attachment_count`;
const ADMIN_COMMUNITY_COLS = `f.intent, f.source, f.context_json, f.reporter_kind, f.build_id,
  f.is_public, f.public_title, f.public_note, f.planned_at, f.vote_count`;

function adminShape(row) {
  if (!row) return null;
  const rawClickupId = row.clickup_task_id && !String(row.clickup_task_id).startsWith("pending:")
    ? row.clickup_task_id
    : null;
  return {
    ...row,
    clickup_task_id: rawClickupId,
    intent: row.intent || ITEM_TYPE_TO_INTENT[row.item_type] || "bug",
    source: row.source ?? null,
    context_json: row.context_json ?? null,
    reporter_kind: row.reporter_kind || "tester",
    build_id: row.build_id ?? null,
    is_public: Number(row.is_public || 0) === 1 ? 1 : 0,
    public_title: row.public_title ?? null,
    public_note: row.public_note ?? null,
    planned_at: row.planned_at ?? null,
    vote_count: Number(row.vote_count || 0),
    attachment_count: Number(row.attachment_count || 0),
    video_url: safeHttpsUrl(row.video_url) || null,
    clickup_url: clickupTaskUrl(rawClickupId),
    public_status: derivePublicStatus(row.status, row.planned_at),
  };
}

async function adminAttachments(db, ids) {
  const byItem = new Map(ids.map((id) => [id, []]));
  if (!ids.length) return byItem;
  // D1 caps bound parameters at 100 per statement.
  for (let i = 0; i < ids.length; i += 90) {
    const chunk = ids.slice(i, i + 90);
    const { results } = await db
      .prepare(
        `SELECT attachment_id, bug_id, file_name, original_file_name, file_type, file_size_bytes,
                description, uploaded_at
         FROM feedback_attachments WHERE bug_id IN (${chunk.map(() => "?").join(", ")})
         ORDER BY uploaded_at`,
      )
      .bind(...chunk)
      .all();
    for (const a of results || []) {
      const { bug_id: bugId, ...rest } = a;
      byItem.get(bugId)?.push({ ...rest, file_size_bytes: Number(rest.file_size_bytes || 0) });
    }
  }
  return byItem;
}

/** Normalize the admin list filters; unknown values mean "all". */
export function adminFeedbackFilters(input = {}) {
  const get = (k) => {
    const v = typeof input.get === "function" ? input.get(k) : input[k];
    return str(v, 20).toLowerCase();
  };
  const intent = get("intent");
  const status = get("status");
  const reporter = get("reporter_kind") || get("audience");
  const published = get("published") || get("visibility");
  return {
    intent: INTENTS.has(intent) ? intent : "",
    status: STATUSES.has(status) ? status : "",
    reporter_kind: REPORTER_KINDS.has(reporter) ? reporter : "",
    published: ["1", "true", "published"].includes(published)
      ? "1"
      : ["0", "false", "unpublished"].includes(published)
        ? "0"
        : "",
  };
}

/**
 * Admin triage list (verified asnm_admin session only): newest first, filtered by intent,
 * status, reporter_kind and published. Each item carries its attachment metadata (never bytes).
 */
export async function listAdminFeedback(db, options = {}) {
  const f = adminFeedbackFilters(options);
  const limit = Math.min(Math.max(Number(options.limit) || 200, 1), 500);
  const build = (community) => {
    const clauses = [];
    const params = [];
    if (f.status) {
      clauses.push("f.status = ?");
      params.push(f.status);
    }
    if (community) {
      if (f.intent) {
        clauses.push("f.intent = ?");
        params.push(f.intent);
      }
      if (f.reporter_kind) {
        clauses.push("f.reporter_kind = ?");
        params.push(f.reporter_kind);
      }
      if (f.published) {
        clauses.push("f.is_public = ?");
        params.push(Number(f.published));
      }
    } else {
      // Before migration 0030: intent comes from item_type, everyone is a tester, nothing is published.
      if (f.intent === "bug") clauses.push("f.item_type = 'bug'");
      else if (f.intent === "suggestion") clauses.push("f.item_type = 'enhancement'");
      else if (f.intent) clauses.push("0");
      if (f.reporter_kind && f.reporter_kind !== "tester") clauses.push("0");
      if (f.published === "1") clauses.push("0");
    }
    return { where: clauses.length ? `WHERE ${clauses.join(" AND ")}` : "", params };
  };
  const run = async (community) => {
    const { where, params } = build(community);
    const cols = community ? `${ADMIN_BASE_COLS}, ${ADMIN_COMMUNITY_COLS}` : ADMIN_BASE_COLS;
    const { results } = await db
      .prepare(`SELECT ${cols} FROM feedback_items f ${where} ORDER BY f.created_at DESC LIMIT ?`)
      .bind(...params, limit)
      .all();
    return results || [];
  };
  const rows = await newerOrOlder(db, FEEDBACK_COMMUNITY, () => run(true), () => run(false));
  const attachments = await adminAttachments(db, rows.map((r) => r.id));
  return rows.map((r) => ({ ...adminShape(r), attachments: attachments.get(r.id) || [] }));
}

/** One item for the admin detail view, by id or ticket code, with attachment metadata. */
export async function getAdminFeedback(db, idOrCode) {
  const key = str(idOrCode, 80);
  if (!key) return null;
  const code = normalizeTicketCode(key) || key;
  const select = (cols) =>
    db
      .prepare(`SELECT ${cols} FROM feedback_items f WHERE f.id = ? OR f.ticket_code = ?`)
      .bind(key, code)
      .first();
  const row = await newerOrOlder(
    db,
    FEEDBACK_COMMUNITY,
    () => select(`${ADMIN_BASE_COLS}, ${ADMIN_COMMUNITY_COLS}`),
    () => select(ADMIN_BASE_COLS),
  );
  if (!row) return null;
  const attachments = await adminAttachments(db, [row.id]);
  return { ...adminShape(row), attachments: attachments.get(row.id) || [] };
}

/** Counts for the /admin home card and the triage summary: by status, plus published. */
export async function adminFeedbackCounts(db) {
  const counts = { total: 0, published: 0 };
  for (const s of STATUSES) counts[s] = 0;
  const { results } = await db
    .prepare("SELECT status, count(*) AS n FROM feedback_items GROUP BY status")
    .all();
  for (const r of results || []) {
    const n = Number(r.n || 0);
    counts.total += n;
    if (STATUSES.has(r.status)) counts[r.status] = n;
  }
  counts.published = await newerOrOlder(
    db,
    FEEDBACK_COMMUNITY,
    async () =>
      Number(
        (await db.prepare("SELECT count(*) AS n FROM feedback_items WHERE is_public = 1").first())?.n || 0,
      ),
    async () => 0,
  );
  return counts;
}

/**
 * Emails validated screenshots directly to the team intake inbox via Resend
 * (zero extra Worker secrets or R2 buckets required).
 */
export async function emailFeedbackScreenshots(env, record, item, attachments = []) {
  if (!attachments.length || !mailConfigured(env)) return false;
  const tag = item.item_type === "bug" ? "Bug" : "Suggestion";
  const lines = [
    `Ticket: ${record.ticket_code}`,
    `Type: ${tag}`,
    `Title: ${item.title}`,
    `Component: ${item.component}`,
    `Severity: ${item.severity}`,
    `Environment: ${item.environment} (${item.release_version})`,
    item.listing_name ? `Listing: ${item.listing_name} (${item.listing_id || ""})` : null,
    item.page_url ? `Page: ${item.page_url}` : null,
    item.browser_device ? `Device: ${item.browser_device}` : null,
    item.reported_by_email ? `Reporter: ${item.reported_by_name ? `${item.reported_by_name} ` : ""}<${item.reported_by_email}>` : null,
    "",
    item.description,
    "",
    "Attached screenshots:",
    ...attachments.map((a, i) => `${i + 1}. ${a.original_file_name}${a.description && a.description !== a.original_file_name ? ` — ${a.description}` : ""}`),
  ].filter((l) => l !== null);

  await sendMail(env, {
    from: intakeFrom(env),
    to: intakeInbox(env),
    replyTo: item.reported_by_email || undefined,
    subject: `[${record.ticket_code}] ${tag} screenshots: ${item.title}`,
    text: lines.join("\n"),
    attachments: attachments.map((a) => ({
      filename: a.file_name,
      content: a.bytes,
      contentType: a.file_type,
    })),
    idempotencyKey: `feedback-att:${record.id}`,
    tags: {
      brand: "asnm",
      kind: "beta-feedback-attachments",
    },
  });
  return true;
}
