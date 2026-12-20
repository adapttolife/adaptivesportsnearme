// Automatic ClickUp bug/feedback filing for /beta-form, /feedback, and /api/feedback.
//
// - Opt-in via two runtime bindings:
//     CLICKUP_TOKEN             (Worker secret; personal API token, raw Authorization header)
//     CLICKUP_FEEDBACK_LIST_ID  (numeric ClickUp list ID in wrangler vars; "" on staging/previews)
// - Staging & preview isolation: non-production environments (ENV_NAME !== "production") NEVER
//   file to ClickUp unless CLICKUP_ALLOW_NON_PROD="true" is explicitly set, and production
//   requires a canonical site hostname so version preview URLs never pollute the live tracker.
// - Uses native ClickUp fields only (markdown_description, priority, tags) — no custom fields
//   required, so it works on any list and plan without custom field IDs or quota limits.
// - Privacy rule (matches intake and notice emails): diagnostic context_json stays strictly in
//   D1 feedback_items and is NEVER copied to ClickUp. ClickUp links back to /admin/feedback/:code.
// - Deduplication & fail-open: acquires a short-lived D1 claim (`pending:<epoch_ms>`) before
//   calling ClickUp so concurrent submits/retries cannot create duplicate tasks, uploads up to 3
//   screenshots in parallel within Cloudflare's waitUntil budget, and logs redacted failure
//   summaries into send_failures so reporter submissions never fail.

import { clickupTaskUrl, normalizeClickupTaskId } from "./feedback.js";
import { recordSendFailure } from "./mail-ledger.js";

export const CLICKUP_API = "https://api.clickup.com/api/v2";
export const CLICKUP_TASK_TIMEOUT_MS = 8_000;
export const CLICKUP_ATTACHMENT_TIMEOUT_MS = 8_000;
export const CLICKUP_CLAIM_TTL_MS = 60_000;

const LIST_ID_RE = /^\d{6,24}$/;
const DEFAULT_ORIGIN = "https://adaptivesportsnearme.com";
const PROD_HOSTS = new Set([
  "adaptivesportsnearme.com",
  "www.adaptivesportsnearme.com",
]);

// ClickUp native priority scale: 1 = Urgent, 2 = High, 3 = Normal, 4 = Low.
const SEVERITY_TO_PRIORITY = {
  critical: 1,
  high: 2,
  medium: 3,
  low: 4,
};

const INTENT_LABELS = {
  bug: "Bug report",
  feature: "Feature request",
  suggestion: "Suggestion",
};

function cleanToken(env) {
  return String((env && env.CLICKUP_TOKEN) || "").trim();
}

export function clickupFeedbackListId(env) {
  const raw = String((env && env.CLICKUP_FEEDBACK_LIST_ID) || "").trim();
  return LIST_ID_RE.test(raw) ? raw : "";
}

/**
 * True only when CLICKUP_TOKEN and a numeric CLICKUP_FEEDBACK_LIST_ID are configured,
 * ENV_NAME is "production" (or CLICKUP_ALLOW_NON_PROD === "true" for explicit dev testing),
 * and (in production) the request is on one of the site's own hostnames so version preview
 * URLs carrying production vars never file tasks into the live ClickUp tracker.
 */
export function clickupFeedbackConfigured(env, url) {
  if (!cleanToken(env) || !clickupFeedbackListId(env)) return false;
  const envName = String((env && env.ENV_NAME) || "production");
  if (envName !== "production") {
    return String((env && env.CLICKUP_ALLOW_NON_PROD) || "").toLowerCase() === "true";
  }
  if (url) {
    try {
      const host = typeof url === "string" ? new URL(url).hostname : url.hostname;
      if (!host || !PROD_HOSTS.has(host)) return false;
    } catch {
      return false;
    }
  }
  return true;
}

function safeOrigin(origin) {
  if (typeof origin === "string" && origin.trim()) {
    try {
      const u = new URL(origin.trim());
      if (u.protocol === "https:") return u.origin;
      if (
        u.protocol === "http:" &&
        (u.hostname === "127.0.0.1" || u.hostname === "localhost")
      ) {
        return u.origin;
      }
    } catch {
      /* fall through */
    }
  }
  return DEFAULT_ORIGIN;
}

function oneLine(value, max = 200) {
  return String(value ?? "")
    .replace(/[\r\n]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

function cleanTag(value) {
  return String(value ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9:_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
}

function formatBytes(n) {
  const bytes = Number(n || 0);
  if (!Number.isFinite(bytes) || bytes <= 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * Strip HTML tags and redact secrets, bearer tokens, emails, and query strings from
 * any upstream error message or thrown exception before logging or saving to send_failures.
 */
export function sanitizeDiagnostic(value, max = 120) {
  const cleaned = String(value ?? "")
    .replace(/<[^>]*>/g, " ")
    .replace(/pk_[A-Za-z0-9_]+/g, "[redacted]")
    .replace(/\bBearer\s+\S+/gi, "Bearer [redacted]")
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "[redacted]")
    .replace(/(https?:\/\/[^\s?#]+)\?[^\s]*/gi, "$1?[redacted]");
  return oneLine(cleaned, max);
}

/**
 * Redact and summarize an upstream ClickUp error response so raw HTML, echoed tokens,
 * or sensitive substrings never reach console logs or send_failures.
 */
export function summarizeClickupError(status, rawText = "") {
  const code = Number(status) || 0;
  let ecode = "";
  let msg = "";
  if (typeof rawText === "string" && rawText.trim().startsWith("{")) {
    try {
      const parsed = JSON.parse(rawText);
      if (typeof parsed?.ECODE === "string" && /^[A-Z0-9_]{2,32}$/.test(parsed.ECODE)) {
        ecode = parsed.ECODE;
      }
      if (typeof parsed?.err === "string") {
        msg = sanitizeDiagnostic(parsed.err, 120);
      }
    } catch {
      /* ignore non-JSON body */
    }
  }
  const parts = [`HTTP ${code || "ERR"}`];
  if (ecode) parts.push(ecode);
  if (msg) parts.push(msg);
  return parts.join(" ");
}

/**
 * Build the ClickUp task payload for a feedback report.
 * Pure function — never reads env or network, and strictly excludes context_json.
 */
export function buildClickupFeedbackPayload(record, item, attachments = [], { origin } = {}) {
  const ticketCode = oneLine(record?.ticket_code || item?.ticket_code || "ASNM-ITEM", 32);
  const title = oneLine(item?.title || "Feedback report", 160);
  const name = oneLine(`[${ticketCode}] ${title}`, 200);

  const intent = String(item?.intent || (item?.item_type === "bug" ? "bug" : "suggestion")).toLowerCase();
  const intentLabel = INTENT_LABELS[intent] || (item?.item_type === "bug" ? "Bug report" : "Suggestion");
  const severity = String(item?.severity || "medium").toLowerCase();
  const component = String(item?.component || "other").toLowerCase();
  const envName = String(item?.environment || "production").toLowerCase();
  const base = safeOrigin(origin);
  const encodedCode = encodeURIComponent(ticketCode);
  const adminUrl = `${base}/admin/feedback/${encodedCode}`;
  const statusUrl = `${base}/feedback/${encodedCode}`;

  const versionParts = [
    oneLine(item?.release_version || "", 60),
    item?.build_id && item.build_id !== item.release_version
      ? `build ${oneLine(item.build_id, 80)}`
      : "",
  ].filter(Boolean);

  const reporterParts = [
    oneLine(item?.reported_by_name || "", 100),
    item?.reported_by_email ? `<${oneLine(item.reported_by_email, 200)}>` : "",
  ].filter(Boolean);
  const reporterKind = oneLine(item?.reporter_kind || "", 30);
  const reporterLine = reporterParts.length
    ? `${reporterParts.join(" ")}${reporterKind ? ` (${reporterKind})` : ""}`
    : reporterKind
      ? `Anonymous (${reporterKind})`
      : "";

  const listingLine = item?.listing_name
    ? `${oneLine(item.listing_name, 160)}${item?.listing_id ? ` (\`${oneLine(item.listing_id, 80)}\`)` : ""}`
    : item?.listing_id
      ? `\`${oneLine(item.listing_id, 80)}\``
      : "";

  const metaRows = [
    ["Ticket", `\`${ticketCode}\` · [Admin triage](${adminUrl}) · [Status](${statusUrl})`],
    ["Kind", intentLabel],
    ["Severity", severity],
    ["Component", component],
    ["Environment", `${envName}${versionParts.length ? ` (${versionParts.join(", ")})` : ""}`],
    ["Source", oneLine(item?.source || "", 40)],
    ["Listing", listingLine],
    ["Page", oneLine(item?.page_url || "", 500)],
    ["Device", oneLine(item?.browser_device || "", 240)],
    ["Video", oneLine(item?.video_url || "", 500)],
    ["Reporter", reporterLine],
  ].filter(([, v]) => v);

  const sections = [metaRows.map(([k, v]) => `**${k}:** ${v}`).join("\n")];

  const description = String(item?.description || "").trim();
  if (description) {
    sections.push(`### Description\n\n${description}`);
  }

  if (item?.item_type === "bug") {
    const repro = String(item?.reproduction_steps || "").trim();
    const expected = String(item?.expected_result || "").trim();
    const actual = String(item?.actual_result || "").trim();
    if (repro) sections.push(`### Steps to reproduce\n\n${repro}`);
    if (expected) sections.push(`### Expected result\n\n${expected}`);
    if (actual) sections.push(`### Actual result\n\n${actual}`);
  }

  const attList = Array.isArray(attachments) && attachments.length
    ? attachments
    : Array.isArray(item?.attachments) && item.attachments.length
      ? item.attachments
      : [];
  if (attList.length) {
    const hasBinary = attList.some((a) => a?.bytes instanceof Uint8Array && a.bytes.byteLength > 0);
    const lines = attList.map((a, idx) => {
      const label = oneLine(a?.original_file_name || a?.file_name || `screenshot-${idx + 1}`, 120);
      const size = formatBytes(a?.file_size_bytes);
      return `${idx + 1}. ${label}${size ? ` (${size})` : ""}`;
    });
    const note = hasBinary
      ? "Uploaded as ClickUp attachments below (also emailed to hello@)."
      : "Original files were emailed to hello@ on submission.";
    sections.push(`### Screenshots (${attList.length})\n\n${lines.join("\n")}\n\n_${note}_`);
  }

  sections.push(
    `---\n\nAuto-filed from Adaptive Sports Near Me feedback. Diagnostic context stays in D1 — open [Admin triage](${adminUrl}) to inspect it or publish to the community board.`,
  );

  const tags = [
    "asnm-feedback",
    cleanTag(intent),
    component ? `component:${cleanTag(component)}` : "",
    severity ? `severity:${cleanTag(severity)}` : "",
    envName === "staging" ? "env:staging" : "",
  ].filter(Boolean);

  return {
    name,
    markdown_description: sections.join("\n\n"),
    priority: SEVERITY_TO_PRIORITY[severity] || 3,
    tags: [...new Set(tags)],
    notify_all: false,
  };
}

/**
 * Perform an upstream fetch AND read its response body under a single AbortController timeout
 * so stalled response streams are bounded too.
 */
async function fetchTextWithTimeout(fetchImpl, url, init, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, {
      ...init,
      redirect: "manual",
      signal: controller.signal,
    });
    let text = "";
    try {
      text = await res.text();
    } catch {
      text = "";
    }
    return { ok: res.ok, status: res.status, text };
  } finally {
    clearTimeout(timer);
  }
}

async function acquireFilingClaim(db, itemId, claim, nowMs) {
  if (!db || !itemId) return { acquired: true, tracked: false };
  try {
    const nowIso = new Date(nowMs).toISOString();
    const expiredBefore = nowMs - CLICKUP_CLAIM_TTL_MS;
    const res = await db
      .prepare(
        `UPDATE feedback_items
         SET clickup_task_id = ?, updated_at = ?
         WHERE id = ?
           AND (
             clickup_task_id IS NULL
             OR clickup_task_id = ''
             OR (
               clickup_task_id LIKE 'pending:%'
               AND CAST(substr(clickup_task_id, 9) AS INTEGER) < ?
             )
           )`,
      )
      .bind(claim, nowIso, itemId, expiredBefore)
      .run();
    const changes = Number(res?.meta?.changes ?? res?.changes ?? 0);
    return { acquired: changes > 0, tracked: true };
  } catch (err) {
    console.error("feedback clickup claim acquire failed:", oneLine(err?.message || err, 120));
    return { acquired: false, tracked: true, error: err };
  }
}

async function releaseFilingClaim(db, itemId, claim) {
  if (!db || !itemId || !claim) return;
  try {
    const nowIso = new Date().toISOString();
    await db
      .prepare(
        `UPDATE feedback_items
         SET clickup_task_id = NULL, updated_at = ?
         WHERE id = ? AND clickup_task_id = ?`,
      )
      .bind(nowIso, itemId, claim)
      .run();
  } catch (err) {
    console.error("feedback clickup claim release failed:", oneLine(err?.message || err, 120));
  }
}

async function persistClickupTaskId(db, itemId, taskId, claim) {
  if (!db || !itemId || !taskId) return false;
  try {
    const now = new Date().toISOString();
    const res = await db
      .prepare(
        `UPDATE feedback_items
         SET clickup_task_id = ?, updated_at = ?
         WHERE id = ?
           AND (clickup_task_id = ? OR clickup_task_id IS NULL OR clickup_task_id = '')`,
      )
      .bind(taskId, now, itemId, claim || "")
      .run();
    return Number(res?.meta?.changes ?? res?.changes ?? 0) > 0;
  } catch (err) {
    console.error("feedback clickup_task_id D1 update failed:", oneLine(err?.message || err, 120));
    return false;
  }
}

async function uploadAttachment(fetchImpl, token, taskId, file, timeoutMs) {
  const form = new FormData();
  const blob = new Blob([file.bytes], {
    type: file.file_type || "application/octet-stream",
  });
  form.append(
    "attachment",
    blob,
    oneLine(file.file_name || "screenshot.png", 120) || "screenshot.png",
  );
  const res = await fetchTextWithTimeout(
    fetchImpl,
    `${CLICKUP_API}/task/${encodeURIComponent(taskId)}/attachment`,
    {
      method: "POST",
      headers: {
        // ClickUp personal API tokens go in Authorization raw (a "Bearer " prefix 401s).
        Authorization: token,
      },
      body: form,
    },
    timeoutMs,
  );
  if (!res.ok) {
    return { ok: false, status: res.status, error: summarizeClickupError(res.status, res.text) };
  }
  return { ok: true };
}

/**
 * Create a ClickUp task for a feedback submission, persist its task ID into D1
 * (feedback_items.clickup_task_id), and upload any attached screenshots in parallel.
 * Never throws; logs redacted diagnostics and records failures in send_failures so
 * reporter submissions are never lost.
 */
export async function fileFeedbackToClickup(
  env,
  record,
  item,
  attachments = [],
  {
    origin,
    url,
    fetchImpl = fetch,
    taskTimeoutMs = CLICKUP_TASK_TIMEOUT_MS,
    attachmentTimeoutMs = CLICKUP_ATTACHMENT_TIMEOUT_MS,
    nowMs = Date.now(),
  } = {},
) {
  if (!clickupFeedbackConfigured(env, url)) {
    return { ok: false, skipped: true };
  }
  const token = cleanToken(env);
  const listId = clickupFeedbackListId(env);
  const ticketCode = oneLine(record?.ticket_code || item?.ticket_code || "", 32);
  const target = `clickup:list:${listId}`;

  // Atomic claim prevents concurrent auto-file / admin retries from creating duplicate tasks.
  const claim = record?.id ? `pending:${Math.floor(nowMs)}` : null;
  if (record?.id && env?.DB) {
    const claimed = await acquireFilingClaim(env.DB, record.id, claim, nowMs);
    if (!claimed.acquired) {
      if (claimed.error) {
        const msg = `ticket ${ticketCode}: failed to acquire ClickUp filing claim`;
        await recordSendFailure(env, "asnm-feedback-clickup", target, msg);
        return { ok: false, error: msg };
      }
      return { ok: false, skipped: true, already_claimed: true };
    }
  }

  const payload = buildClickupFeedbackPayload(record, item, attachments, { origin });
  const headers = {
    Authorization: token,
    "Content-Type": "application/json",
  };

  let res;
  try {
    res = await fetchTextWithTimeout(
      fetchImpl,
      `${CLICKUP_API}/list/${encodeURIComponent(listId)}/task`,
      { method: "POST", headers, body: JSON.stringify(payload) },
      taskTimeoutMs,
    );
  } catch (err) {
    await releaseFilingClaim(env?.DB, record?.id, claim);
    const msg = `ticket ${ticketCode}: ${sanitizeDiagnostic(err?.message || err, 160)}`.trim();
    console.error("feedback ClickUp create failed:", msg);
    await recordSendFailure(env, "asnm-feedback-clickup", target, msg);
    return { ok: false, error: msg };
  }

  // If ClickUp rejects optional metadata (e.g. tag/priority constraint on a list), retry once
  // with the minimal task body so the report itself is never dropped.
  let usedBareFallback = false;
  let initialRejectSummary = "";
  if (res.status === 400 || res.status === 422) {
    initialRejectSummary = summarizeClickupError(res.status, res.text);
    console.warn("feedback ClickUp create rejected metadata, retrying bare:", initialRejectSummary);
    try {
      res = await fetchTextWithTimeout(
        fetchImpl,
        `${CLICKUP_API}/list/${encodeURIComponent(listId)}/task`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({
            name: payload.name,
            markdown_description: payload.markdown_description,
            notify_all: false,
          }),
        },
        taskTimeoutMs,
      );
      usedBareFallback = true;
    } catch (err) {
      await releaseFilingClaim(env?.DB, record?.id, claim);
      const msg = `ticket ${ticketCode}: bare retry failed: ${sanitizeDiagnostic(err?.message || err, 160)}`.trim();
      console.error("feedback ClickUp bare retry failed:", msg);
      await recordSendFailure(env, "asnm-feedback-clickup", target, msg);
      return { ok: false, error: msg };
    }
  }

  if (!res.ok) {
    await releaseFilingClaim(env?.DB, record?.id, claim);
    const summary = summarizeClickupError(res.status, res.text);
    const msg = `ticket ${ticketCode}: ${summary}`.trim();
    console.error("feedback ClickUp create error:", msg);
    await recordSendFailure(env, "asnm-feedback-clickup", target, msg);
    return { ok: false, status: res.status, error: msg };
  }

  let body = null;
  try {
    body = JSON.parse(res.text);
  } catch {
    body = null;
  }

  const taskId = normalizeClickupTaskId(body?.id);
  if (!taskId) {
    await releaseFilingClaim(env?.DB, record?.id, claim);
    const msg = `ticket ${ticketCode}: ClickUp returned no valid task id`;
    console.error("feedback ClickUp missing task id:", msg);
    await recordSendFailure(env, "asnm-feedback-clickup", target, msg);
    return { ok: false, error: msg };
  }

  if (usedBareFallback && initialRejectSummary) {
    await recordSendFailure(
      env,
      "asnm-feedback-clickup-fallback",
      `clickup:task:${taskId}`,
      `ticket ${ticketCode}: created via bare fallback after ${initialRejectSummary}`,
    );
  }

  let savedToDb = false;
  if (record?.id && env?.DB) {
    savedToDb = await persistClickupTaskId(env.DB, record.id, taskId, claim);
    if (!savedToDb) {
      // Do NOT release the pending claim here: ClickUp already created taskId, so releasing
      // the claim would let an immediate retry create a duplicate task. The operator sees taskId
      // in send_failures (asnm-feedback-clickup-link) and can link it in /admin/feedback.
      const msg = `ticket ${ticketCode}: created ClickUp task ${taskId} but failed to persist clickup_task_id`;
      console.error("feedback ClickUp link persist failed:", msg);
      await recordSendFailure(env, "asnm-feedback-clickup-link", `clickup:task:${taskId}`, msg);
    }
  }

  const binaryFiles = (Array.isArray(attachments) ? attachments : []).filter(
    (f) => f?.bytes instanceof Uint8Array && f.bytes.byteLength > 0,
  );
  let uploadedAttachments = 0;
  const failedAttachments = [];
  if (binaryFiles.length) {
    const results = await Promise.allSettled(
      binaryFiles.map(async (file) => {
        const up = await uploadAttachment(fetchImpl, token, taskId, file, attachmentTimeoutMs);
        return { file, up };
      }),
    );
    for (let i = 0; i < results.length; i += 1) {
      const file = binaryFiles[i];
      const fileName = oneLine(file.file_name || "file", 120) || "file";
      const settled = results[i];
      if (settled.status === "fulfilled" && settled.value.up.ok) {
        uploadedAttachments += 1;
      } else {
        const reason =
          settled.status === "fulfilled"
            ? settled.value.up.error
            : sanitizeDiagnostic(settled.reason?.message || settled.reason, 160);
        const msg = `ticket ${ticketCode} (${fileName}): ${reason}`;
        console.error("feedback ClickUp attachment upload failed:", msg);
        failedAttachments.push(fileName);
        await recordSendFailure(
          env,
          "asnm-feedback-clickup-attachment",
          `clickup:task:${taskId}`,
          msg,
        );
      }
    }
  }

  return {
    ok: true,
    task_id: taskId,
    task_url: clickupTaskUrl(taskId),
    saved_to_db: savedToDb,
    fallback: usedBareFallback,
    uploaded_attachments: uploadedAttachments,
    failed_attachments: failedAttachments,
  };
}
