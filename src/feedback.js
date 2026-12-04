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

export const APP_VERSION = "0.9.0-beta";

export const ITEM_TYPES = new Set(["bug", "enhancement"]);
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

/** Validate normalized fields against the feedback schema contract. */
export function validateFeedbackInput(fields, { envName = "production", sessionEmail = "" } = {}) {
  const itemType = str(fields.item_type || fields.type || "bug", 20).toLowerCase();
  if (!ITEM_TYPES.has(itemType)) {
    return { ok: false, status: 422, error: "Choose whether this is a bug or a suggestion." };
  }
  const title = str(fields.title, 100);
  if (title.length < 3) {
    return { ok: false, status: 422, error: "Add a short title (at least 3 characters)." };
  }
  const description = str(fields.description, 4000);
  if (description.length < 5) {
    return { ok: false, status: 422, error: "Describe what happened or what you suggest." };
  }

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

  const rawEmail = str(fields.email || fields.reported_by_email || sessionEmail, 200).replace(/^mailto:/i, "");
  let reportedByEmail = "";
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
    },
  };
}

/** Save feedback item and attachment metadata in D1 atomically. */
function isTicketCodeCollision(err) {
  const msg = String(err?.message || err || "");
  return /UNIQUE constraint failed/i.test(msg) && /ticket_code/i.test(msg);
}

export async function createFeedbackItem(db, item, files = [], { codeGenerator = makeTicketCode } = {}) {
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  const maxAttempts = 5;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const ticketCode = codeGenerator();
    const statements = [
      db
        .prepare(
          `INSERT INTO feedback_items (
            id, ticket_code, item_type, title, description, status, priority, severity,
            reported_by_email, reported_by_name, component, environment,
            page_url, listing_id, listing_name, browser_device,
            reproduction_steps, expected_result, actual_result, video_url,
            release_version, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          id,
          ticketCode,
          item.item_type,
          item.title,
          item.description,
          item.status,
          item.priority,
          item.severity,
          item.reported_by_email,
          item.reported_by_name,
          item.component,
          item.environment,
          item.page_url,
          item.listing_id,
          item.listing_name,
          item.browser_device,
          item.reproduction_steps,
          item.expected_result,
          item.actual_result,
          item.video_url,
          item.release_version,
          now,
          now,
        ),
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
}

/**
 * Tester-visible status list: NEVER returns emails, assignee, root_cause, resolution,
 * or unmoderated reporter free text (title, listing_name).
 */
export async function listPublicFeedback(db, { limit = 50, type = "", status = "" } = {}) {
  const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 100);
  const clauses = [];
  const params = [];
  if (ITEM_TYPES.has(type)) {
    clauses.push("f.item_type = ?");
    params.push(type);
  }
  if (STATUSES.has(status)) {
    clauses.push("f.status = ?");
    params.push(status);
  }
  const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
  const { results } = await db
    .prepare(
      `SELECT
         f.ticket_code,
         f.item_type,
         f.component,
         f.status,
         f.severity,
         f.release_version,
         f.fix_version,
         f.created_at,
         f.updated_at,
         f.resolved_at,
         f.closed_at,
         (SELECT count(*) FROM feedback_attachments a WHERE a.bug_id = f.id) AS attachment_count
       FROM feedback_items f
       ${where}
       ORDER BY f.created_at DESC
       LIMIT ?`,
    )
    .bind(...params, safeLimit)
    .all();
  return results || [];
}

/** Admin triage update (called only behind verified asnm_admin session). */
export async function updateFeedbackTriage(db, id, patch) {
  const existing = await db
    .prepare("SELECT id, status, resolved_at, closed_at FROM feedback_items WHERE id = ? OR ticket_code = ?")
    .bind(id, id)
    .first();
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
  if (!updates.length) return existing;

  updates.push("updated_at = ?");
  params.push(now, existing.id);

  await db
    .prepare(`UPDATE feedback_items SET ${updates.join(", ")} WHERE id = ?`)
    .bind(...params)
    .run();

  return db.prepare("SELECT * FROM feedback_items WHERE id = ?").bind(existing.id).first();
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
