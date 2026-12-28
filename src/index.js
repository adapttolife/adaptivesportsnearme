import { servePage, robotsTxt, sitemapXml } from "./pages.js";
import { safeNewsletterSubscribe } from "./newsletter.js";
import {
  queueFormConfirmation,
  sendAdminLoginLink,
  sendBetaTesterInvitation,
  sendBetaLoginLink,
  sendOrganizationLoginLink,
  sendProfileLoginLink,
} from "./email.js";
import { intakeInbox, notifyIntake } from "./intake.js";
import { handleUnsubscribe, setNewsletterTopic } from "./unsubscribe.js";
import { handleResendEvents } from "./resend-events.js";
import { mailAllowed, mailConfigured } from "./mail-transport.js";
import { recordSendFailure } from "./mail-ledger.js";
import { signInLinkLimited, SIGN_IN_LIMITED_MESSAGE } from "./signin-limit.js";
import { FORM_LIMIT, ipKey, limitsDb, recordLimit, takeHitOr } from "./rate-limit.js";
import { renderBetaLandingHtml } from "./beta-landing.js";
// Adaptive Sports Near Me — Worker entry.
// Serves the static site (env.ASSETS), the D1-backed directory API, the admin
// review surface, and the cron maintenance pipeline (validate + enrich lanes).
//   POST /api/subscribe        -> Resend segment contact + ASNM Topic + the welcome
//   GET|POST /unsubscribe      -> signed one click unsubscribe (ASNM Topic only)
//   POST /api/resend-events    -> Resend delivery webhook (Svix signed)
//   POST /api/submit-program   -> shared intake (hello@ notice) + D1 submissions (new program or a fix to a listing)
//   POST /api/submit-event     -> the same path for a suggested event
//   GET  /api/config           -> env name + prelaunch flag (front-end gate), umami_website_id in production
//   GET  /api/feedback, /api/feedback/:code -> community board (published items only) and one ticket's status
//   POST /api/feedback/:code/vote  -> "Me too" (session email, or a Turnstile-minted signed cookie; VOTE_LIMITER)
//   POST /api/feedback/:code/watch -> "Email me when this ships" (session email, or double opt-in)
//   GET|POST /api/feedback/watch/confirm|unsubscribe -> signed watcher links (src/feedback-community.js)
//   GET  /a/script.js, POST /a/api/send -> first-party Umami proxy (src/analytics-proxy.js); 204 when off
//   GET  /api/listings         -> cached slim snapshot the site's lists and maps load first
//   GET  /api/directory        -> cached full public snapshot for client filters/maps
//   GET  /api/programs         -> directory list (sport/state/q + zip/city/lat-lng nearby, paged)
//   POST /api/programs         -> create a program for the signed-in organization's public listing
//   PATCH|PUT /api/programs/:id -> update an owned program
//   POST /api/events           -> create an event for the signed-in organization's public listing
//   PATCH|PUT /api/events/:id  -> update an owned event
//   GET  /, /programs/:id, /sports/:key, /states/:st, /grants, /events, ... -> the site's
//                                 pages: one app shell (public/index.html + public/app/) with
//                                 each page's own title, description and canonical (src/pages.js)
//   GET  /api/grants           -> public grant list (athlete + program)
//   GET  /api/grants/:id       -> one grant
//   GET  /api/orgs/:id         -> one org with source provenance
//   GET  /api/stats            -> counts by sport/state
//   GET  /api/events           -> upcoming public events (json)
//   GET  /api/event-series     -> yearly events with every year's dates (?org=<id> for one host)
//   GET  /api/event-series/:slug -> one yearly event (docs/specs/programs-that-come-back.md)
//   GET  /events.xml           -> the same feed as RSS 2.0
//   GET  /events.ics           -> the same feed as an iCalendar subscription
//   POST /api/profile          -> create/update a no-password profile (signed cookie)
//   GET  /api/profile          -> the signed-in profile + saved programs
//   POST /api/profile/favorites-> save/unsave a program
//   POST /api/profile/signout  -> clear the profile cookie
//   GET  /blog                 -> blog index from D1 blog_posts (server-rendered HTML, SEO)
//   GET  /blog/:slug           -> one published post from D1 blog_posts (server-rendered HTML, SEO)
// All secrets stay server-side (Worker secrets). Bot defence: honeypot + required Turnstile.

import {
  directorySnapshot,
  listingsSnapshot,
  listActualPrograms,
  getProgram,
  getOrg,
  stats,
  listGrants,
  getGrant,
} from "./data.js";
import {
  listEvents,
  eventsToRss,
  eventsToIcs,
  listSeries,
  getSeries,
} from "./events.js";
import {
  parseSportsAnswer,
  parseYearlyAnswer,
  parseCheckup,
  parseFixReason,
} from "./listing-answers.js";
import { normalizePublicUrl } from "./public-url.js";
import {
  logActivity,
  sportsSummary,
  yearlySummary,
  checkupSummary,
  FIX_WORDS,
} from "./offerings.js";
import { runLane } from "./pipeline.js";
import { json, text } from "./http.js";
import { cachedDirectoryResponse } from "./read-cache.js";
import { loadPlaces } from "./geo.js";
import {
  readProfileSession,
  serializeProfileCookie,
  clearProfileCookie,
  createProfileSession,
  revokeProfileSession,
  revokeProfileSessions,
  getValidSportKeys,
  getProfileById,
  updateProfile,
  getProfileWithFavorites,
  orgExists,
  setFavorite,
  validState,
  parseSports,
  issueProfileLoginToken,
  consumeProfileLoginToken,
  findOrCreateProfile,
  setSavedItem,
  signProfileId,
} from "./profile.js";
import {
  clearOrgCookie,
  consumeLoginToken,
  createOrganizationSession,
  issueLoginToken,
  serializeOrgCookie,
  organizationsForClaimEmail,
  organizationForClaimEmail,
  readOrganizationSession,
  revokeOrganizationSession,
  updateClaimedOrganization,
  validEmail,
  managedOrganizationPrograms,
  createManagedProgram,
  updateManagedProgram,
  deleteManagedProgram,
  managedOrganizationEvents,
  createManagedEvent,
  updateManagedEvent,
  deleteManagedEvent,
  publishedClaimedOrganizationId,
  publishedProgramOrganizationId,
  publishedEventOrganizationId,
} from "./organization-access.js";
import {
  acceptAdminQueueItem,
  clearAdminCookie,
  consumeAdminLoginToken,
  createAdminSession,
  createAdminItem,
  getAdminItem,
  getAdminQueueItem,
  isAdminEmail,
  issueAdminLoginToken,
  listAdminItems,
  listAdminQueue,
  readAdminSession,
  revokeAdminSession,
  revokeAdminSessions,
  saveAdminItem,
  serializeAdminCookie,
  adminOrganizationActivity,
  addAdminNote,
} from "./admin-access.js";
import { listPublicBlogPosts, getPublicBlogPost } from "./blog.js";
import {
  betaAuthReady,
  betaAuthSecret,
  clearBetaCookie,
  consumeBetaLoginToken,
  createBetaSession,
  isBetaTester,
  issueBetaLoginToken,
  listBetaTesters,
  peekBetaLoginToken,
  readBetaSession,
  serializeBetaCookie,
  setBetaTester,
  touchBetaTesterLastSeen,
} from "./beta-access.js";
import { featureAvailable } from "./feature-access.js";
import { handleAnalytics, umamiWebsiteId } from "./analytics-proxy.js";
import { maintenanceModeEnabled } from "./maintenance-mode.js";
import {
  loginConfirmationHtml,
  newLoginNonce,
  readLoginNonce,
  serializeLoginNonce,
} from "./login-confirmation.js";
import {
  APP_VERSION,
  adminFeedbackCounts,
  createFeedbackItem,
  emailFeedbackScreenshots,
  getAdminFeedback,
  getPublicFeedbackByCode,
  listAdminFeedback,
  listPublicFeedback,
  parseFeedbackRequest,
  resolveBuildId,
  updateFeedbackTriage,
  validateFeedbackInput,
} from "./feedback.js";
import {
  addFeedbackWatcher,
  castFeedbackVote,
  feedbackOrigin,
  feedbackSigningSecret,
  findFeedbackItem,
  handleFeedbackWatchLink,
  isSchemaGap,
  mintVoterCookie,
  notifyFeedbackWatchers,
  readVoterCookie,
  sendWatchConfirmation,
  serializeVoterCookie,
  voterKey,
} from "./feedback-community.js";
import {
  clickupFeedbackConfigured,
  fileFeedbackToClickup,
} from "./clickup-feedback.js";

const API_CACHE = "public, max-age=300, stale-while-revalidate=600";
const FEED_CACHE = "public, max-age=300";
const PROFILE_LOGIN_NONCE = "asnm_profile_login_nonce";
const PROFILE_SUBMISSION_PATHS = new Set([
  "/add/event",
  "/add/organization",
  "/add/program",
]);
const ORG_LOGIN_NONCE = "asnm_org_login_nonce";
const ADMIN_LOGIN_NONCE = "asnm_admin_login_nonce";

// Single source for cron -> lane routing; must list every schedule in
// wrangler.json triggers. Unknown crons error loudly instead of misrouting.
const CRON_LANES = {
  "0 */2 * * *": "validate",
  "0 * * * *": "dispatch", // rotates enrich -> classify -> geocode -> resolve (pipeline.js)
};

const application = {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (url.pathname === "/admin" || url.pathname.startsWith("/admin/")) {
      const target = new URL(`https://adapttolife.org/admin${url.pathname.slice("/admin".length)}${url.search}`);
      return Response.redirect(target, 302);
    }
    if (url.pathname === "/api/maintenance") {
      if (request.method !== "GET")
        return json({ ok: false, error: "Method not allowed" }, 405);
      return json(
        { ok: true, enabled: await maintenanceModeEnabled(env.DB) },
        200,
        BETA_AUTH_CACHE,
      );
    }
    // Versions uploaded with production config must not accept preview mutations.
    // Staging uploads use ENV_NAME=staging and the staging database bindings.
    if (
      env.ENV_NAME === "production" &&
      (!["GET", "HEAD"].includes(request.method) ||
        [
          "/api/profile-auth/verify",
          "/api/org-auth/verify",
          "/api/admin-auth/verify",
          "/api/beta-auth/verify",
        ].includes(url.pathname)) &&
      !["adaptivesportsnearme.com", "www.adaptivesportsnearme.com"].includes(
        url.hostname,
      )
    ) {
      return json(
        {
          ok: false,
          error:
            "This preview is read-only. Use the isolated review environment.",
        },
        403,
      );
    }
    // Mail plumbing, robots.txt, and security.txt answer before the maintenance
    // and beta gates: leaving the list, Resend's delivery events, crawler rules,
    // and security contact info must work whatever the site is doing (including
    // prelaunch).
    if (url.pathname === "/robots.txt") {
      return text(
        robotsTxt(env),
        200,
        "text/plain; charset=utf-8",
        "public, max-age=3600",
      );
    }
    if (
      url.pathname === "/.well-known/security.txt" &&
      (request.method === "GET" || request.method === "HEAD")
    ) {
      return env.ASSETS.fetch(request);
    }
    if (url.pathname === "/unsubscribe")
      return handleUnsubscribe(request, env, url);
    if (url.pathname === "/api/resend-events")
      return handleResendEvents(request, env);
    // "Email me when this ships" links work whatever the site is doing, like /unsubscribe.
    const watchLink = url.pathname.match(/^\/api\/feedback\/watch\/(confirm|unsubscribe)$/);
    if (watchLink) return handleFeedbackWatchLink(request, env, url, watchLink[1]);

    const maintenanceGate = await maintenanceGateResponse(request, env, url);
    if (maintenanceGate) return maintenanceGate;

    const betaGate = await prelaunchGate(request, env, url, ctx);
    if (betaGate) return betaGate;

    // First-party page counts. After the beta gate, so during the beta only testers count.
    const analytics = handleAnalytics(request, env, url);
    if (analytics) return analytics;

    const organizationFeatureGate = await organizationFeatureGateResponse(
      request,
      env,
      url,
    );
    if (organizationFeatureGate) return organizationFeatureGate;

    if (url.pathname === "/api/beta-auth/request-link") {
      if (request.method !== "POST")
        return json({ ok: false, error: "Method not allowed" }, 405);
      const limited = await formLimited(
        request,
        env,
        "Beta sign-in is temporarily unavailable.",
      );
      if (limited) return limited;
      return handleBetaLoginRequest(request, env, url);
    }
    if (url.pathname === "/api/beta-auth/verify") {
      if (request.method === "GET")
        return betaLoginConfirmation(request, url, env);
      if (request.method === "POST")
        return handleBetaLoginVerify(request, url, env);
      return json({ ok: false, error: "Method not allowed" }, 405);
    }
    if (url.pathname === "/api/beta-auth/session") {
      if (request.method !== "GET")
        return json({ ok: false, error: "Method not allowed" }, 405);
      return handleBetaSession(request, env);
    }
    if (url.pathname === "/api/beta-auth/signout") {
      if (request.method !== "POST")
        return json({ ok: false, error: "Method not allowed" }, 405);
      return new Response(JSON.stringify({ ok: true }), {
        headers: {
          "Content-Type": "application/json",
          "Cache-Control": "no-store",
          "Set-Cookie": clearBetaCookie(),
        },
      });
    }
    if (url.pathname === "/api/subscribe") {
      if (request.method !== "POST")
        return json({ ok: false, error: "Method not allowed" }, 405);
      const limited = await formLimited(
        request,
        env,
        "Sign-up is temporarily unavailable.",
      );
      if (limited) return limited;
      return handleSubscribe(request, env, ctx);
    }
    if (
      url.pathname === "/api/submit-program" ||
      url.pathname === "/api/submit-organization" ||
      url.pathname === "/api/submit-event"
    ) {
      if (request.method !== "POST")
        return json({ ok: false, error: "Method not allowed" }, 405);
      const limited = await formLimited(
        request,
        env,
        "Submissions are temporarily unavailable.",
      );
      if (limited) return limited;
      return handleSubmitProgram(request, env, ctx, {
        event: url.pathname === "/api/submit-event",
        organization: url.pathname === "/api/submit-organization",
      });
    }
    if (url.pathname === "/api/feedback") {
      if (request.method === "GET") return handleFeedbackList(env, url);
      if (request.method === "POST") {
        const limited = await formLimited(
          request,
          env,
          "Feedback submissions are temporarily unavailable.",
        );
        if (limited) return limited;
        return handleFeedbackSubmit(request, env, ctx);
      }
      return json({ ok: false, error: "Method not allowed" }, 405);
    }
    const feedbackAction = url.pathname.match(
      /^\/api\/feedback\/([A-Za-z0-9-]{4,20})\/(vote|watch)$/,
    );
    if (feedbackAction) {
      if (request.method !== "POST")
        return json({ ok: false, error: "Method not allowed" }, 405);
      if (feedbackAction[2] === "vote") {
        const limited = await formLimited(
          request,
          env,
          "Voting is temporarily unavailable.",
          { votes: true },
        );
        if (limited) return limited;
        return handleFeedbackVote(request, env, feedbackAction[1]);
      }
      const limited = await formLimited(
        request,
        env,
        "Email updates are temporarily unavailable.",
      );
      if (limited) return limited;
      return handleFeedbackWatch(request, env, ctx, url, feedbackAction[1]);
    }
    const feedbackTicket = url.pathname.match(/^\/api\/feedback\/([A-Za-z0-9-]{4,20})$/);
    if (feedbackTicket) {
      if (request.method !== "GET")
        return json({ ok: false, error: "Method not allowed" }, 405);
      return handleFeedbackTicket(env, feedbackTicket[1]);
    }
    if (url.pathname === "/api/profile") {
      if (request.method === "POST") {
        const limited = await formLimited(
          request,
          env,
          "Profiles are temporarily unavailable.",
        );
        if (limited) return limited;
        return handleProfileUpsert(request, env, ctx);
      }
      if (request.method === "GET") return handleProfileGet(request, env);
      return json({ ok: false, error: "Method not allowed" }, 405);
    }
    if (url.pathname === "/api/profile-auth/request-link") {
      if (request.method !== "POST")
        return json({ ok: false, error: "Method not allowed" }, 405);
      const limited = await formLimited(
        request,
        env,
        "Sign-in is temporarily unavailable.",
      );
      if (limited) return limited;
      return handleProfileLoginRequest(request, env, url);
    }
    if (url.pathname === "/api/profile-auth/verify") {
      if (request.method === "GET") return profileLoginConfirmation(url);
      if (request.method === "POST")
        return handleProfileLoginVerify(request, url, env);
      return json({ ok: false, error: "Method not allowed" }, 405);
    }
    if (url.pathname === "/api/profile-auth/session") {
      if (request.method !== "GET")
        return json({ ok: false, error: "Method not allowed" }, 405);
      return handleProfileGet(request, env);
    }
    if (url.pathname === "/api/profile/saved") {
      if (request.method !== "POST")
        return json({ ok: false, error: "Method not allowed" }, 405);
      return handleProfileSaved(request, env);
    }
    if (url.pathname === "/api/profile/favorites") {
      if (request.method !== "POST")
        return json({ ok: false, error: "Method not allowed" }, 405);
      return handleProfileFavorite(request, env);
    }
    if (url.pathname === "/api/profile/signout") {
      if (request.method !== "POST")
        return json({ ok: false, error: "Method not allowed" }, 405);
      return handleProfileSignout(request, env);
    }
    if (url.pathname === "/api/profile/signout-everywhere") {
      if (request.method !== "POST")
        return json({ ok: false, error: "Method not allowed" }, 405);
      return handleProfileSignoutEverywhere(request, env);
    }
    if (url.pathname === "/api/org-auth/request-link") {
      if (request.method !== "POST")
        return json({ ok: false, error: "Method not allowed" }, 405);
      const limited = await formLimited(
        request,
        env,
        "Sign-in is temporarily unavailable.",
      );
      if (limited) return limited;
      return handleOrganizationLoginRequest(request, env, url);
    }
    if (url.pathname === "/api/org-auth/verify") {
      if (request.method === "GET") return organizationLoginConfirmation(url);
      if (request.method === "POST")
        return handleOrganizationLoginVerify(request, url, env);
      return json({ ok: false, error: "Method not allowed" }, 405);
    }
    if (url.pathname === "/api/org-auth/session") {
      if (request.method !== "GET")
        return json({ ok: false, error: "Method not allowed" }, 405);
      return handleOrganizationSession(request, env);
    }
    if (url.pathname === "/api/org-auth/signout") {
      if (request.method !== "POST")
        return json({ ok: false, error: "Method not allowed" }, 405);
      return handleOrganizationSignout(request, env);
    }
    if (url.pathname === "/api/admin-auth/request-link") {
      if (request.method !== "POST")
        return json({ ok: false, error: "Method not allowed" }, 405);
      const limited = await formLimited(
        request,
        env,
        "Admin sign-in is temporarily unavailable.",
      );
      if (limited) return limited;
      return handleAdminLoginRequest(request, env, url);
    }
    if (url.pathname === "/api/admin-auth/verify") {
      if (request.method === "GET") return adminLoginConfirmation(url);
      if (request.method === "POST")
        return handleAdminLoginVerify(request, url, env);
      return json({ ok: false, error: "Method not allowed" }, 405);
    }
    if (url.pathname === "/api/admin-auth/session") {
      if (request.method !== "GET")
        return json({ ok: false, error: "Method not allowed" }, 405);
      return handleAdminSession(request, env);
    }
    if (url.pathname === "/api/admin-auth/signout") {
      if (request.method !== "POST")
        return json({ ok: false, error: "Method not allowed" }, 405);
      return handleAdminSignout(request, env);
    }
    if (url.pathname === "/api/admin-auth/signout-everywhere") {
      if (request.method !== "POST")
        return json({ ok: false, error: "Method not allowed" }, 405);
      return handleAdminSignoutEverywhere(request, env);
    }
    if (url.pathname === "/api/admin-data/beta-testers")
      return handleAdminBetaTesters(request, env, url);
    const adminItem = url.pathname.match(
      /^\/api\/admin-data\/(organizations|programs|events|grants|blog)(?:\/([0-9a-f-]{36}))?$/i,
    );
    if (adminItem)
      return handleAdminData(
        request,
        env,
        url,
        adminItem[1].toLowerCase(),
        adminItem[2],
      );
    const adminActivity = url.pathname.match(
      /^\/api\/admin-data\/organizations\/([0-9a-f-]{36})\/activity$/i,
    );
    if (adminActivity)
      return handleAdminActivity(request, env, adminActivity[1].toLowerCase());
    const adminQueue = url.pathname.match(
      /^\/api\/admin-data\/queue(?:\/(\d+))?$/i,
    );
    if (adminQueue) return handleAdminQueue(request, env, adminQueue[1]);
    const adminFeedbackClickup = url.pathname.match(
      /^\/api\/admin-data\/feedback\/([a-z0-9-]{4,80})\/clickup$/i,
    );
    if (adminFeedbackClickup)
      return handleAdminFeedbackClickup(request, env, adminFeedbackClickup[1]);
    const adminFeedback = url.pathname.match(
      /^\/api\/admin-data\/feedback(?:\/([a-z0-9-]{4,80}))?$/i,
    );
    if (adminFeedback)
      return handleAdminFeedback(request, env, adminFeedback[1], ctx);
    const managedOrganization = url.pathname.match(
      /^\/api\/organizations\/([0-9a-f-]{36})\/manage$/i,
    );
    if (managedOrganization) {
      if (!["GET", "PATCH"].includes(request.method))
        return json({ ok: false, error: "Method not allowed" }, 405);
      return request.method === "GET"
        ? handleManagedOrganizationGet(request, env, managedOrganization[1])
        : handleManagedOrganizationUpdate(request, env, managedOrganization[1]);
    }
    const managedItems = url.pathname.match(
      /^\/api\/organizations\/([0-9a-f-]{36})\/manage\/(programs|events)(?:\/([a-z0-9-]{1,80}))?$/i,
    );
    if (managedItems)
      return handleManagedOrganizationItems(
        request,
        env,
        managedItems[1],
        managedItems[2],
        managedItems[3],
      );
    const organizationApiItem = url.pathname.match(
      /^\/api\/(programs|events)(?:\/([a-z0-9-]{1,80}))?$/i,
    );
    if (organizationApiItem && request.method !== "GET")
      return handleOrganizationApiWrite(
        request,
        env,
        organizationApiItem[1].toLowerCase(),
        organizationApiItem[2] || "",
      );

    if (url.pathname === "/api/location") {
      if (request.method !== "GET")
        return json({ ok: false, error: "Method not allowed" }, 405);
      const cf = request.cf || {};
      const latitude =
        cf.latitude == null || cf.latitude === "" ? NaN : Number(cf.latitude);
      const longitude =
        cf.longitude == null || cf.longitude === ""
          ? NaN
          : Number(cf.longitude);
      const valid =
        Number.isFinite(latitude) &&
        Math.abs(latitude) <= 90 &&
        Number.isFinite(longitude) &&
        Math.abs(longitude) <= 180;
      return json(
        {
          city: cf.city || null,
          region: cf.regionCode || cf.region || null,
          lat: valid ? latitude : null,
          lng: valid ? longitude : null,
        },
        200,
        "private, no-store",
      );
    }
    if (url.pathname === "/api/config") {
      return json({
        ok: true,
        env: env.ENV_NAME || "production",
        version: APP_VERSION,
        build: resolveBuildId(env),
        prelaunch: isPrelaunchGateEnabled(env),
        dataApi: !!env.DB,
        ...(umamiWebsiteId(env, url)
          ? { umami_website_id: umamiWebsiteId(env, url) }
          : {}),
      });
    }
    if (env.DB && request.method === "GET") {
      try {
        if (url.pathname === "/api/listings") {
          const places = await loadPlaces(env.ASSETS);
          return json(
            { ok: true, ...(await listingsSnapshot(env.DB, { places })) },
            200,
            API_CACHE,
          );
        }
        if (url.pathname === "/api/directory") {
          const places = await loadPlaces(env.ASSETS);
          return json(
            { ok: true, ...(await directorySnapshot(env.DB, { places })) },
            200,
            API_CACHE,
          );
        }
        if (url.pathname === "/api/programs") {
          return json(
            {
              ok: true,
              ...(await listActualPrograms(env.DB, url.searchParams)),
            },
            200,
            API_CACHE,
          );
        }
        // Program ids are UUIDs, plus a few readable ones (program-lutz-buddy-up-venice).
        const program = url.pathname.match(
          /^\/api\/programs\/([a-z0-9-]{1,80})$/,
        );
        if (program) {
          const record = await getProgram(env.DB, program[1]);
          return record
            ? json({ ok: true, program: record }, 200, API_CACHE)
            : json({ ok: false, error: "Not found" }, 404);
        }
        const org = url.pathname.match(
          /^\/api\/(?:orgs|organizations)\/([0-9a-f-]{36})$/,
        );
        if (org) {
          const record = await getOrg(env.DB, org[1]);
          return record
            ? json(
              { ok: true, organization: record, org: record },
              200,
              API_CACHE,
            )
            : json({ ok: false, error: "Not found" }, 404);
        }
        const organizationPrograms = url.pathname.match(
          /^\/api\/organizations\/([0-9a-f-]{36})\/programs$/,
        );
        if (organizationPrograms) {
          const items = await listActualPrograms(
            env.DB,
            new URLSearchParams({
              organization_id: organizationPrograms[1],
              limit: "200",
            }),
          );
          return json({ ok: true, ...items }, 200, API_CACHE);
        }
        if (url.pathname === "/api/stats") {
          return json({ ok: true, ...(await stats(env.DB)) }, 200, API_CACHE);
        }
        if (url.pathname === "/api/grants") {
          return json(
            { ok: true, ...(await listGrants(env.DB, url.searchParams)) },
            200,
            API_CACHE,
          );
        }
        const grantApi = url.pathname.match(/^\/api\/grants\/([0-9a-f-]{36})$/);
        if (grantApi) {
          const record = await getGrant(env.DB, grantApi[1]);
          return record
            ? json({ ok: true, grant: record }, 200, API_CACHE)
            : json({ ok: false, error: "Not found" }, 404);
        }
        if (url.pathname === "/api/events") {
          return json(
            { ok: true, ...(await listEvents(env.DB, url.searchParams)) },
            200,
            API_CACHE,
          );
        }
        if (url.pathname === "/api/event-series") {
          return json(
            { ok: true, ...(await listSeries(env.DB, url.searchParams)) },
            200,
            API_CACHE,
          );
        }
        const seriesApi = url.pathname.match(
          /^\/api\/event-series\/([a-z0-9-]{1,80})$/,
        );
        if (seriesApi) {
          const record = await getSeries(env.DB, seriesApi[1]);
          return record
            ? json({ ok: true, series: record }, 200, API_CACHE)
            : json({ ok: false, error: "Not found" }, 404);
        }
        if (url.pathname === "/events.xml") {
          const { items } = await listEvents(env.DB, url.searchParams);
          return text(
            eventsToRss(items, url.origin),
            200,
            "application/rss+xml; charset=utf-8",
            FEED_CACHE,
          );
        }
        if (url.pathname === "/events.ics") {
          const { items } = await listEvents(env.DB, url.searchParams);
          return text(
            eventsToIcs(items),
            200,
            "text/calendar; charset=utf-8",
            FEED_CACHE,
          );
        }
      } catch (err) {
        console.error("data api error:", err);
        return json({ ok: false, error: "Data temporarily unavailable" }, 500);
      }
    }
    if (url.pathname === "/api/blog") {
      try {
        return json(
          { ok: true, items: await listPublicBlogPosts(env.DB) },
          200,
          "no-store",
        );
      } catch (err) {
        console.error("blog list failed:", err);
        return json({ ok: false, error: "Blog temporarily unavailable" }, 500);
      }
    }
    const publicBlog = url.pathname.match(/^\/api\/blog\/([a-z0-9-]{1,160})$/i);
    if (publicBlog) {
      try {
        const post = await getPublicBlogPost(env.DB, publicBlog[1]);
        return post
          ? json({ ok: true, post }, 200, "no-store")
          : json({ ok: false, error: "Not found" }, 404);
      } catch (err) {
        console.error("blog post failed:", err);
        return json({ ok: false, error: "Blog temporarily unavailable" }, 500);
      }
    }

    // The site's pages (the 2026-10 design): one app shell, a real URL per page,
    // the page's own title, description and canonical, a 404 for a listing that
    // does not exist. See src/pages.js.
    if (url.pathname === "/sitemap.xml") {
      try {
        return text(
          await sitemapXml(env),
          200,
          "application/xml; charset=utf-8",
          "public, max-age=3600",
        );
      } catch (err) {
        console.error("sitemap error:", err);
        return text("", 503, "application/xml; charset=utf-8");
      }
    }
    const page = await servePage(request, env, url);
    if (page) return page;

    // Everything else: the static site.
    return env.ASSETS.fetch(request);
  },

  async scheduled(controller, env, ctx) {
    if (!env.DB) return;
    const lane = CRON_LANES[controller.cron];
    if (!lane) {
      console.error(
        `no lane mapped for cron "${controller.cron}" — update CRON_LANES + wrangler.json together`,
      );
      return;
    }
    ctx.waitUntil(
      runLane(env, lane).then(
        (r) =>
          console.log(
            `lane ${lane}: processed=${r.processed} flagged=${r.flagged}`,
          ),
        (err) => console.error(`lane ${lane} failed:`, err),
      ),
    );
  },
};

export default {
  ...application,
  fetch(request, env, ctx) {
    return cachedDirectoryResponse(request, env, () =>
      application.fetch(request, env, ctx),
    );
  },
};

// ---- Newsletter capture -> Resend ----------------------------------------------
async function handleSubscribe(request, env, ctx) {
  const data = await readBody(request);
  if (data === null)
    return json({ ok: false, error: "Could not read your submission." }, 400);

  // Honeypot — bots fill the hidden "company" field. Accept silently, do nothing.
  if (str(data.company)) return json({ ok: true });

  // Turnstile is REQUIRED here (Alec, 2026-10-02). This was honeypot-only while
  // signup only touched the email provider; it now records intake, notifies hello@ and sends a
  // welcome email from our own mailbox, so an unchecked endpoint would let anyone
  // make us mail any address. Every form that posts here renders the widget.
  if (
    !(await verifyTurnstile(
      env,
      str(data.cf_token),
      request.headers.get("CF-Connecting-IP"),
    ))
  ) {
    return json(
      {
        ok: false,
        error: "Verification failed. Please reload the page and try again.",
      },
      403,
    );
  }

  // A pasted "mailto:" prefix is not part of the address (same as the program form).
  const email = str(data.em).replace(/^mailto:/i, "");
  if (!email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
    return json({ ok: false, error: "Please enter a valid email." }, 422);
  }

  const source = str(data.source).slice(0, 80) || "asnm-prelaunch";
  // First name and the beta opt-in are both optional. Name is a courtesy (it
  // personalises the receipt and the launch email); beta is a real segment we
  // mail before anyone else. Neither may ever block the capture: the email is
  // the point.
  const name = str(data.nm).slice(0, 60);
  const beta = parseBetaFlag(data.beta);
  const result = await safeNewsletterSubscribe(env, email, source, {
    name,
    beta,
    origin: new URL(request.url).origin,
  });
  if (!result.ok)
    return json(
      {
        ok: false,
        error: result.error,
        ...(env.ENV_NAME === "staging" && result.diagnostic
          ? { diagnostic: result.diagnostic }
          : {}),
      },
      result.status,
    );
  if (result.welcomeJob) {
    if (ctx?.waitUntil) ctx.waitUntil(result.welcomeJob);
    else await result.welcomeJob;
  }

  // Single opt-in since the Resend switch: a new signup is on the list now (confirm: true
  // tells the page to say so); someone already subscribed is told that instead.
  return json({
    ok: true,
    ...(result.existing ? { existing: true } : { confirm: true }),
  });
}

// Maps our two optional signup answers (first name and the beta opt-in) onto the contact.
// `name` is dropped when blank so a later signup without a name cannot wipe an
// earlier one; `beta` is only sent when true, for the same reason.
// An unchecked checkbox is simply absent from the form body, so anything we do
// not recognise as a yes is a no. Exported for test.
export function parseBetaFlag(v) {
  return ["1", "true", "on", "yes"].includes(str(v).toLowerCase());
}

// Shared Resend contact creation for the profile newsletter opt-in.
async function subscribeToNewsletter(env, email, campaign, extra = {}) {
  return safeNewsletterSubscribe(env, email, campaign, extra);
}

// What a profile save changed to, as a short digest: the profile notice's key,
// so the same saved state is confirmed once.
async function profileChangeKey(...values) {
  const bytes = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(JSON.stringify(values)),
  );
  return Array.from(new Uint8Array(bytes).slice(0, 12), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
}

// ---- Program submission -> shared intake + D1 submissions -------------------
// Capture first (the intake contract, src/intake.js): the submission is written
// to the shared intake and the directory's submissions table BEFORE anything
// that can fail quietly, and ok:true is returned only once both rows exist.
// The intake row carries a pending delivery claim, so hello@ is notified by
// this request (best-effort) or, failing that, by the scheduled sweepIntake.
// Airtable is retired: nothing reads the old Agent Inbox base, so nothing writes it.
export const PROGRAM_INTAKE_KIND = "program";
export const ORGANIZATION_INTAKE_KIND = "organization";
export const EVENT_INTAKE_KIND = "event";
const LISTING_ID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LISTING_RELATIONS = new Set(["run", "attend", "other"]);
const PROGRAM_SID_RE = /^[A-Za-z0-9-]{8,64}$/;
const programUnavailable = {
  ok: false,
  error: "Could not save right now. Please try again soon.",
};

// Stable id for one submission. The form sends a per-attempt `sid` that
// survives a double-click or a retry after an error; the content is hashed in
// as well, so a corrected resubmission is a new record while an identical
// retry is the same one. Exported for test.
export async function programSubmissionId(sid, email, payload) {
  const material = [
    "program",
    PROGRAM_SID_RE.test(sid) ? sid : "",
    email.toLowerCase(),
    JSON.stringify(payload),
  ].join("\n");
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(material),
  );
  return (
    "program:" +
    Array.from(new Uint8Array(digest), (x) =>
      x.toString(16).padStart(2, "0"),
    ).join("")
  );
}

async function draftProgramId(intakeId) {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`draft-program\n${intakeId}`),
  );
  const hex = Array.from(new Uint8Array(digest), (x) =>
    x.toString(16).padStart(2, "0"),
  ).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${((parseInt(hex[16], 16) & 3) | 8).toString(16)}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

async function draftOrganizationId(intakeId) {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`draft-organization\n${intakeId}`),
  );
  const hex = Array.from(new Uint8Array(digest), (x) =>
    x.toString(16).padStart(2, "0"),
  ).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${((parseInt(hex[16], 16) & 3) | 8).toString(16)}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

async function handleSubmitProgram(request, env, ctx, opts = {}) {
  const data = await readBody(request);
  if (data === null)
    return json({ ok: false, error: "Could not read your submission." }, 400);

  if (str(data.company)) return json({ ok: true }); // honeypot

  if (
    !(await verifyTurnstile(
      env,
      str(data.cf_token),
      request.headers.get("CF-Connecting-IP"),
    ))
  ) {
    return json(
      {
        ok: false,
        error: "Verification failed. Please reload the page and try again.",
      },
      403,
    );
  }

  // A suggested update to an existing listing rides the same capture path as a
  // new program: lid names the listing, rel says who is asking (rel=run is the
  // organization itself, the route to Verified). A person reads both before anything
  // in the directory changes; nothing here writes organizations.
  // A suggested event (kind=event) rides the same path too (opening-day bar:
  // add-an-event works); a person checks it before it is listed.
  const isEvent = !!opts.event || str(data.kind) === "event";
  const isOrganization = !!opts.organization;
  const listingId =
    !isEvent && LISTING_ID_RE.test(str(data.lid))
      ? str(data.lid).toLowerCase()
      : "";
  let verifiedProfile = null;
  if (!listingId) {
    if (!env.DB || !env.PROFILE_SIGNING_KEY)
      return json(
        { ok: false, error: "Sign-in is temporarily unavailable." },
        503,
      );
    try {
      const session = await readProfileSession(
        request,
        env.DB,
        env.PROFILE_SIGNING_KEY,
      );
      verifiedProfile = session
        ? await getProfileById(env.DB, session.profileId)
        : null;
    } catch {
      return json(
        { ok: false, error: "Sign-in is temporarily unavailable." },
        503,
      );
    }
    if (!verifiedProfile?.email)
      return json(
        {
          ok: false,
          error: "Sign in or create a free account before submitting a new item.",
        },
        401,
      );
  }
  const relation = LISTING_RELATIONS.has(str(data.rel)) ? str(data.rel) : "";
  // A fix or a claim names the listing by its id; the receipt and the notice use
  // the listing's own name from the directory, never text the browser sent.
  // A new listing names its organization; the program (what they offer) is optional.
  let program = isEvent
    ? str(data.en)
    : isOrganization
      ? str(data.org)
      : str(data.pn) || str(data.org);
  if (listingId) {
    let listed = "";
    try {
      listed = str(
        (
          await env.DB?.prepare("SELECT name FROM organizations WHERE id = ?")
            .bind(listingId)
            .first()
        )?.name,
      );
    } catch {
      /* the id still names it */
    }
    program = listed || `listing ${listingId}`;
  }
  const org = str(data.org);
  const sport = str(data.sport);
  const city = str(data.city);
  const stateRegion = str(data.state);
  const email = verifiedProfile
    ? str(verifiedProfile.email)
    : str(data.em).replace(/^mailto:/i, "");
  const contactName = str(data.contact_name).trim().slice(0, 120);
  const contactPhone = str(data.contact_phone).trim().slice(0, 60);
  const notes = str(data.notes);
  const eventDate = str(data.ed);
  const eventEnd = /^\d{4}-\d{2}-\d{2}$/.test(str(data.ee)) ? str(data.ee) : "";
  const eventTime = str(data.et).slice(0, 40);
  let siteUrl;
  try {
    siteUrl = normalizePublicUrl(str(data.url));
  } catch {
    return json(
      { ok: false, error: "Please enter a valid public website URL." },
      422,
    );
  }

  // An organization confirming its listing can also tell us every sport it runs,
  // with seasons, and the events it holds every year (docs/specs/programs-that-come-back.md).
  // A person applies them from the review queue; nothing here writes the listing.
  const confirming = !!listingId && relation === "run";
  const sportsAnswer = confirming ? parseSportsAnswer(data.sports) : [];
  let yearlyAnswer;
  let checkup;
  try {
    yearlyAnswer = confirming ? parseYearlyAnswer(data.yearly) : [];
    checkup = confirming ? parseCheckup(data.checkup) : null;
  } catch (error) {
    if (error instanceof Error && error.message === "url-invalid")
      return json(
        { ok: false, error: "Please enter a valid public website URL." },
        422,
      );
    throw error;
  }
  // The one-minute check-up (docs/specs/community-kept-directory.md): the organization's answer to
  // "here's what families see", and for everyone else a one-tap reason for what's wrong.
  const fixReason = listingId && !confirming ? parseFixReason(data.reason) : "";

  if (!program)
    return json(
      {
        ok: false,
        error: isEvent
          ? "Please add the event name."
          : "Please add the organization's name.",
      },
      422,
    );
  const answered =
    !!checkup ||
    sportsAnswer.length > 0 ||
    yearlyAnswer.length > 0 ||
    (fixReason && fixReason !== "other");
  if (listingId && !notes && !answered)
    return json(
      { ok: false, error: "Please tell us what should change." },
      422,
    );
  if (isEvent && !/^\d{4}-\d{2}-\d{2}$/.test(eventDate))
    return json({ ok: false, error: "Please add the date of the event." }, 422);
  if (!listingId) {
    const phoneDigits = contactPhone.replace(/\D/g, "");
    if (!contactName)
      return json({ ok: false, error: "Please add your name." }, 422);
    if (phoneDigits.length < 7 || phoneDigits.length > 15)
      return json({ ok: false, error: "Please add a valid phone number." }, 422);
  }
  // New items use the verified profile email. Listing updates may still be sent
  // without an email unless the organization is confirming its own listing.
  const emailOptional = !!listingId && relation !== "run";
  const emailValid = /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email);
  if (email ? !emailValid : !emailOptional) {
    return json(
      {
        ok: false,
        error: "Please enter a valid email so we can confirm your submission.",
      },
      422,
    );
  }

  if (!env.INTAKE || !env.DB) {
    console.error("Program submission unavailable", {
      reason: "binding-missing",
      intake: !!env.INTAKE,
      db: !!env.DB,
    });
    return json(
      {
        ok: false,
        error:
          "Submissions are temporarily unavailable. Please try again soon.",
      },
      503,
    );
  }

  const answers = isEvent
    ? {
      event: program,
      date: eventDate,
      end: eventEnd,
      time: eventTime,
      city,
      state: stateRegion,
      url: siteUrl,
      org,
      sport,
      notes,
    }
    : listingId
      ? {
        program,
        update_of: listingId,
        relation,
        notes,
        ...(sportsAnswer.length
          ? {
            sports: Object.fromEntries(
              sportsAnswer.map((x) => [x.key, x.seasons]),
            ),
          }
          : {}),
        ...(yearlyAnswer.length ? { yearly: yearlyAnswer } : {}),
        ...(checkup ? { checkup } : {}),
        ...(fixReason ? { reason: fixReason } : {}),
      }
      : isOrganization
        ? {
          organization: program,
          sport,
          city,
          state: stateRegion,
          website: siteUrl,
          notes,
        }
        : {
          program,
          org,
          sport,
          city,
          state: stateRegion,
          website: siteUrl,
          notes,
        };
  if (!listingId) {
    answers.contact_name = contactName;
    answers.contact_phone = contactPhone;
  }
  const intakeId = await programSubmissionId(str(data.sid), email, answers);
  const location = [city, stateRegion].filter(Boolean).join(", ");
  // The summary is the notice's subject line: one line, bounded.
  const summary = (
    isEvent
      ? `New event submission: ${program.slice(0, 120)} (${eventDate}${location ? `, ${location.slice(0, 80)}` : ""})`
      : listingId
        ? `${relation === "run" ? "Organization confirming its listing" : "Listing update"}: ${program.slice(0, 120)}`
        : isOrganization
          ? `New organization submission: ${program.slice(0, 120)}${location ? ` (${location.slice(0, 80)})` : ""}`
          : `New program submission: ${program.slice(0, 120)}${location ? ` (${location.slice(0, 80)})` : ""}`
  ).replace(/[\r\n]+/g, " ");
  const submissionKind = isEvent
    ? "new_event"
    : listingId
      ? "listing_update"
      : isOrganization
        ? "new_organization"
        : "new_program";
  const source = str(data.source).slice(0, 80) || "asnm-prelaunch";
  const now = new Date().toISOString();
  const createProgramDraft = !isEvent && !listingId && !isOrganization;
  const createOrganizationDraft = isOrganization;
  const draftId = createProgramDraft
    ? await draftProgramId(intakeId)
    : createOrganizationDraft
      ? await draftOrganizationId(intakeId)
      : "";

  let stage = "intake-capture";
  let fresh;
  try {
    // Intake row + its pending delivery claim are one transaction, the same
    // shape the newsletter path writes. INSERT OR IGNORE makes a retry a no-op.
    await env.INTAKE.batch([
      env.INTAKE.prepare(
        `INSERT OR IGNORE INTO intake (id,received_at,site,kind,name,email,phone,summary,payload,source,is_canary) VALUES (?,?,'adaptivesportsnearme.com',?,?,?,?,?,?,?,0)`,
      ).bind(
        intakeId,
        now,
        isEvent
          ? EVENT_INTAKE_KIND
          : isOrganization
            ? ORGANIZATION_INTAKE_KIND
            : PROGRAM_INTAKE_KIND,
        contactName || null,
        email || null,
        contactPhone || null,
        summary,
        JSON.stringify(answers),
        source,
      ),
      env.INTAKE.prepare(
        "INSERT OR IGNORE INTO intake_delivery_claims (intake_id,state) VALUES (?,'pending')",
      ).bind(intakeId),
    ]);
    // In production DB (asnm-db) and INTAKE (atl-intake) are separate D1
    // databases, so one batch cannot span them. The submissions write is
    // idempotent on the same id, so a failure here is safe to retry.
    stage = "submission-capture";
    const submission = env.DB.prepare(
      `INSERT INTO submissions (kind, payload, contact_email, status, created_at)
       SELECT ?, ?, ?, 'new', ?
       WHERE NOT EXISTS (SELECT 1 FROM submissions WHERE kind = ? AND json_extract(payload, '$.intake_id') = ?)`,
    ).bind(
      submissionKind,
      JSON.stringify({ ...answers, intake_id: intakeId }),
      email || null,
      now,
      submissionKind,
      intakeId,
    );
    const writes = [submission];
    if (createOrganizationDraft) {
      writes.push(
        env.DB.prepare(
          `INSERT OR IGNORE INTO organizations
          (id, name, sport, sport_key, website_url, city, state, verification_status, status, is_public, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, 'unverified', 'active', 0, ?, ?)`,
        ).bind(
          draftId,
          program,
          sport || null,
          sport || null,
          siteUrl || null,
          city || null,
          stateRegion || null,
          now,
          now,
        ),
      );
    } else if (createProgramDraft) {
      writes.push(
        env.DB.prepare(
          `INSERT OR IGNORE INTO organizations (id, name, org_type, is_public, status, created_at, updated_at)
          VALUES ('a461f29b-0b89-4e17-b879-6a80e0abd101', 'Organization not yet assigned', 'placeholder', 1, 'active', ?, ?)`,
        ).bind(now, now),
        env.DB.prepare(
          `INSERT OR IGNORE INTO programs
          (id, organization_id, name, sport, sport_key, website_url, city, state, verification_status, status, is_public, created_at, updated_at)
          VALUES (?, 'a461f29b-0b89-4e17-b879-6a80e0abd101', ?, ?, ?, ?, ?, ?, 'unverified', 'active', 0, ?, ?)`,
        ).bind(
          draftId,
          program,
          sport || null,
          sport || null,
          siteUrl || null,
          city || null,
          stateRegion || null,
          now,
          now,
        ),
      );
    }
    const [result] = await env.DB.batch(writes);
    fresh = Number(result?.meta?.changes ?? result?.changes ?? 0) > 0;
  } catch (error) {
    const message = String(error?.message || "");
    const reason = /no such table|no such column|has no column named/i.test(
      message,
    )
      ? "database-schema-missing"
      : /constraint failed/i.test(message)
        ? "database-constraint"
        : "operation-failed";
    // Fixed categories only: raw errors can carry the bound email.
    console.error("Program submission failed closed", { stage, reason });
    return json(
      env.ENV_NAME === "staging"
        ? { ...programUnavailable, diagnostic: { stage, reason } }
        : programUnavailable,
      502,
    );
  }

  // The organization's team-only history gets one line (docs/specs/programs-that-come-back.md).
  // Best effort: the submission is already captured, so a failure here never un-saves it.
  if (fresh && listingId && program !== `listing ${listingId}`) {
    // an organization we found by that id
    try {
      const parts = [];
      if (sportsAnswer.length)
        parts.push(`sports: ${sportsSummary(sportsAnswer)}`);
      if (yearlyAnswer.length)
        parts.push(`yearly events: ${yearlySummary(yearlyAnswer)}`);
      if (notes) parts.push(`note: ${notes.slice(0, 160)}`);
      const who =
        relation === "run"
          ? "the organization"
          : relation === "attend"
            ? "someone who goes there"
            : "someone";
      if (checkup) parts.unshift(checkupSummary(checkup));
      const reasonWords = fixReason ? FIX_WORDS[fixReason] : "";
      const summary = confirming
        ? `Confirmation received from the organization${parts.length ? `. ${parts.join("; ")}` : ""}`
        : `Fix suggested by ${who}: ${[reasonWords, notes.slice(0, 200)].filter(Boolean).join(". ")}`;
      await logActivity(
        env.DB,
        listingId,
        confirming ? "confirmation" : "fix",
        summary,
        {
          actor: confirming ? "organization" : "visitor",
          ref: `intake ${intakeId}`,
        },
      );
    } catch (error) {
      console.error("activity log failed", {
        reason: String(error?.message || "").slice(0, 80),
      });
    }
  }

  // Captured. Correspondence never holds the response and never un-saves it.
  // The house notice is claim-gated (at most once); the submitter receipt goes
  // out only for the first capture of this id, so a retry does not mail twice.
  const notice = notifyIntake(env, intakeId);
  if (ctx?.waitUntil) ctx.waitUntil(notice);
  else await notice;
  if (fresh && email)
    await queueFormConfirmation(env, ctx, {
      kind: isEvent
        ? "event"
        : listingId
          ? "listing-update"
          : isOrganization
            ? "organization"
            : "program",
      email,
      program,
      key: intakeId,
    });

  return json({ ok: true });
}

// ---- Profiles (no passwords) -------------------------------------------------
const PROFILE_CACHE = "private, no-store"; // a profile is one person's data, never shared

async function handleProfileUpsert(request, env, ctx) {
  if (!env.DB)
    return json(
      {
        ok: false,
        error: "Profiles are temporarily unavailable. Please try again soon.",
      },
      503,
    );
  if (!env.PROFILE_SIGNING_KEY) {
    console.error("PROFILE_SIGNING_KEY not configured");
    return json(
      { ok: false, error: "Profiles are warming up. Please try again soon." },
      503,
    );
  }

  const data = await readBody(request);
  if (data === null)
    return json({ ok: false, error: "Could not read your submission." }, 400);

  // Honeypot — bots fill the hidden "company" field. Accept silently, do nothing.
  if (str(data.company)) return json({ ok: true });

  if (
    !(await verifyTurnstile(
      env,
      str(data.cf_token),
      request.headers.get("CF-Connecting-IP"),
    ))
  ) {
    return json(
      {
        ok: false,
        error: "Verification failed. Please reload the page and try again.",
      },
      403,
    );
  }

  const email = str(data.em);
  if (!email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
    return json({ ok: false, error: "Please enter a valid email." }, 422);
  }
  const name = str(data.name).slice(0, 200);
  const stateCode = validState(data.state);
  const newsletter =
    data.newsletter === true ||
    data.newsletter === "true" ||
    data.newsletter === "on" ||
    data.newsletter === "1";

  let validKeys;
  try {
    validKeys = await getValidSportKeys(env.DB);
  } catch (err) {
    console.error("sports lookup failed:", err);
    return json(
      {
        ok: false,
        error: "Profiles are temporarily unavailable. Please try again soon.",
      },
      503,
    );
  }
  const sports = parseSports(data.sports, validKeys);

  const session = await readProfileSession(
    request,
    env.DB,
    env.PROFILE_SIGNING_KEY,
  );
  if (!session)
    return json(
      { ok: false, error: "Sign in by email before creating or editing a profile." },
      401,
      PROFILE_CACHE,
    );

  let changed = false;
  let wasNewsletter = false;
  try {
    const existing = await getProfileById(env.DB, session.profileId);
    if (!existing)
      return json(
        {
          ok: false,
          error: "Your profile could not be found. Please start again.",
        },
        404,
      );
    if (String(existing.email).toLowerCase() !== email)
      return json(
        { ok: false, error: "Your email address is set by your sign-in link." },
        403,
        PROFILE_CACHE,
      );
    wasNewsletter = Number(existing.newsletter) === 1;
    changed = await updateProfile(env.DB, session.profileId, {
      email,
      name,
      state: stateCode,
      sports,
      newsletter,
    });
  } catch (err) {
    // Covers the UNIQUE(email) race between the read above and the write, on both
    // create and update (an update can also collide if the new email belongs to
    // someone else's profile).
    console.error("profile save failed:", err);
    return json(
      {
        ok: false,
        error:
          "That email already has a profile on another device. Recovery by email link is coming soon.",
      },
      409,
    );
  }

  // The switch reaches Resend, not only D1: on joins the list (Segment, ASNM
  // Topic, the welcome), off opts out of the ASNM Topic only. The profile save
  // already succeeded, so a list failure is logged and written to the ledger.
  if (newsletter && !wasNewsletter) {
    const result = await subscribeToNewsletter(env, email, "asnm-profile", {
      origin: new URL(request.url).origin,
    });
    if (result.welcomeJob) {
      if (ctx?.waitUntil) ctx.waitUntil(result.welcomeJob);
      else await result.welcomeJob;
    }
    if (!result.ok)
      console.error("profile newsletter opt-in failed:", result.error); // profile save already succeeded
  } else if (!newsletter && wasNewsletter && mailAllowed(env, email)) {
    const leave = setNewsletterTopic(env, email, "opt_out").catch(async (err) => {
      console.error("profile newsletter opt-out failed");
      await recordSendFailure(env, "asnm-profile-opt-out", email, err);
    });
    if (ctx?.waitUntil) ctx.waitUntil(leave);
    else await leave;
  }

  // Only when something was actually saved: a save with no change mails nobody.
  if (changed)
    await queueFormConfirmation(env, ctx, {
      kind: "profile-updated",
      email,
      key: `${session.profileId}:${await profileChangeKey(email, name, stateCode, sports, newsletter)}`,
    });
  return json({ ok: true, id: session.profileId, isNew: false }, 200, PROFILE_CACHE);
}

function logMailFailure(env, message, err) {
  const reason = err instanceof Error ? err.message : "unknown";
  // Staging previews intentionally run with MAIL_TRANSPORT="resend" and no
  // RESEND_API_KEY (docs/MAINTAINERS.md). Log that expected staging state at
  // warn level so Workers Real-Time Issues does not fire false alerts, while
  // keeping console.error for production and for any unexpected staging error.
  const log =
    env?.ENV_NAME === "staging" &&
    env?.MAIL_TRANSPORT === "resend" &&
    !mailConfigured(env) &&
    reason === "Mail transport is not configured"
      ? console.warn
      : console.error;
  log(message, { reason });
}

async function handleProfileLoginRequest(request, env, url) {
  if (!env.DB || !env.PROFILE_SIGNING_KEY)
    return json(
      { ok: false, error: "Sign-in is temporarily unavailable." },
      503,
      PROFILE_CACHE,
    );
  const data = await readBody(request);
  const email = validEmail(data?.email);
  const next = profileSubmissionPath(data?.next);
  if (!email)
    return json(
      { ok: false, error: "Enter a valid email address." },
      422,
      PROFILE_CACHE,
    );
  const unchecked = await signInCheckFailed(request, env, data, PROFILE_CACHE);
  if (unchecked) return unchecked;
  if (await signInLinkLimited(env, "profile", email))
    return json({ ok: false, error: SIGN_IN_LIMITED_MESSAGE }, 429, PROFILE_CACHE);
  try {
    const nonce = newLoginNonce();
    const token = await issueProfileLoginToken(env.DB, email, nonce);
    const link = new URL("/api/profile-auth/verify", url.origin);
    link.searchParams.set("token", token);
    if (next) link.searchParams.set("next", next);
    await sendProfileLoginLink(env, email, link.toString());
    const response = json({ ok: true }, 200, PROFILE_CACHE);
    response.headers.set(
      "Set-Cookie",
      serializeLoginNonce(PROFILE_LOGIN_NONCE, nonce),
    );
    return response;
  } catch (err) {
    logMailFailure(env, "profile login request failed", err);
    return json(
      {
        ok: false,
        error: "We could not send a sign-in link. Please try again.",
      },
      503,
      PROFILE_CACHE,
    );
  }
}

function profileLoginConfirmation(url) {
  const next = profileSubmissionPath(url.searchParams.get("next"));
  const action = next
    ? `/api/profile-auth/verify?next=${encodeURIComponent(next)}`
    : "/api/profile-auth/verify";
  return loginConfirmation("Confirm sign in", action, url);
}

function profileSubmissionPath(value) {
  const path = String(value || "");
  return PROFILE_SUBMISSION_PATHS.has(path) ? path : "";
}

async function handleProfileLoginVerify(request, url, env) {
  if (!env.DB || !env.PROFILE_SIGNING_KEY)
    return json(
      { ok: false, error: "Sign-in is temporarily unavailable." },
      503,
      PROFILE_CACHE,
    );
  try {
    const data = await readBody(request);
    const email = await consumeProfileLoginToken(
      env.DB,
      str(data?.token),
      readLoginNonce(request, PROFILE_LOGIN_NONCE),
    );
    if (!email)
      return json(
        {
          ok: false,
          error: "This sign-in link has expired or was already used.",
        },
        401,
        PROFILE_CACHE,
      );
    const id = await findOrCreateProfile(env.DB, email);
    const session = await createProfileSession(
      env.DB,
      id,
      env.PROFILE_SIGNING_KEY,
    );
    return new Response(null, {
      status: 303,
      headers: {
        "Cache-Control": "no-store",
        Location:
          profileSubmissionPath(url.searchParams.get("next")) || "/account",
        "Set-Cookie": serializeProfileCookie(session.id, session.signature),
      },
    });
  } catch (err) {
    console.error("profile login verification failed", {
      reason: err instanceof Error ? err.message : "unknown",
    });
    return json(
      {
        ok: false,
        error: "We could not sign you in. Please request a new link.",
      },
      503,
      PROFILE_CACHE,
    );
  }
}

async function handleProfileGet(request, env) {
  if (!env.DB) return json({ ok: false }, 503, PROFILE_CACHE);
  if (!env.PROFILE_SIGNING_KEY) {
    console.error("PROFILE_SIGNING_KEY not configured");
    return json({ ok: false }, 503, PROFILE_CACHE);
  }

  const session = await readProfileSession(
    request,
    env.DB,
    env.PROFILE_SIGNING_KEY,
  );
  if (!session) return json({ ok: false }, 401, PROFILE_CACHE);

  try {
    const profile = await getProfileWithFavorites(env.DB, session.profileId);
    if (!profile) return json({ ok: false }, 401, PROFILE_CACHE);
    return json({ ok: true, profile }, 200, PROFILE_CACHE);
  } catch (err) {
    console.error("profile fetch failed:", err);
    return json(
      { ok: false, error: "Profile temporarily unavailable" },
      500,
      PROFILE_CACHE,
    );
  }
}

async function handleProfileFavorite(request, env) {
  if (!env.DB)
    return json(
      {
        ok: false,
        error: "Profiles are temporarily unavailable. Please try again soon.",
      },
      503,
    );
  if (!env.PROFILE_SIGNING_KEY) {
    console.error("PROFILE_SIGNING_KEY not configured");
    return json(
      { ok: false, error: "Profiles are warming up. Please try again soon." },
      503,
    );
  }

  const session = await readProfileSession(
    request,
    env.DB,
    env.PROFILE_SIGNING_KEY,
  );
  if (!session)
    return json(
      { ok: false, error: "Create a free profile to save programs." },
      401,
    );

  const data = await readBody(request);
  if (data === null)
    return json({ ok: false, error: "Could not read your submission." }, 400);

  const orgId = str(data.org_id);
  if (!orgId) return json({ ok: false, error: "Missing program." }, 422);
  const on = data.on === true || data.on === "true" || data.on === "1";

  try {
    if (!(await orgExists(env.DB, orgId)))
      return json({ ok: false, error: "That program was not found." }, 404);
    await setFavorite(env.DB, session.profileId, orgId, on);
    return json({ ok: true, org_id: orgId, on });
  } catch (err) {
    console.error("favorite toggle failed:", err);
    return json(
      { ok: false, error: "Could not save right now. Please try again soon." },
      500,
    );
  }
}

async function handleProfileSaved(request, env) {
  if (!env.DB || !env.PROFILE_SIGNING_KEY)
    return json(
      { ok: false, error: "Saved items are temporarily unavailable." },
      503,
      PROFILE_CACHE,
    );
  const session = await readProfileSession(
    request,
    env.DB,
    env.PROFILE_SIGNING_KEY,
  );
  if (!session)
    return json(
      { ok: false, error: "Sign in to save items." },
      401,
      PROFILE_CACHE,
    );
  const data = await readBody(request);
  const kind = String(data?.kind || "").toLowerCase(),
    itemId = str(data?.item_id);
  const on = data?.on === true || data?.on === "true" || data?.on === "1";
  const saved = await setSavedItem(env.DB, session.profileId, kind, itemId, on);
  return saved
    ? json({ ok: true, kind, item_id: itemId, on }, 200, PROFILE_CACHE)
    : json(
      { ok: false, error: "That item was not found." },
      404,
      PROFILE_CACHE,
    );
}

async function handleProfileSignout(request, env) {
  await revokeLinkedAccountSessions(request, env);
  return accountSignoutResponse();
}

async function handleProfileSignoutEverywhere(request, env) {
  if (!env.DB || !env.PROFILE_SIGNING_KEY)
    return json({ ok: false, error: "Profiles are temporarily unavailable." }, 503);
  const session = await readProfileSession(
    request,
    env.DB,
    env.PROFILE_SIGNING_KEY,
  );
  if (!session) return json({ ok: false, error: "Sign in first." }, 401, PROFILE_CACHE);
  await revokeProfileSessions(env.DB, session.profileId);
  await revokeOrganizationSessionForRequest(request, env);
  return accountSignoutResponse();
}

async function revokeOrganizationSessionForRequest(request, env) {
  const secret = organizationAuthSecret(env);
  if (!env.DB || !secret) return;
  const session = await readOrganizationSession(request, env.DB, secret);
  if (session) await revokeOrganizationSession(env.DB, session.id);
}

async function revokeLinkedAccountSessions(request, env) {
  if (env.DB && env.PROFILE_SIGNING_KEY) {
    const session = await readProfileSession(
      request,
      env.DB,
      env.PROFILE_SIGNING_KEY,
    );
    if (session) await revokeProfileSession(env.DB, session.id);
  }
  await revokeOrganizationSessionForRequest(request, env);
}

function accountSignoutResponse() {
  const headers = new Headers({
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
  });
  headers.append("Set-Cookie", clearProfileCookie());
  headers.append("Set-Cookie", clearOrgCookie());
  return new Response(JSON.stringify({ ok: true }), { headers });
}

const ORGANIZATION_AUTH_CACHE = "private, no-store";

function organizationAuthReady(env) {
  return !!(env.DB && (env.ORG_AUTH_SIGNING_KEY || env.PROFILE_SIGNING_KEY));
}

function organizationAuthSecret(env) {
  return env.ORG_AUTH_SIGNING_KEY || env.PROFILE_SIGNING_KEY;
}

async function handleOrganizationLoginRequest(request, env, url) {
  if (!organizationAuthReady(env)) {
    console.error("organization authentication unavailable");
    return json(
      { ok: false, error: "Organization sign-in is temporarily unavailable." },
      503,
      ORGANIZATION_AUTH_CACHE,
    );
  }
  const data = await readBody(request);
  if (data === null)
    return json(
      { ok: false, error: "Could not read your request." },
      400,
      ORGANIZATION_AUTH_CACHE,
    );
  if (str(data.company))
    return json({ ok: true }, 200, ORGANIZATION_AUTH_CACHE);
  const email = validEmail(data.email || data.em);
  if (!email)
    return json(
      { ok: false, error: "Please enter a valid email." },
      422,
      ORGANIZATION_AUTH_CACHE,
    );
  const unchecked = await signInCheckFailed(request, env, data, ORGANIZATION_AUTH_CACHE);
  if (unchecked) return unchecked;
  try {
    const organizations = await organizationsForClaimEmail(env.DB, email);
    if (!organizations.length)
      return json({ ok: true }, 200, ORGANIZATION_AUTH_CACHE);
    // Answered like an unknown address, so the limit never tells a stranger
    // which addresses manage a listing.
    if (await signInLinkLimited(env, "organization", email))
      return json({ ok: true }, 200, ORGANIZATION_AUTH_CACHE);
    const nonce = newLoginNonce();
    const token = await issueLoginToken(env.DB, email, nonce);
    const link = new URL("/api/org-auth/verify", url.origin);
    link.searchParams.set("token", token);
    await sendOrganizationLoginLink(env, email, link.toString());
    const response = json({ ok: true }, 200, ORGANIZATION_AUTH_CACHE);
    response.headers.set(
      "Set-Cookie",
      serializeLoginNonce(ORG_LOGIN_NONCE, nonce),
    );
    return response;
  } catch (err) {
    logMailFailure(env, "organization login link failed", err);
    return json(
      { ok: false, error: "Organization sign-in is temporarily unavailable." },
      503,
      ORGANIZATION_AUTH_CACHE,
    );
  }
}

function organizationLoginConfirmation(url) {
  return loginConfirmation(
    "Organization sign in",
    "/api/org-auth/verify",
    url,
  );
}

async function handleOrganizationLoginVerify(request, url, env) {
  if (!organizationAuthReady(env) || !env.PROFILE_SIGNING_KEY)
    return json(
      { ok: false, error: "Organization sign-in is temporarily unavailable." },
      503,
      ORGANIZATION_AUTH_CACHE,
    );
  try {
    const data = await readBody(request);
    const email = await consumeLoginToken(
      env.DB,
      str(data?.token),
      readLoginNonce(request, ORG_LOGIN_NONCE),
    );
    if (!email)
      return json(
        {
          ok: false,
          error: "This sign-in link has expired or was already used.",
        },
        401,
        ORGANIZATION_AUTH_CACHE,
      );
    const session = await createOrganizationSession(
      env.DB,
      email,
      organizationAuthSecret(env),
    );
    const profileId = await findOrCreateProfile(env.DB, email);
    const profileSession = await createProfileSession(
      env.DB,
      profileId,
      env.PROFILE_SIGNING_KEY,
    );
    const headers = new Headers({
      "Cache-Control": "no-store",
      Location: "/manage",
    });
    headers.append(
      "Set-Cookie",
      serializeOrgCookie(session.id, session.signature),
    );
    headers.append(
      "Set-Cookie",
      serializeProfileCookie(profileSession.id, profileSession.signature),
    );
    return new Response(null, {
      status: 303,
      headers,
    });
  } catch (err) {
    console.error("organization login verification failed", {
      reason: err instanceof Error ? err.message : "unknown",
    });
    return json(
      { ok: false, error: "Organization sign-in is temporarily unavailable." },
      503,
      ORGANIZATION_AUTH_CACHE,
    );
  }
}

async function authorizedOrganizationSession(request, env) {
  if (!organizationAuthReady(env)) return null;
  const organizationSession = await readOrganizationSession(
    request,
    env.DB,
    organizationAuthSecret(env),
  );
  if (organizationSession)
    return { ...organizationSession, source: "organization" };

  if (!env.PROFILE_SIGNING_KEY) return null;
  const profileSession = await readProfileSession(
    request,
    env.DB,
    env.PROFILE_SIGNING_KEY,
  );
  if (!profileSession) return null;

  const profile = await getProfileById(env.DB, profileSession.profileId);
  const email = validEmail(profile?.email);
  return email
    ? {
        id: profileSession.id,
        profileId: profileSession.profileId,
        email,
        source: "profile",
      }
    : null;
}

async function handleOrganizationSignout(request, env) {
  await revokeLinkedAccountSessions(request, env);
  return accountSignoutResponse();
}

async function authorizedOrganizationDashboardSession(request, env) {
  const session = await authorizedOrganizationSession(request, env);
  if (!session) return { session: null, available: false };
  const available = await featureAvailable(
    env.DB,
    "organization-dashboard",
    session.email,
    fetch,
    env.RESEND_API_KEY,
  );
  return { session, available };
}

function organizationDashboardUnavailable() {
  return json(
    {
      ok: false,
      error: "The organization dashboard is not available to your beta tester group.",
    },
    403,
    ORGANIZATION_AUTH_CACHE,
  );
}

function isOrganizationDashboardPath(pathname) {
  return pathname === "/manage" || pathname.startsWith("/manage/");
}

async function organizationFeatureGateResponse(request, env, url) {
  if (request.method !== "GET" || !isOrganizationDashboardPath(url.pathname))
    return null;
  const session = await authorizedOrganizationSession(request, env);
  if (!session) return null;
  const available = await featureAvailable(
    env.DB,
    "organization-dashboard",
    session.email,
    fetch,
    env.RESEND_API_KEY,
  );
  if (available) return null;
  return new Response(featureUnavailableHtml(), {
    status: 403,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Robots-Tag": "noindex",
    },
  });
}

async function handleOrganizationSession(request, env) {
  const { session, available } = await authorizedOrganizationDashboardSession(
    request,
    env,
  );
  if (!session)
    return json(
      { ok: false, error: "Sign in to manage a program." },
      401,
      ORGANIZATION_AUTH_CACHE,
    );
  if (!available) return organizationDashboardUnavailable();
  try {
    return json(
      {
        ok: true,
        authSource: session.source || "organization",
        organizations: await organizationsForClaimEmail(env.DB, session.email),
      },
      200,
      ORGANIZATION_AUTH_CACHE,
    );
  } catch (err) {
    console.error("organization session fetch failed", {
      reason: err instanceof Error ? err.message : "unknown",
    });
    return json(
      { ok: false, error: "Organization details are temporarily unavailable." },
      503,
      ORGANIZATION_AUTH_CACHE,
    );
  }
}

async function handleManagedOrganizationGet(request, env, id) {
  const { session, available } = await authorizedOrganizationDashboardSession(
    request,
    env,
  );
  if (!session)
    return json(
      { ok: false, error: "Sign in to manage a program." },
      401,
      ORGANIZATION_AUTH_CACHE,
    );
  if (!available) return organizationDashboardUnavailable();
  try {
    const organization = await organizationForClaimEmail(
      env.DB,
      id,
      session.email,
    );
    return organization
      ? json({ ok: true, organization }, 200, ORGANIZATION_AUTH_CACHE)
      : json(
        { ok: false, error: "Program not found." },
        404,
        ORGANIZATION_AUTH_CACHE,
      );
  } catch (err) {
    console.error("managed organization fetch failed", {
      reason: err instanceof Error ? err.message : "unknown",
    });
    return json(
      { ok: false, error: "Organization details are temporarily unavailable." },
      503,
      ORGANIZATION_AUTH_CACHE,
    );
  }
}

async function handleManagedOrganizationUpdate(request, env, id) {
  const { session, available } = await authorizedOrganizationDashboardSession(
    request,
    env,
  );
  if (!session)
    return json(
      { ok: false, error: "Sign in to manage a program." },
      401,
      ORGANIZATION_AUTH_CACHE,
    );
  if (!available) return organizationDashboardUnavailable();
  const data = await readBody(request);
  if (data === null)
    return json(
      { ok: false, error: "Could not read your changes." },
      400,
      ORGANIZATION_AUTH_CACHE,
    );
  try {
    const organization = await updateClaimedOrganization(
      env.DB,
      id,
      session.email,
      data,
    );
    return organization
      ? json({ ok: true, organization }, 200, ORGANIZATION_AUTH_CACHE)
      : json(
        { ok: false, error: "Program not found." },
        404,
        ORGANIZATION_AUTH_CACHE,
      );
  } catch (err) {
    const reason = err instanceof Error ? err.message : "";
    if (reason === "address-not-found") {
      return json(
        {
          ok: false,
          error: "We couldn't find that address. Check it and try again.",
        },
        422,
        ORGANIZATION_AUTH_CACHE,
      );
    }
    if (
      [
        "name-required",
        "website-invalid",
        "url-invalid",
        "email-invalid",
        "sports-invalid",
      ].includes(reason)
    ) {
      return json(
        { ok: false, error: "Please check the program details and try again." },
        422,
        ORGANIZATION_AUTH_CACHE,
      );
    }
    console.error("managed organization update failed", {
      reason: reason || "unknown",
    });
    return json(
      { ok: false, error: "Could not save organization details right now." },
      503,
      ORGANIZATION_AUTH_CACHE,
    );
  }
}

async function handleManagedOrganizationItems(
  request,
  env,
  organizationId,
  kind,
  itemId,
) {
  const { session, available } = await authorizedOrganizationDashboardSession(
    request,
    env,
  );
  if (!session)
    return json(
      { ok: false, error: "Sign in to manage an organization." },
      401,
      ORGANIZATION_AUTH_CACHE,
    );
  if (!available) return organizationDashboardUnavailable();
  const operations =
    kind === "programs"
      ? {
        list: managedOrganizationPrograms,
        create: createManagedProgram,
        update: updateManagedProgram,
        remove: deleteManagedProgram,
      }
      : {
        list: managedOrganizationEvents,
        create: createManagedEvent,
        update: updateManagedEvent,
        remove: deleteManagedEvent,
      };
  try {
    if (!itemId && request.method === "GET") {
      const items = await operations.list(
        env.DB,
        organizationId,
        session.email,
      );
      return items === null
        ? json(
          { ok: false, error: "Organization not found." },
          404,
          ORGANIZATION_AUTH_CACHE,
        )
        : json({ ok: true, items }, 200, ORGANIZATION_AUTH_CACHE);
    }
    if (!itemId && request.method === "POST") {
      const data = await readBody(request);
      if (data === null)
        return json(
          { ok: false, error: "Could not read your changes." },
          400,
          ORGANIZATION_AUTH_CACHE,
        );
      const item = await operations.create(
        env.DB,
        organizationId,
        session.email,
        data,
      );
      return item === null
        ? json(
          { ok: false, error: "Organization not found." },
          404,
          ORGANIZATION_AUTH_CACHE,
        )
        : json({ ok: true, item }, 201, ORGANIZATION_AUTH_CACHE);
    }
    if (itemId && request.method === "PATCH") {
      const data = await readBody(request);
      if (data === null)
        return json(
          { ok: false, error: "Could not read your changes." },
          400,
          ORGANIZATION_AUTH_CACHE,
        );
      const item = await operations.update(
        env.DB,
        organizationId,
        itemId,
        session.email,
        data,
      );
      return item === null
        ? json(
          { ok: false, error: "Organization not found." },
          404,
          ORGANIZATION_AUTH_CACHE,
        )
        : item === false
          ? json(
            {
              ok: false,
              error: `${kind === "programs" ? "Program" : "Event"} not found.`,
            },
            404,
            ORGANIZATION_AUTH_CACHE,
          )
          : json({ ok: true, item }, 200, ORGANIZATION_AUTH_CACHE);
    }
    if (itemId && request.method === "DELETE") {
      const removed = await operations.remove(
        env.DB,
        organizationId,
        itemId,
        session.email,
      );
      return removed === null
        ? json(
          { ok: false, error: "Organization not found." },
          404,
          ORGANIZATION_AUTH_CACHE,
        )
        : removed
          ? json({ ok: true }, 200, ORGANIZATION_AUTH_CACHE)
          : json(
            {
              ok: false,
              error: `${kind === "programs" ? "Program" : "Event"} not found.`,
            },
            404,
            ORGANIZATION_AUTH_CACHE,
          );
    }
    return json(
      { ok: false, error: "Method not allowed" },
      405,
      ORGANIZATION_AUTH_CACHE,
    );
  } catch (err) {
    const reason = err instanceof Error ? err.message : "";
    if (
      [
        "name-required",
        "title-required",
        "start-invalid",
        "end-invalid",
        "website-invalid",
        "url-invalid",
        "year-invalid",
        "sports-invalid",
      ].includes(reason)
    ) {
      return json(
        { ok: false, error: "Please check the details and try again." },
        422,
        ORGANIZATION_AUTH_CACHE,
      );
    }
    console.error("managed organization item failed", {
      kind,
      reason: reason || "unknown",
    });
    return json(
      { ok: false, error: "Could not save right now. Please try again." },
      503,
      ORGANIZATION_AUTH_CACHE,
    );
  }
}

async function handleOrganizationApiWrite(request, env, kind, itemId) {
  if (
    (request.method === "POST" && itemId) ||
    (!itemId && request.method !== "POST") ||
    (itemId && !["PATCH", "PUT"].includes(request.method))
  )
    return json(
      { ok: false, error: "Method not allowed" },
      405,
      ORGANIZATION_AUTH_CACHE,
    );

  const { session, available } = await authorizedOrganizationDashboardSession(
    request,
    env,
  );
  if (!session)
    return json(
      { ok: false, error: "A signed-in organization session is required." },
      401,
      ORGANIZATION_AUTH_CACHE,
    );
  if (!available) return organizationDashboardUnavailable();

  if (
    !(request.headers.get("Content-Type") || "")
      .toLowerCase()
      .includes("application/json")
  )
    return json(
      { ok: false, error: "Send a JSON request body." },
      415,
      ORGANIZATION_AUTH_CACHE,
    );
  const data = await readBody(request);
  if (!data || typeof data !== "object" || Array.isArray(data))
    return json(
      { ok: false, error: "Could not read your JSON request." },
      400,
      ORGANIZATION_AUTH_CACHE,
    );

  const operations =
    kind === "programs"
      ? {
          create: createManagedProgram,
          update: updateManagedProgram,
          organizationForItem: publishedProgramOrganizationId,
        }
      : {
          create: createManagedEvent,
          update: updateManagedEvent,
          organizationForItem: publishedEventOrganizationId,
        };

  try {
    if (request.method === "POST") {
      const organizationId = await publishedClaimedOrganizationId(
        env.DB,
        str(data.organization_id),
        session.email,
      );
      if (!organizationId)
        return json(
          { ok: false, error: "Published organization not found." },
          404,
          ORGANIZATION_AUTH_CACHE,
        );
      const item = await operations.create(
        env.DB,
        organizationId,
        session.email,
        data,
      );
      return item
        ? json({ ok: true, item }, 201, ORGANIZATION_AUTH_CACHE)
        : json(
            { ok: false, error: "Published organization not found." },
            404,
            ORGANIZATION_AUTH_CACHE,
          );
    }

    const organizationId = await operations.organizationForItem(
      env.DB,
      itemId,
      session.email,
    );
    if (!organizationId)
      return json(
        { ok: false, error: `${kind === "programs" ? "Program" : "Event"} not found.` },
        404,
        ORGANIZATION_AUTH_CACHE,
      );
    const item = await operations.update(
      env.DB,
      organizationId,
      itemId,
      session.email,
      data,
    );
    return item
      ? json({ ok: true, item }, 200, ORGANIZATION_AUTH_CACHE)
      : json(
          { ok: false, error: `${kind === "programs" ? "Program" : "Event"} not found.` },
          404,
          ORGANIZATION_AUTH_CACHE,
        );
  } catch (err) {
    const reason = err instanceof Error ? err.message : "";
    if (
      [
        "name-required",
        "title-required",
        "start-invalid",
        "end-invalid",
        "website-invalid",
        "url-invalid",
        "year-invalid",
        "sports-invalid",
      ].includes(reason)
    )
      return json(
        { ok: false, error: "Please check the submitted item details." },
        422,
        ORGANIZATION_AUTH_CACHE,
      );
    console.error("organization API write failed", {
      kind,
      method: request.method,
      reason: reason || "unknown",
    });
    return json(
      { ok: false, error: "Could not save right now. Please try again." },
      503,
      ORGANIZATION_AUTH_CACHE,
    );
  }
}

const BETA_AUTH_CACHE = "private, no-store";

function maintenanceAssetPath(pathname) {
  return (
    /\.(?:css|js|svg|png|jpg|jpeg|webp|ico|woff2?|map)$/i.test(pathname) ||
    pathname.startsWith("/app/") ||
    pathname.startsWith("/assets/")
  );
}

async function maintenanceGateResponse(request, env, url) {
  if (maintenanceAssetPath(url.pathname)) return null;
  if (!(await maintenanceModeEnabled(env.DB))) return null;
  if (url.pathname.startsWith("/api/")) {
    return json(
      { ok: false, error: "Adaptive Sports Near Me is under maintenance." },
      503,
      BETA_AUTH_CACHE,
    );
  }
  return new Response(maintenanceHtml(), {
    status: 503,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Retry-After": "300",
      "X-Robots-Tag": "noindex",
    },
  });
}

function maintenanceHtml() {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Under maintenance | Adaptive Sports Near Me</title>
<meta name="robots" content="noindex">
<style>
@import url("https://fonts.googleapis.com/css2?family=Sofia+Sans:ital,wght@0,500;0,600;0,700;0,800;0,900&display=swap");

:root {
  color-scheme: light;
  --ink: #1a1a1a;
  --paper: #f3f3f3;
  --sand: #f0efec;
  --muted: #5f5d59;
  --coral: #ff5c39;
  --r: 15px;
}

@media (prefers-color-scheme: dark) {
  :root {
    color-scheme: dark !important;
    --ink: #f3f3f3 !important;
    --muted: #b7b4ad !important;
    --paper: #171716 !important;
    --sand: #2c2a26 !important;
  }
}

* {
  box-sizing: border-box;
}

body {
  display: flex;
  align-items: center;
  justify-content: center;
  min-height: 100vh;
  margin: 0;
  padding: 20px;
  background: var(--sand);
  color: var(--ink);
  font-family: "Sofia Sans", Arial, sans-serif;
}

main {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(280px, 0.9fr);
  overflow: hidden;
  width: min(90%, 1000px);
  min-height: 58vh;
  border-radius: var(--r);
  background: var(--paper);
  box-shadow: 0 8px 24px rgba(26, 26, 26, 0.1);
}

.intro {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  padding: min(50px, 5vw);
  background: var(--coral);
}

.brand {
  width: min(75px, 100%);
  height: auto;
  filter: brightness(0);
  opacity: 0.9;
}

.kicker {
  margin: auto 0 12px;
  padding: 5px 10px;
  border: 2px solid #1a1a1a;
  border-radius: 99px;
  font-size: 15px;
  font-weight: 800;
  letter-spacing: 0.04em;
  text-transform: uppercase;
}

h1 {
  margin: 0;
  font-size: clamp(34px, 6vw, 58px);
  font-weight: 900;
  letter-spacing: -0.055em;
  line-height: 0.85;
}

.intro p:last-child {
  margin: 20px 0 0;
  font-size: 19px;
  font-weight: 600;
  line-height: 1.2;
}

.intro * {
  color: #1a1a1a;
}

.message {
  align-self: center;
  padding: min(50px, 5vw);
}

.message h2 {
  margin: 0;
  font-size: 30px;
  font-weight: 800;
  letter-spacing: -0.03em;
  line-height: 1;
}

.message p {
  margin: 12px 0 0;
  color: var(--muted);
  font-size: 18px;
  line-height: 1.35;
}

@media (max-width: 720px) {
  body {
    padding: 0;
  }

  main {
    grid-template-columns: 1fr;
    width: 100%;
    min-height: 100vh;
    border-radius: 0;
  }

  .intro {
    min-height: 42vh;
    padding: 28px 24px;
  }

  .message {
    margin: auto 0;
    padding: 32px 24px;
  }
}
</style>
</head>
<body>
<main>
<section class="intro" aria-labelledby="maintenance-title">
<img class="brand" src="/app/logo.svg" alt="Adaptive Sports Near Me">
<p class="kicker">Temporarily unavailable</p>
<h1 id="maintenance-title">Find your place in adaptive sports.</h1>
<p>We are making updates to improve the directory.</p>
</section>
<section class="message" aria-labelledby="maintenance-message-title">
<h2 id="maintenance-message-title">We will be back shortly</h2>
<p>Adaptive Sports Near Me is under maintenance right now. Please try again in a few minutes.</p>
</section>
</main>
</body>
</html>`;
}

function featureUnavailableHtml() {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Feature access unavailable | Adaptive Sports Near Me</title>
<meta name="robots" content="noindex">
<style>
@import url("https://fonts.googleapis.com/css2?family=Sofia+Sans:ital,wght@0,400;0,500;0,600;0,700;0,800;0,900&display=swap");

:root {
  color-scheme: light;
  --ink: #1a1a1a;
  --paper: #f3f3f3;
  --sand: #f0efec;
  --muted: #5f5d59;
  --coral: #ff5c39;
  --r: 15px;
}

@media (prefers-color-scheme: dark) {
  :root {
    color-scheme: dark !important;
    --ink: #f3f3f3 !important;
    --muted: #b7b4ad !important;
    --paper: #171716 !important;
    --sand: #2c2a26 !important;
  }
}

* {
  box-sizing: border-box;
}

body {
  display: flex;
  align-items: center;
  justify-content: center;
  min-height: 100vh;
  margin: 0;
  padding: 20px;
  background: var(--sand);
  color: var(--ink);
  font-family: "Sofia Sans", Arial, sans-serif;
}

.feature {
  display: flex;
  overflow: hidden;
  width: min(90%, 1000px);
  min-height: 70vh;
  border-radius: var(--r);
  background: var(--paper);
  box-shadow: 0 8px 24px rgba(26, 26, 26, 0.1);
}

.feature-intro {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  padding: min(50px, 5vw);
  background: var(--coral);
}

.feature-intro * {
  color: #1a1a1a;
}

.feature-brand {
  width: min(75px, 100%);
  height: auto;
  filter: brightness(0);
  opacity: 0.9;
}

.feature-kicker {
  margin: 12px 0;
  padding: 5px 10px;
  border: 2px solid #1a1a1a;
  border-radius: 99px;
  font-size: 15px;
  font-weight: 800;
  letter-spacing: 0.04em;
  text-transform: uppercase;
}

.feature h1 {
  margin: 10px 0 0;
  font-size: clamp(32px, 6vw, 50px);
  font-weight: 900;
  letter-spacing: -0.055em;
  line-height: 0.85;
}

.feature-intro p:last-child {
  margin: 20px 0 0;
  font-size: 19px;
  font-weight: 600;
  line-height: 1.2;
}

.feature-card {
  align-self: center;
  padding: min(50px, 5vw);
}

.feature-card h2 {
  margin: 0;
  font-size: 30px;
  font-weight: 800;
  letter-spacing: -0.03em;
  line-height: 1;
}

.feature-card p {
  margin: 12px 0 26px;
  color: var(--muted);
  font-size: 18px;
  line-height: 1.35;
}

.feature-card a {
  display: inline-block;
  padding: 12px 18px;
  border-radius: 8px;
  background: var(--ink);
  color: var(--paper);
  font-size: 17px;
  font-weight: 700;
  text-decoration: none;
}

.feature-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
}

.feature-card button {
  padding: 12px 18px;
  border: 1px solid var(--ink);
  border-radius: 8px;
  background: transparent;
  color: var(--ink);
  font: inherit;
  font-size: 17px;
  font-weight: 700;
  cursor: pointer;
}

@media (max-width: 720px) {
  body {
    padding: 0;
  }

  .feature {
    flex-direction: column;
    width: 100%;
    min-height: 100vh;
    border-radius: 0;
  }

  .feature-intro {
    min-height: 42vh;
    padding: 28px 24px;
  }

  .feature-kicker {
    margin-top: auto;
  }

  .feature h1 {
    font-size: clamp(20px, 10vw, 58px);
  }

  .feature-intro p:last-child {
    font-size: 18px;
  }

  .feature-card {
    margin: auto 0;
    padding: 32px 24px;
  }
}
</style>
</head>
<body>
<main class="feature">
<section class="feature-intro" aria-labelledby="feature-title">
<img class="feature-brand" src="/app/logo.svg" alt="Adaptive Sports Near Me">
<p class="feature-kicker">Early access</p>
<h1 id="feature-title">Find your place in adaptive sports.</h1>
<p>We are testing new tools with selected groups before they are available to everyone.</p>
</section>
<section class="feature-card" aria-labelledby="feature-access-title">
<h2 id="feature-access-title">This feature is still in testing</h2>
<p>Your account does not have access to the Organization Dashboard at this time. Please check back as we expand access.</p>
<div class="feature-actions">
<a href="/">Return home</a>
<button id="switch-email" type="button">Switch email</button>
</div>
</section>
</main>
<script>
document.getElementById("switch-email").addEventListener("click", async (event) => {
  event.currentTarget.disabled = true;
  await Promise.allSettled([
    fetch("/api/org-auth/signout", { method: "POST" }),
    fetch("/api/beta-auth/signout", { method: "POST" }),
  ]);
  location.assign("/");
});
</script>
</body>
</html>`;
}

function betaPageHtml(card, script = "") {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Adaptive Sports Near Me beta</title><meta name="robots" content="noindex"><style>@import url("https://fonts.googleapis.com/css2?family=Sofia+Sans:ital,wght@0,400;0,500;0,600;0,700;0,800;0,900;1,500&display=swap");
:root {
	color-scheme: light;
	--ink: #1a1a1a;
	--paper: #f3f3f3;
	--sand: #f0efec;
	--line: #cfccc5;
	--muted: #5f5d59;
	--coral: #ff5c39;
	--r: 15px;
}

@media (prefers-color-scheme: dark) {
  :root {
    color-scheme: dark !important;
    --ink: #f3f3f3 !important;
    --muted: #b7b4ad !important;
    --paper: #171716 !important;
    --sand: #2c2a26 !important;
  }
}

* {
	box-sizing: border-box;
}

body {
	margin: 0;
	min-height: 100vh;
	background: var(--sand);
	color: var(--ink);
	font-family: "Sofia Sans", Arial, sans-serif;
	padding: 20px;
  display: flex;
  align-items: center;
  justify-content: center;
}

.beta {
  width: min(90%, 1000px);
	margin: auto;
	display: flex;
	background: var(--paper);
	border-radius: var(--r);
	box-shadow: 0 8px 24px rgba(26,26,26,.1);
	overflow: hidden;
  min-height: 70vh;
}

.beta-intro {
	background: var(--coral);
	padding: min(50px, 5vw);
	display: flex;
	flex-direction: column;
	align-items: flex-start;
}

.beta-intro * {
  color: #1a1a1a;
}

.beta-brand {
	display: block;
	width: min(75px, 100%);
	height: auto;
  filter: brightness(0);
  opacity: 0.9;
}

.beta-kicker {
	margin: 12px 0;
	padding: 5px 10px;
	border: 2px solid #1a1a1a;
	border-radius: 99px;
	font-size: 15px;
	font-weight: 800;
	letter-spacing: 0.04em;
	text-transform: uppercase;
}

.beta h1 {
	margin: 0;
	font-size: clamp(32px, 6vw, 50px);
	line-height: 0.85;
  margin-top: 10px;
	letter-spacing: -0.055em;
	font-weight: 900;
}

.beta-intro p:last-child {
  margin: 20px 0 0;
  font-size: 19px;
  line-height: 1.2;
	font-weight: 600;
}

.beta-card {
	align-self: center;
	padding: min(50px, 5vw);
}

.beta-card h2 {
	margin: 0;
	font-size: 30px;
	line-height: 1;
	font-weight: 800;
	letter-spacing: -0.03em;
}

.beta-card > p {
	margin: 12px 0 26px;
	color: var(--muted);
	font-size: 18px;
	line-height: 1.35;
}

.beta label {
	display: block;
	font-size: 16px;
	font-weight: 700;
}

.beta input {
	width: 100%;
	height: 52px;
	margin-top: 8px;
	padding: 0 14px;
	border: 1px solid var(--ink);
	border-radius: 8px;
	background: transparent;
	color: var(--ink);
	font: inherit;
	font-size: 18px;
}

.beta input:focus {
	outline: 3px solid var(--ink);
	outline-offset: 2px;
}

.beta button {
	width: 100%;
	min-height: 52px;
	margin-top: 14px;
	border: 0;
	border-radius: 8px;
	background: var(--sand);
	color: var(--ink);
	font:
		700 17px "Sofia Sans",
		Arial,
		sans-serif;
	cursor: pointer;
	transition:
		background-color 0.18s ease,
		transform 0.18s ease;
}

.beta button:active {
	transform: translateY(1px);
}

.beta [role="status"] {
	min-height: 1.5em;
	margin: 14px 0 0;
	color: var(--muted);
	font-size: 16px;
	line-height: 1.35;
}

.beta [role="status"]:empty {
  display: none;
}

.beta-access-dialog {
	position: fixed;
	inset: 0;
	z-index: 1;
	display: grid;
	place-items: center;
	padding: 20px;
	background: rgba(26, 26, 26, 0.56);
}

.beta-access-dialog[hidden] {
	display: none;
}

.beta-access-dialog__card {
	width: min(100%, 460px);
	padding: 32px;
	border: 1px solid var(--line);
	border-radius: var(--r);
	background: var(--paper);
	box-shadow: 0 16px 48px rgba(26, 26, 26, 0.24);
}

.beta-access-dialog__card h2 {
	margin: 0;
	font-size: 28px;
	line-height: 1;
	letter-spacing: -0.03em;
}

.beta-access-dialog__card p {
	margin: 14px 0 0;
	font-size: 18px;
	line-height: 1.35;
}

.beta-access-dialog__card a {
	color: inherit;
	font-weight: 800;
}

@media (max-width: 720px) {
	body {
		padding: 0;
	}

	.beta {
		min-height: 100vh;
		border-radius: 0;
    width: 100%;
    flex-direction: column;
	}

	.beta-intro {
		min-height: 42vh;
		padding: 28px 24px;
	}

	.beta-kicker {
		margin-top: auto;
	}

	.beta h1 {
		font-size: clamp(20px, 10vw, 58px);
	}

	.beta-intro p:last-child {
		font-size: 18px;
	}

	.beta-card {
		margin: auto 0;
		border-width: 1px 0 0;
		border-radius: 0;
		padding: 32px 24px;
	}
}
</style></head><body><main class="beta"><section class="beta-intro" aria-labelledby="beta-title"><img class="beta-brand" src="/app/logo.svg" alt="Adaptive Sports Near Me"><p class="beta-kicker">Early access</p><h1 id="beta-title">Find your place in adaptive sports.</h1><p>Adaptive Sports Near Me is in beta. Your feedback helps make the directory useful for everyone.</p></section>${card}</main>${script}</body></html>`;
}

// Sign in form. On load it asks /api/beta-auth/session whether this browser
// already holds a live beta session and reloads the page if so, which rescues
// testers whose earlier link did create a session (including older Strict
// cookies). A 10 second guard stops a reload loop if the gate ever disagrees.
// The reload stays on this origin: a path like //evil.example would otherwise
// be read as a protocol relative URL, so anything not starting with a single
// slash falls back to /, and the target is always prefixed with our origin.
function betaHtml() {
  return renderBetaLandingHtml(`<script>
const p = location.pathname;
const back = p.charAt(0) === "/" && p.charAt(1) !== "/" && p.charAt(1) !== "\\\\" ? p + location.search : "/";
const form = document.getElementById("beta-login");
const status = document.getElementById("status");
const accessDialog = document.getElementById("beta-access-dialog");
const accessClose = document.getElementById("beta-access-close");

function closeAccessDialog() {
  accessDialog.hidden = true;
}

function showAccessDialog() {
  accessDialog.hidden = false;
  accessClose.focus();
}

if (location.pathname !== "/") history.replaceState(null, "", "/");

fetch("/api/beta-auth/session", { credentials: "same-origin", cache: "no-store" })
  .then((response) => response.ok ? response.json() : null)
  .then((body) => {
    if (!body || !body.ok) return;
    const key = "asnm-beta-heal";
    const timestamp = Date.now();
    try {
      if (timestamp - Number(sessionStorage.getItem(key) || 0) < 10000) return;
      sessionStorage.setItem(key, String(timestamp));
    } catch (_) {
      return;
    }
    location.replace(location.origin + back);
  })
  .catch(() => {});

accessClose.addEventListener("click", closeAccessDialog);
accessDialog.addEventListener("click", (event) => {
  if (event.target === accessDialog) closeAccessDialog();
});

// The spam check (Turnstile). The script loads when someone starts the form, and only shows a
// challenge, above the button, when Cloudflare asks for one.
let checkWidget = null;
let checkDone = null;
function loadCheck() {
  if (window.turnstile || document.querySelector("script[data-check]")) return;
  const script = document.createElement("script");
  script.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
  script.async = true;
  script.setAttribute("data-check", "");
  script.onerror = () => script.remove();
  document.head.appendChild(script);
}
function checkToken() {
  loadCheck();
  return new Promise((resolve) => {
    const done = (token) => { checkDone = null; resolve(token || ""); };
    checkDone = done;
    const settle = (token) => { if (checkDone) checkDone(token); };
    const started = Date.now();
    (function run() {
      if (checkDone !== done) return;
      if (!window.turnstile) {
        if (Date.now() - started > 8000) return done("");
        return setTimeout(run, 100);
      }
      try {
        if (checkWidget == null)
          checkWidget = window.turnstile.render(document.getElementById("beta-check"), {
            sitekey: "0x4AAAAAADr2WPepRgjp8g-R",
            appearance: "interaction-only",
            execution: "execute",
            size: "flexible",
            callback: settle,
            "error-callback": () => { settle(""); return true; },
            "timeout-callback": () => settle(""),
            "before-interactive-callback": () => {
              if (!checkDone) return;
              document.getElementById("beta-check").style.marginTop = "12px";
              status.textContent = "Complete the check above the button to continue.";
            },
            "after-interactive-callback": () => {
              if (!checkDone) return;
              status.textContent = "Sending your sign-in link...";
            },
          });
        else window.turnstile.reset(checkWidget);
        window.turnstile.execute(checkWidget);
      } catch (_) {
        done("");
      }
    })();
    // Long, because a person may have a challenge to finish.
    setTimeout(() => { if (checkDone === done) done(""); }, 120000);
  });
}
form.addEventListener("focusin", loadCheck, { once: true });

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!form.reportValidity()) return;
  const button = form.querySelector("button[type=submit]");
  button.disabled = true;
  status.textContent = "Sending your sign-in link...";
  try {
    const token = await checkToken();
    if (!token && !["localhost", "127.0.0.1", "[::1]"].includes(location.hostname)) {
      status.textContent = "The spam check didn't finish. Reload the page and try again.";
      return;
    }
    const response = await fetch("/api/beta-auth/request-link", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: form.email.value, cf_token: token }),
    });
    const body = await response.json();
    if (response.status === 403 && body.code === "beta-access-required") {
      status.textContent = "";
      showAccessDialog();
      return;
    }
    status.textContent = response.ok && body.ok ? "Check your email for a one-time sign-in link." : (body.error || "We could not send a sign-in link.");
  } catch (_) {
    status.textContent = "We could not send a sign-in link.";
  } finally {
    button.disabled = false;
  }
});
</script>`);
}

const DECEMBER_1_2026_EASTERN_START = Date.parse("2026-12-01T05:00:00.000Z");
const DECEMBER_2_2026_EASTERN_START = Date.parse("2026-12-02T05:00:00.000Z");

export function isDecemberFirstPublicAccess(now = Date.now()) {
  return (
    now >= DECEMBER_1_2026_EASTERN_START &&
    now < DECEMBER_2_2026_EASTERN_START
  );
}

export function isPrelaunchGateEnabled(env, now = Date.now()) {
  if (env.PRELAUNCH !== "true") return false;
  if ((env.ENV_NAME || "production") !== "production") return true;
  return !isDecemberFirstPublicAccess(now);
}

async function prelaunchGate(request, env, url, ctx) {
  if (!isPrelaunchGateEnabled(env)) return null;
  const path = url.pathname;
  const admin =
    path === "/admin" ||
    path.startsWith("/admin/") ||
    path.startsWith("/api/admin-") ||
    path.startsWith("/api/admin-data/");
  const beta = path.startsWith("/api/beta-auth/");
  // Page counts (/a/script.js, /a/api/send) are not an asset: only signed-in testers count.
  const analytics = path.startsWith("/a/");
  const asset =
    !analytics &&
    (/\.(?:css|js|svg|png|jpg|jpeg|webp|ico|woff2?|map)$/i.test(path) ||
      path.startsWith("/beta/art/") ||
      path.startsWith("/app/") ||
      path.startsWith("/assets/"));
  if (admin || beta || asset) return null;
  const session = betaAuthReady(env)
    ? await readBetaSession(request, env.DB, betaAuthSecret(env))
    : null;
  if (session) {
    // At most one write per tester per UTC day, off the request path.
    if (ctx?.waitUntil) ctx.waitUntil(touchBetaTesterLastSeen(env.DB, session.email));
    return null;
  }
  if (analytics)
    return new Response(null, {
      status: 204,
      headers: { "Cache-Control": "no-store" },
    });
  if (path.startsWith("/api/"))
    return json(
      { ok: false, error: "Beta access is required." },
      401,
      BETA_AUTH_CACHE,
    );
  return new Response(betaHtml(), {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Robots-Tag": "noindex",
    },
  });
}

async function handleBetaLoginRequest(request, env, url) {
  if (!betaAuthReady(env))
    return json(
      { ok: false, error: "Beta sign-in is temporarily unavailable." },
      503,
      BETA_AUTH_CACHE,
    );
  const data = await readBody(request);
  const email = validEmail(data?.email || data?.em);
  if (!email)
    return json(
      { ok: false, error: "Enter a valid email address." },
      422,
      BETA_AUTH_CACHE,
    );
  const unchecked = await signInCheckFailed(request, env, data, BETA_AUTH_CACHE);
  if (unchecked) return unchecked;
  if (!(await isBetaTester(env.DB, email)))
    return json(
      {
        ok: false,
        error: "This email does not have beta access.",
        code: "beta-access-required",
      },
      403,
      BETA_AUTH_CACHE,
    );
  if (await signInLinkLimited(env, "beta", email))
    return json({ ok: false, error: SIGN_IN_LIMITED_MESSAGE }, 429, BETA_AUTH_CACHE);
  try {
    const token = await issueBetaLoginToken(env.DB, email);
    const link = new URL("/api/beta-auth/verify", url.origin);
    link.searchParams.set("token", token);
    await sendBetaLoginLink(env, email, link.toString());
    return json({ ok: true }, 200, BETA_AUTH_CACHE);
  } catch (err) {
    logMailFailure(env, "beta login link failed", err);
    return json(
      {
        ok: false,
        error: "We could not send a sign-in link. Please try again.",
      },
      503,
      BETA_AUTH_CACHE,
    );
  }
}

function betaEscape(value) {
  return String(value).replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c],
  );
}

function betaAuthPage(status, card, script = "", headers = {}) {
  return new Response(betaPageHtml(card, script), {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Robots-Tag": "noindex",
      ...headers,
    },
  });
}

function betaLinkProblem(status, message) {
  return betaAuthPage(
    status,
    `<section class="beta-card" aria-labelledby="beta-problem-title"><h2 id="beta-problem-title">This link did not work</h2><p>${message}</p><form method="get" action="/"><button type="submit">Send me a new link</button></form></section>`,
  );
}

async function alreadySignedIn(request, env) {
  return !!(await readBetaSession(request, env.DB, betaAuthSecret(env)));
}

function betaGoHome() {
  return new Response(null, {
    status: 303,
    headers: { "Cache-Control": "no-store", Location: "/" },
  });
}

const BETA_LINK_EXPIRED =
  "This sign-in link has expired, was already used, or no longer has beta access. Sign-in links last 30 minutes and work once.";
const BETA_LINK_UNAVAILABLE =
  "Beta sign-in is temporarily unavailable. Please try again in a few minutes.";

// GET only shows a confirm button. Email apps and mail scanners open links with
// GET, so nothing here consumes the token or sets a cookie.
async function betaLoginConfirmation(request, url, env) {
  if (!betaAuthReady(env)) return betaLinkProblem(503, BETA_LINK_UNAVAILABLE);
  const token = url.searchParams.get("token") || "";
  try {
    const email = await peekBetaLoginToken(env.DB, token);
    if (!email || !(await isBetaTester(env.DB, email)))
      return (await alreadySignedIn(request, env))
        ? betaGoHome()
        : betaLinkProblem(401, BETA_LINK_EXPIRED);
  } catch (err) {
    console.error("beta login confirmation failed", {
      reason: err instanceof Error ? err.message : "unknown",
    });
    return betaLinkProblem(503, BETA_LINK_UNAVAILABLE);
  }
  return betaAuthPage(
    200,
    `<section class="beta-card" aria-labelledby="beta-confirm-title"><h2 id="beta-confirm-title">You are almost in</h2><p>Press the button to open the beta on this browser.</p><form method="post" action="/api/beta-auth/verify"><input type="hidden" name="token" value="${betaEscape(token)}"><button type="submit">Open the beta</button></form></section>`,
    // Drop the token from the address bar and history; the form still holds it.
    `<script>history.replaceState(null,'','/api/beta-auth/verify');</script>`,
    // same-origin, not no-referrer: no-referrer would make the button's POST
    // send Origin: null, which the POST handler refuses.
    { "Referrer-Policy": "same-origin" },
  );
}

// POST from the confirm page consumes the token once, creates the session and
// sets the SameSite=Lax cookie. The redirect to / is then same site, so the
// browser sends the cookie and the gate lets the tester in.
async function handleBetaLoginVerify(request, url, env) {
  if (!betaAuthReady(env)) return betaLinkProblem(503, BETA_LINK_UNAVAILABLE);
  const origin = request.headers.get("Origin");
  const fetchSite = request.headers.get("Sec-Fetch-Site");
  if (
    (origin && origin !== url.origin) ||
    (fetchSite && fetchSite !== "same-origin")
  )
    return betaLinkProblem(
      403,
      "Please open the sign-in link from your email again, or request a new one.",
    );
  try {
    const data = await readBody(request);
    const email = await consumeBetaLoginToken(env.DB, str(data?.token));
    if (!email || !(await isBetaTester(env.DB, email)))
      // A double tap on the button lands here after the first POST already
      // signed this browser in. Send it home instead of showing an error.
      return (await alreadySignedIn(request, env))
        ? betaGoHome()
        : betaLinkProblem(401, BETA_LINK_EXPIRED);
    const session = await createBetaSession(
      env.DB,
      email,
      betaAuthSecret(env),
    );
    return new Response(null, {
      status: 303,
      headers: {
        "Cache-Control": "no-store",
        Location: "/",
        "Set-Cookie": serializeBetaCookie(session.id, session.signature),
      },
    });
  } catch (err) {
    console.error("beta login verification failed", {
      reason: err instanceof Error ? err.message : "unknown",
    });
    return betaLinkProblem(
      503,
      "We could not sign you in. Please request a new link.",
    );
  }
}

async function handleBetaSession(request, env) {
  if (!betaAuthReady(env)) return json({ ok: false }, 503, BETA_AUTH_CACHE);
  const secret = betaAuthSecret(env);
  const session = await readBetaSession(request, env.DB, secret);
  if (!session) return json({ ok: false }, 401, BETA_AUTH_CACHE);
  // Re-issue the cookie so sessions created while it was SameSite=Strict are
  // upgraded to Lax the first time the sign in page checks them.
  const response = json(
    { ok: true, email: session.email },
    200,
    BETA_AUTH_CACHE,
  );
  response.headers.append(
    "Set-Cookie",
    serializeBetaCookie(session.id, await signProfileId(session.id, secret)),
  );
  return response;
}

async function handleAdminBetaTesters(request, env, url) {
  const session = await authorizedAdminSession(request, env);
  if (!session)
    return json(
      { ok: false, error: "Sign in to access the admin dashboard." },
      401,
      ADMIN_AUTH_CACHE,
    );
  try {
    if (request.method === "GET")
      return json(
        { ok: true, items: await listBetaTesters(env.DB) },
        200,
        ADMIN_AUTH_CACHE,
      );
    if (request.method === "POST") {
      const data = await readBody(request);
      const addingTester = Object.hasOwn(data || {}, "name");
      const item = await setBetaTester(
        env.DB,
        data?.email,
        data?.enabled !== false && data?.enabled !== 0 && data?.enabled !== "0",
        addingTester
          ? {
            name: data?.name,
            organization: data?.organization,
            phone: data?.phone,
          }
          : null,
      );
      // The tester is saved before the invitation goes out. A failed invitation
      // must not read as a failed save, or the admin presses Add again and the
      // tester gets two. The save stands; the answer says the invitation did not
      // go, and the ledger keeps it for follow up.
      let invitation = "not-requested";
      if (addingTester && item.enabled && data?.sendInvitation === true) {
        try {
          const sent = await sendBetaTesterInvitation(env, item.email, item.name, url.origin);
          invitation = sent?.dropped ? "not-sent-outside-production" : "sent";
        } catch (err) {
          invitation = "failed";
          logMailFailure(env, "beta invitation failed", err);
          await recordSendFailure(env, "asnm-beta-invite", item.email, err);
        }
      }
      return json(
        {
          ok: true,
          item,
          invitation,
          ...(invitation === "failed"
            ? {
                warning:
                  "The tester is saved, but the invitation email did not go out. Don't add them again; we'll follow up.",
              }
            : {}),
        },
        200,
        ADMIN_AUTH_CACHE,
      );
    }
    return json(
      { ok: false, error: "Method not allowed" },
      405,
      ADMIN_AUTH_CACHE,
    );
  } catch (err) {
    if (err instanceof Error && err.message === "email-invalid")
      return json(
        { ok: false, error: "Enter a valid email address." },
        422,
        ADMIN_AUTH_CACHE,
      );
    if (err instanceof Error && err.message === "name-required")
      return json(
        { ok: false, error: "Enter the beta tester's name." },
        422,
        ADMIN_AUTH_CACHE,
      );
    console.error("admin beta tester update failed", {
      reason: err instanceof Error ? err.message : "unknown",
    });
    return json(
      { ok: false, error: "Beta testers are temporarily unavailable." },
      503,
      ADMIN_AUTH_CACHE,
    );
  }
}

const ADMIN_AUTH_CACHE = "private, no-store";

function adminAuthSecret(env) {
  return (
    env.ADMIN_AUTH_SIGNING_KEY ||
    env.ORG_AUTH_SIGNING_KEY ||
    env.PROFILE_SIGNING_KEY
  );
}

function adminAuthReady(env) {
  return !!(env.DB && adminAuthSecret(env));
}

async function authorizedAdminSession(request, env) {
  if (!adminAuthReady(env)) return null;
  return readAdminSession(request, env.DB, adminAuthSecret(env));
}

async function handleAdminLoginRequest(request, env, url) {
  if (!adminAuthReady(env))
    return json(
      { ok: false, error: "Admin sign-in is temporarily unavailable." },
      503,
      ADMIN_AUTH_CACHE,
    );
  const data = await readBody(request);
  if (data === null)
    return json(
      { ok: false, error: "Could not read your request." },
      400,
      ADMIN_AUTH_CACHE,
    );
  if (str(data.company)) return json({ ok: true }, 200, ADMIN_AUTH_CACHE);
  const email = isAdminEmail(data.email || data.em);
  if (!email)
    return json(
      {
        ok: false,
        error:
          "Use an @adaptivesportsnearme.com or @faisaln.com email address.",
      },
      403,
      ADMIN_AUTH_CACHE,
    );
  const unchecked = await signInCheckFailed(request, env, data, ADMIN_AUTH_CACHE);
  if (unchecked) return unchecked;
  if (await signInLinkLimited(env, "admin", email))
    return json({ ok: false, error: SIGN_IN_LIMITED_MESSAGE }, 429, ADMIN_AUTH_CACHE);
  try {
    const nonce = newLoginNonce();
    const token = await issueAdminLoginToken(env.DB, email, nonce);
    const link = new URL("/api/admin-auth/verify", url.origin);
    link.searchParams.set("token", token);
    await sendAdminLoginLink(env, email, link.toString());
    const response = json({ ok: true }, 200, ADMIN_AUTH_CACHE);
    response.headers.set(
      "Set-Cookie",
      serializeLoginNonce(ADMIN_LOGIN_NONCE, nonce),
    );
    return response;
  } catch (err) {
    logMailFailure(env, "admin login link failed", err);
    return json(
      { ok: false, error: "Admin sign-in is temporarily unavailable." },
      503,
      ADMIN_AUTH_CACHE,
    );
  }
}

function adminLoginConfirmation(url) {
  return loginConfirmation("Admin sign in", "/api/admin-auth/verify", url);
}

async function handleAdminLoginVerify(request, url, env) {
  if (!adminAuthReady(env))
    return json(
      { ok: false, error: "Admin sign-in is temporarily unavailable." },
      503,
      ADMIN_AUTH_CACHE,
    );
  try {
    const data = await readBody(request);
    const email = await consumeAdminLoginToken(
      env.DB,
      str(data?.token),
      readLoginNonce(request, ADMIN_LOGIN_NONCE),
    );
    if (!email)
      return json(
        {
          ok: false,
          error: "This sign-in link has expired or was already used.",
        },
        401,
        ADMIN_AUTH_CACHE,
      );
    const session = await createAdminSession(
      env.DB,
      email,
      adminAuthSecret(env),
    );
    return new Response(null, {
      status: 303,
      headers: {
        "Cache-Control": "no-store",
        Location: "/admin",
        "Set-Cookie": serializeAdminCookie(session.id, session.signature),
      },
    });
  } catch (err) {
    console.error("admin login verification failed", {
      reason: err instanceof Error ? err.message : "unknown",
    });
    return json(
      { ok: false, error: "Admin sign-in is temporarily unavailable." },
      503,
      ADMIN_AUTH_CACHE,
    );
  }
}

async function handleAdminSession(request, env) {
  const session = await authorizedAdminSession(request, env);
  return session
    ? json({ ok: true, email: session.email }, 200, ADMIN_AUTH_CACHE)
    : json(
      { ok: false, error: "Sign in to access the admin dashboard." },
      401,
      ADMIN_AUTH_CACHE,
    );
}

async function handleAdminSignout(request, env) {
  if (!adminAuthReady(env)) return adminSignoutFailed("not configured");
  try {
    await revokeAdminSession(request, env.DB, adminAuthSecret(env));
    return adminSignoutResponse();
  } catch (err) {
    return adminSignoutFailed(err instanceof Error ? err.message : "unknown");
  }
}

async function handleAdminSignoutEverywhere(request, env) {
  if (!adminAuthReady(env)) return adminSignoutFailed("not configured");
  try {
    const session = await readAdminSession(
      request,
      env.DB,
      adminAuthSecret(env),
      { extend: false },
    );
    if (!session)
      return json(
        {
          ok: false,
          error:
            "Your session has ended. Sign in again, then choose Sign out everywhere.",
        },
        401,
        ADMIN_AUTH_CACHE,
      );
    await revokeAdminSessions(env.DB, session.email);
    return adminSignoutResponse();
  } catch (err) {
    return adminSignoutFailed(err instanceof Error ? err.message : "unknown");
  }
}

function adminSignoutResponse() {
  const response = json({ ok: true }, 200, ADMIN_AUTH_CACHE);
  response.headers.set("Set-Cookie", clearAdminCookie());
  return response;
}

// Keep the cookie: the session may still be live, and signing out again needs it.
function adminSignoutFailed(reason) {
  console.error("admin sign-out failed", { reason });
  return json(
    { ok: false, error: "We couldn't sign you out. Please try again." },
    503,
    ADMIN_AUTH_CACHE,
  );
}

async function handleAdminData(request, env, url, kind, id) {
  const session = await authorizedAdminSession(request, env);
  if (!session)
    return json(
      { ok: false, error: "Sign in to access the admin dashboard." },
      401,
      ADMIN_AUTH_CACHE,
    );
  try {
    if (!id && request.method === "GET") {
      const result = await listAdminItems(env.DB, kind, {
        query: url.searchParams.get("q") || "",
        limit: url.searchParams.get("limit"),
        offset: url.searchParams.get("offset"),
      });
      return result
        ? json({ ok: true, ...result }, 200, ADMIN_AUTH_CACHE)
        : json({ ok: false, error: "Not found." }, 404, ADMIN_AUTH_CACHE);
    }
    if (!id && request.method === "POST") {
      const data = await readBody(request);
      if (data === null)
        return json(
          { ok: false, error: "Could not read your changes." },
          400,
          ADMIN_AUTH_CACHE,
        );
      const item = await createAdminItem(env.DB, kind, data);
      return item
        ? json({ ok: true, item }, 201, ADMIN_AUTH_CACHE)
        : json({ ok: false, error: "Not found." }, 404, ADMIN_AUTH_CACHE);
    }
    if (id && request.method === "GET") {
      const item = await getAdminItem(env.DB, kind, id);
      return item
        ? json({ ok: true, item }, 200, ADMIN_AUTH_CACHE)
        : json({ ok: false, error: "Not found." }, 404, ADMIN_AUTH_CACHE);
    }
    if (id && request.method === "PATCH") {
      const data = await readBody(request);
      if (data === null)
        return json(
          { ok: false, error: "Could not read your changes." },
          400,
          ADMIN_AUTH_CACHE,
        );
      const item = await saveAdminItem(env.DB, kind, id, data, session.email);
      return item === false
        ? json({ ok: false, error: "Not found." }, 404, ADMIN_AUTH_CACHE)
        : item
          ? json({ ok: true, item }, 200, ADMIN_AUTH_CACHE)
          : json({ ok: false, error: "Not found." }, 404, ADMIN_AUTH_CACHE);
    }
    return json(
      { ok: false, error: "Method not allowed" },
      405,
      ADMIN_AUTH_CACHE,
    );
  } catch (err) {
    const reason = err instanceof Error ? err.message : "";
    if (
      [
        "name-required",
        "organization-required",
        "url-invalid",
        "email-invalid",
        "sports-invalid",
        "start-invalid",
        "end-invalid",
        "slug-invalid",
        "month-invalid",
        "year-invalid",
        "status-invalid",
      ].includes(reason)
    ) {
      return json(
        { ok: false, error: "Please check the item details and try again." },
        422,
        ADMIN_AUTH_CACHE,
      );
    }
    if (["kind-invalid", "listing-invalid"].includes(reason)) {
      return json(
        { ok: false, error: "Please check the item details and try again." },
        422,
        ADMIN_AUTH_CACHE,
      );
    }
    if (/UNIQUE constraint failed: programs\.slug/i.test(reason)) {
      return json(
        {
          ok: false,
          error: "Another yearly event already uses that web address (slug).",
        },
        422,
        ADMIN_AUTH_CACHE,
      );
    }
    console.error("admin data request failed", {
      kind,
      operation: request.method,
      reason: reason || "unknown",
    });
    return json(
      { ok: false, error: "Could not save admin changes right now." },
      503,
      ADMIN_AUTH_CACHE,
    );
  }
}

// The team-only history of an organization (docs/specs/programs-that-come-back.md), and adding a note.
async function handleAdminActivity(request, env, id) {
  const session = await authorizedAdminSession(request, env);
  if (!session)
    return json(
      { ok: false, error: "Sign in to access the admin dashboard." },
      401,
      ADMIN_AUTH_CACHE,
    );
  try {
    if (request.method === "GET") {
      const items = await adminOrganizationActivity(env.DB, id);
      return items
        ? json({ ok: true, items }, 200, ADMIN_AUTH_CACHE)
        : json({ ok: false, error: "Not found." }, 404, ADMIN_AUTH_CACHE);
    }
    if (request.method === "POST") {
      const data = await readBody(request);
      const items = await addAdminNote(env.DB, id, data?.note, session.email);
      return items
        ? json({ ok: true, items }, 201, ADMIN_AUTH_CACHE)
        : json({ ok: false, error: "Not found." }, 404, ADMIN_AUTH_CACHE);
    }
    return json(
      { ok: false, error: "Method not allowed" },
      405,
      ADMIN_AUTH_CACHE,
    );
  } catch (err) {
    const reason = err instanceof Error ? err.message : "";
    if (reason === "note-required")
      return json(
        { ok: false, error: "Write the note first." },
        422,
        ADMIN_AUTH_CACHE,
      );
    console.error("admin activity request failed", {
      operation: request.method,
      reason: reason || "unknown",
    });
    return json(
      {
        ok: false,
        error: "Could not load this organization's activity right now.",
      },
      503,
      ADMIN_AUTH_CACHE,
    );
  }
}

async function handleAdminQueue(request, env, id) {
  const session = await authorizedAdminSession(request, env);
  if (!session)
    return json(
      { ok: false, error: "Sign in to access the admin dashboard." },
      401,
      ADMIN_AUTH_CACHE,
    );
  try {
    if (!id && request.method === "GET")
      return json(
        { ok: true, items: await listAdminQueue(env.DB) },
        200,
        ADMIN_AUTH_CACHE,
      );
    if (id && request.method === "GET") {
      const item = await getAdminQueueItem(env.DB, id);
      return item
        ? json({ ok: true, item }, 200, ADMIN_AUTH_CACHE)
        : json(
          { ok: false, error: "Queue item not found." },
          404,
          ADMIN_AUTH_CACHE,
        );
    }
    if (id && request.method === "POST") {
      const data = await readBody(request);
      if (!data || !["accept", "bulk-confirmation"].includes(data.action))
        return json(
          { ok: false, error: "Unknown queue action." },
          422,
          ADMIN_AUTH_CACHE,
        );
      const accepted = await acceptAdminQueueItem(env.DB, id, session.email, {
        bulkConfirmation: data.action === "bulk-confirmation",
      });
      return accepted
        ? json({ ok: true, item: accepted }, 200, ADMIN_AUTH_CACHE)
        : json(
          { ok: false, error: "Queue item not found or already handled." },
          404,
          ADMIN_AUTH_CACHE,
        );
    }
    return json(
      { ok: false, error: "Method not allowed" },
      405,
      ADMIN_AUTH_CACHE,
    );
  } catch (err) {
    const reason = err instanceof Error ? err.message : "";
    if (
      [
        "draft-missing",
        "start-invalid",
        "organization-missing",
        "bulk-review-required",
      ].includes(
        reason,
      )
    )
      return json(
        {
          ok: false,
          error:
            reason === "bulk-review-required"
              ? "This submission has field changes and must be reviewed individually."
              : "This submission needs an edit before it can be accepted.",
        },
        422,
        ADMIN_AUTH_CACHE,
      );
    if (/no such (column|table)/i.test(reason))
      return json(
        {
          ok: false,
          error:
            "Run database migration 0015 before applying programs and yearly events.",
        },
        422,
        ADMIN_AUTH_CACHE,
      );
    console.error("admin queue request failed", {
      operation: request.method,
      reason: reason || "unknown",
    });
    return json(
      { ok: false, error: "We could not send a sign-in link. Please try again." },
      503,
      ADMIN_AUTH_CACHE,
    );
  }
}

// ---- helpers ----------------------------------------------------------------
// One per-IP limit for every public form, sign-in links included. Two counters: the
// FORM_LIMITER binding (cheap, but approximate: it can let a burst through) and then the
// strict count in D1 (src/rate-limit.js), which is the one that holds. Votes send no mail and
// use the VOTE_LIMITER binding alone. Fails closed: a limiter error, or a missing limiter
// where one is required, refuses the submission.
async function formLimited(request, env, unavailable, { votes = false } = {}) {
  const limiter = votes ? env.VOTE_LIMITER : env.FORM_LIMITER;
  const required = env.REQUIRE_FORM_LIMITER === "true";
  const ip = request.headers.get("CF-Connecting-IP");
  const refuse = (by) => {
    recordLimit(env, request, "limited", by);
    return json(
      { ok: false, error: "Too many submissions. Please try again later." },
      429,
    );
  };
  const down = (by, err) => {
    if (err)
      console.error("form limiter failed", {
        by,
        reason: String(err?.message || "").slice(0, 80),
      });
    recordLimit(env, request, "unavailable", by);
    return json({ ok: false, error: unavailable }, 503);
  };

  if (limiter) {
    try {
      const { success } = await limiter.limit({ key: ipKey(ip) });
      if (!success) return refuse("binding");
    } catch (err) {
      return down("binding", err);
    }
  } else if (required) return down("binding");

  let by = "binding";
  if (!votes) {
    if (limitsDb(env)) {
      try {
        by = "counter";
        const taken = await takeHitOr(env, "form-ip", ipKey(ip), FORM_LIMIT, () => {
          by = "binding"; // migration 0031 has not run here: only the binding counted
          return true;
        });
        if (!taken) return refuse("counter");
      } catch (err) {
        return down("counter", err);
      }
    } else if (required) return down("counter");
  }
  recordLimit(env, request, "allowed", by);
  return null;
}

// Sign-in links are mail to whatever address was typed, so each ask needs the same spam
// check as the forms. Runs before the address is looked up or counted: a script can neither
// probe addresses nor use up someone else's links.
async function signInCheckFailed(request, env, data, cache) {
  if (
    await verifyTurnstile(
      env,
      str(data?.cf_token),
      request.headers.get("CF-Connecting-IP"),
    )
  )
    return null;
  return json(
    {
      ok: false,
      error: "Verification failed. Please reload the page and try again.",
    },
    403,
    cache,
  );
}

async function readBody(request) {
  try {
    const ct = request.headers.get("content-type") || "";
    return ct.includes("application/json")
      ? await request.json()
      : Object.fromEntries(await request.formData());
  } catch {
    return null;
  }
}

function loginConfirmation(title, action, url) {
  const token = url.searchParams.get("token") || "";
  if (!token || token.length > 500) return text(
    "This sign-in link is invalid. Please request a new link.",
    400,
    "text/plain; charset=utf-8",
    "no-store",
  );
  return text(
    loginConfirmationHtml({ action, token, title }),
    200,
    "text/html; charset=utf-8",
    "no-store",
  );
}

async function verifyTurnstile(env, token, ip) {
  // Unconfigured is tolerated only outside production. A production Worker that has
  // lost its secret fails closed rather than silently becoming an open relay.
  if (!env.TURNSTILE_SECRET_KEY) return env.ENV_NAME !== "production";
  if (!token) return false;
  try {
    const res = await fetch(
      "https://challenges.cloudflare.com/turnstile/v0/siteverify",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          secret: env.TURNSTILE_SECRET_KEY,
          response: token,
          remoteip: ip || undefined,
        }),
      },
    );
    const out = await res.json();
    // The outcome only, so a refused person can be told apart from a bot. Never the
    // token, the secret, the visitor's IP or anything they typed.
    console.log(
      "turnstile siteverify",
      JSON.stringify({
        success: !!out.success,
        "error-codes": Array.isArray(out["error-codes"])
          ? out["error-codes"].map(String).slice(0, 10)
          : [],
      }),
    );
    return !!out.success;
  } catch (err) {
    console.error("turnstile verify failed:", err);
    return false;
  }
}

function str(v) {
  return (typeof v === "string" ? v : "").trim().slice(0, 5000);
}

// ---- Beta feedback (/beta-form, /api/feedback) ---------------------------------
async function handleFeedbackList(env, url) {
  if (!env.DB) {
    return json({ ok: true, version: APP_VERSION, items: [] }, 200, "no-store");
  }
  try {
    const items = await listPublicFeedback(env.DB, {
      limit: url.searchParams.get("limit") || 50,
      type: url.searchParams.get("type") || "",
      intent: url.searchParams.get("intent") || "",
      status: url.searchParams.get("status") || "",
    });
    return json({ ok: true, version: APP_VERSION, items }, 200, "no-store");
  } catch (err) {
    // Graceful empty list before migration 0029 is applied
    if (/no such table/i.test(String(err && err.message))) {
      return json({ ok: true, version: APP_VERSION, items: [] }, 200, "no-store");
    }
    console.error("feedback list failed:", err);
    return json(
      { ok: false, error: "Could not load feedback status right now." },
      500,
      "no-store",
    );
  }
}

async function handleFeedbackTicket(env, code) {
  const notFound = () =>
    json({ ok: false, error: "Feedback ticket not found." }, 404, "no-store");
  if (!env.DB) return notFound();
  try {
    const item = await getPublicFeedbackByCode(env.DB, code);
    return item ? json({ ok: true, item }, 200, "no-store") : notFound();
  } catch (err) {
    if (/no such table/i.test(String(err && err.message))) return notFound();
    console.error("feedback ticket lookup failed:", err);
    return json(
      { ok: false, error: "Could not load this ticket right now." },
      500,
      "no-store",
    );
  }
}

async function handleFeedbackSubmit(request, env, ctx) {
  const parsed = await parseFeedbackRequest(request);
  if (!parsed.ok) {
    return json({ ok: false, error: parsed.error }, parsed.status, "no-store");
  }
  const { fields, files } = parsed;

  // Honeypot — bots fill the hidden "company" field. Accept silently, do nothing.
  if (str(fields.company)) {
    return json({ ok: true, ticket_code: "ASNM-OK" }, 200, "no-store");
  }

  if (
    !(await verifyTurnstile(
      env,
      str(fields.cf_token),
      request.headers.get("CF-Connecting-IP"),
    ))
  ) {
    return json(
      {
        ok: false,
        error: "Verification failed. Please reload the page and try again.",
      },
      403,
      "no-store",
    );
  }

  // Who is reporting: a verified admin, a beta tester (session or prelaunch gate), or the public.
  // A verified session's email is locked onto the report (validateFeedbackInput).
  const who = await feedbackSessionIdentity(request, env);
  const sessionEmail = who.email;
  const reporterKind = who.kind || (isPrelaunchGateEnabled(env) ? "tester" : "public");

  const validated = validateFeedbackInput(fields, {
    envName: env.ENV_NAME || "production",
    sessionEmail,
    reporterKind,
    buildId: resolveBuildId(env),
  });
  if (!validated.ok) {
    return json(
      { ok: false, error: validated.error },
      validated.status,
      "no-store",
    );
  }
  const item = validated.value;

  let record = null;
  if (env.DB) {
    try {
      record = await createFeedbackItem(env.DB, item, files);
    } catch (err) {
      if (!/no such table/i.test(String(err && err.message))) {
        console.error("feedback D1 save failed:", err);
        return json(
          { ok: false, error: "Could not save your feedback right now. Please try again." },
          500,
          "no-store",
        );
      }
    }
  }

  const fallbackTicket = record?.ticket_code || `ASNM-${crypto.randomUUID().slice(0, 4).toUpperCase()}`;
  const ticketCode = fallbackTicket;

  let intakeId = null;
  if (env.INTAKE) {
    try {
      const rawSid = str(fields.sid).slice(0, 64);
      const safeSid = /^[a-z0-9-]{8,64}$/i.test(rawSid) ? rawSid : "";
      const id = safeSid
        ? `beta-feedback:${safeSid}`
        : record?.id || `beta-feedback:${crypto.randomUUID()}`;
      const now = record?.created_at || new Date().toISOString();
      const summary = `[${ticketCode}] ${item.item_type === "bug" ? "Bug" : "Suggestion"}: ${item.title.slice(0, 120)}`.replace(/[\r\n]+/g, " ");
      const source = `asnm-beta-${item.source || "form"}`;
      // context_json stays in feedback_items only: never copied to atl-intake or emails.
      const intakePayload = {
        ticket_code: ticketCode,
        item_type: item.item_type,
        intent: item.intent,
        reporter_kind: item.reporter_kind,
        build_id: item.build_id || "",
        severity: item.severity,
        component: item.component,
        environment: item.environment,
        release_version: item.release_version,
        page_url: item.page_url || "",
        listing_id: item.listing_id || "",
        listing_name: item.listing_name || "",
        browser_device: item.browser_device || "",
        description: item.description,
        reproduction_steps: item.reproduction_steps || "",
        expected_result: item.expected_result || "",
        actual_result: item.actual_result || "",
        video_url: item.video_url || "",
        screenshots: files.map((f) => `${f.original_file_name} (${f.file_size_bytes} bytes)`).join("; "),
      };
      await env.INTAKE.batch([
        env.INTAKE.prepare(
          `INSERT OR IGNORE INTO intake (id,received_at,site,kind,name,email,summary,payload,source,is_canary) VALUES (?,?,'adaptivesportsnearme.com','beta-feedback',?,?,?,?,?,0)`,
        ).bind(
          id,
          now,
          item.reported_by_name || null,
          item.reported_by_email || null,
          summary,
          JSON.stringify(intakePayload),
          source,
        ),
        env.INTAKE.prepare(
          "INSERT OR IGNORE INTO intake_delivery_claims (intake_id,state) VALUES (?,'pending')",
        ).bind(id),
      ]);
      intakeId = id;
    } catch (err) {
      console.error("feedback intake save failed:", err);
      if (!record) {
        return json(
          { ok: false, error: "Could not record your feedback right now. Please try again." },
          500,
          "no-store",
        );
      }
    }
  }

  if (!record && !intakeId) {
    return json(
      { ok: false, error: "Feedback storage is not configured right now." },
      503,
      "no-store",
    );
  }

  if (intakeId) {
    const notice = notifyIntake(env, intakeId).catch((err) => {
      console.error("feedback intake notice failed:", err);
    });
    if (ctx?.waitUntil) ctx.waitUntil(notice);
    else await notice;
  }

  if (item.reported_by_email) {
    await queueFormConfirmation(env, ctx, {
      kind: "feedback",
      email: item.reported_by_email,
      program: `${ticketCode}: ${item.title}`,
      key: record?.id || intakeId || ticketCode,
    });
  }

  if (files.length) {
    const attJob = emailFeedbackScreenshots(
      env,
      record || { id: intakeId || ticketCode, ticket_code: ticketCode },
      item,
      record?.attachments || files,
    ).catch(async (err) => {
      console.error("feedback screenshot email failed:", err);
      await recordSendFailure(
        env,
        "asnm-feedback-attachments",
        intakeInbox(env),
        err,
      );
    });
    if (ctx?.waitUntil) ctx.waitUntil(attJob);
    else await attJob;
  }

  if (clickupFeedbackConfigured(env, request.url)) {
    const clickupJob = fileFeedbackToClickup(
      env,
      record || { id: null, ticket_code: ticketCode },
      item,
      record?.attachments || files,
      { origin: feedbackOrigin(env, request.url), url: request.url },
    ).catch((err) => {
      console.error("feedback ClickUp auto-file failed:", err);
    });
    if (ctx?.waitUntil) ctx.waitUntil(clickupJob);
    else await clickupJob;
  }

  // "Email me when this ships": the verified session email at once, or a double opt-in.
  let watching;
  if (record && /^(1|true|on|yes)$/i.test(str(fields.notify_on_ship))) {
    watching = await watchOnSubmit(env, ctx, request, record, item, sessionEmail);
  }

  return json(
    {
      ok: true,
      ticket_code: ticketCode,
      id: record?.id || intakeId,
      attachments: files.length,
      ...(watching ? { watching } : {}),
    },
    200,
    "no-store",
  );
}

/** A verified admin or beta session: { email, kind } (kind "admin" | "tester"), else {}. */
async function feedbackSessionIdentity(request, env) {
  try {
    const admin = await authorizedAdminSession(request, env);
    if (admin?.email) return { email: admin.email, kind: "admin" };
  } catch (_) {
    /* ignore */
  }
  if (betaAuthReady(env)) {
    try {
      const session = await readBetaSession(request, env.DB, betaAuthSecret(env));
      if (session?.email) return { email: session.email, kind: "tester" };
    } catch (_) {
      /* ignore */
    }
  }
  return { email: "", kind: "" };
}

async function watchOnSubmit(env, ctx, request, record, item, sessionEmail) {
  const secret = feedbackSigningSecret(env);
  const email = sessionEmail || item.reported_by_email || "";
  if (!secret || !env.DB || !validEmail(email)) return "unavailable";
  try {
    const out = await addFeedbackWatcher(env.DB, secret, {
      itemId: record.id,
      email,
      verified: !!sessionEmail,
    });
    if (out.sendConfirmation) {
      const job = sendWatchConfirmation(env, {
        item: { id: record.id, ticket_code: record.ticket_code, is_public: 0 },
        email,
        token: out.token,
        origin: feedbackOrigin(env, new URL(request.url).origin),
      }).catch(async (err) => {
        console.error("feedback watch confirmation failed");
        await recordSendFailure(env, "asnm-feedback-watch-confirm", email, err).catch(() => {});
      });
      if (ctx?.waitUntil) ctx.waitUntil(job);
      else await job;
    }
    return out.state === "already" ? "verified" : out.state;
  } catch (err) {
    if (!isSchemaGap(err)) console.error("feedback watch on submit failed");
    return "unavailable";
  }
}

/** The published item for a vote or watch, or a ready error response. */
async function publishedFeedbackItem(env, code) {
  const notFound = json(
    { ok: false, error: "This item is not on the community board." },
    404,
    "no-store",
  );
  if (!env.DB) return { error: notFound };
  try {
    const item = await findFeedbackItem(env.DB, code);
    if (!item || Number(item.is_public || 0) !== 1) return { error: notFound };
    return { item };
  } catch (err) {
    if (isSchemaGap(err)) return { error: notFound };
    throw err;
  }
}

// POST /api/feedback/:code/vote -> "Me too". See src/feedback-community.js for the rules.
async function handleFeedbackVote(request, env, code) {
  const secret = feedbackSigningSecret(env);
  if (!secret)
    return json({ ok: false, error: "Voting is temporarily unavailable." }, 503, "no-store");
  try {
    const found = await publishedFeedbackItem(env, code);
    if (found.error) return found.error;
    const { item } = found;

    let identity = "";
    let voterKind = "public";
    let setCookie = "";
    const who = await feedbackSessionIdentity(request, env);
    if (who.email) {
      identity = who.email.toLowerCase();
      voterKind = who.kind;
    } else {
      const cookieId = await readVoterCookie(request, secret);
      if (cookieId) identity = `cookie:${cookieId}`;
      else {
        // First public vote: a passed Turnstile check mints the signed voter cookie.
        const body = (await readBody(request)) || {};
        const ok = await verifyTurnstile(
          env,
          str(body.cf_token),
          request.headers.get("CF-Connecting-IP"),
        );
        if (!ok)
          return json(
            {
              ok: false,
              code: "verify-required",
              error: "Please complete the quick check, then tap Me too again.",
            },
            403,
            "no-store",
          );
        const minted = await mintVoterCookie(secret);
        identity = `cookie:${minted.id}`;
        setCookie = serializeVoterCookie(minted.value);
      }
    }

    const key = await voterKey(secret, item.ticket_code, identity);
    const out = await castFeedbackVote(env.DB, {
      itemId: item.id,
      voterKey: key,
      voterKind,
    });
    const res = json(
      { ok: true, voted: true, vote_count: out.vote_count, added: out.added },
      200,
      "no-store",
    );
    if (setCookie) res.headers.append("Set-Cookie", setCookie);
    return res;
  } catch (err) {
    if (isSchemaGap(err))
      return json({ ok: false, error: "Voting is not available yet." }, 503, "no-store");
    console.error("feedback vote failed:", err);
    return json({ ok: false, error: "Could not record that right now." }, 500, "no-store");
  }
}

// POST /api/feedback/:code/watch -> "Email me when this ships" on a published item.
async function handleFeedbackWatch(request, env, ctx, url, code) {
  const secret = feedbackSigningSecret(env);
  if (!secret)
    return json({ ok: false, error: "Email updates are temporarily unavailable." }, 503, "no-store");
  try {
    const found = await publishedFeedbackItem(env, code);
    if (found.error) return found.error;
    const { item } = found;
    const body = (await readBody(request)) || {};
    // Honeypot: accept silently, do nothing.
    if (str(body.company)) return json({ ok: true, watching: "pending" }, 200, "no-store");

    const who = await feedbackSessionIdentity(request, env);
    let email = who.email;
    if (!email) {
      if (
        !(await verifyTurnstile(
          env,
          str(body.cf_token),
          request.headers.get("CF-Connecting-IP"),
        ))
      )
        return json(
          { ok: false, error: "Verification failed. Please reload the page and try again." },
          403,
          "no-store",
        );
      email = validEmail(str(body.email));
      if (!email)
        return json({ ok: false, error: "Enter a valid email address." }, 422, "no-store");
    }
    const out = await addFeedbackWatcher(env.DB, secret, {
      itemId: item.id,
      email,
      verified: !!who.email,
    });
    if (out.state === "capped")
      return json(
        {
          ok: false,
          code: "too-many",
          error: "We've sent this address several confirmation emails today. Please try again tomorrow.",
        },
        429,
        "no-store",
      );
    if (out.sendConfirmation) {
      try {
        await sendWatchConfirmation(env, {
          item,
          email,
          token: out.token,
          origin: feedbackOrigin(env, url.origin),
        });
      } catch (err) {
        await recordSendFailure(env, "asnm-feedback-watch-confirm", email, err).catch(() => {});
        return json(
          { ok: false, error: "We couldn't send the confirmation email. Please try again." },
          503,
          "no-store",
        );
      }
    }
    return json(
      {
        ok: true,
        watching: out.state === "already" ? "verified" : out.state,
        ...(who.email ? { email: who.email } : {}),
      },
      200,
      "no-store",
    );
  } catch (err) {
    if (isSchemaGap(err))
      return json({ ok: false, error: "Email updates are not available yet." }, 503, "no-store");
    if (err instanceof Error && err.message === "email-invalid")
      return json({ ok: false, error: "Enter a valid email address." }, 422, "no-store");
    console.error("feedback watch failed:", err);
    return json({ ok: false, error: "Could not save that right now." }, 500, "no-store");
  }
}

// A PATCH that moves an item to complete emails its verified watchers (ctx.waitUntil).
async function handleAdminFeedback(request, env, id, ctx) {
  const session = await authorizedAdminSession(request, env);
  if (!session) {
    return json(
      { ok: false, error: "Sign in to access the admin dashboard." },
      401,
      ADMIN_AUTH_CACHE,
    );
  }
  if (!env.DB) {
    return json({ ok: false, error: "Database unavailable." }, 503, ADMIN_AUTH_CACHE);
  }
  try {
    if (!id && request.method === "GET") {
      const url = new URL(request.url);
      const counts = await adminFeedbackCounts(env.DB);
      // ?summary=1: the /admin home card needs only the counts.
      if (url.searchParams.get("summary") === "1")
        return json({ ok: true, counts }, 200, ADMIN_AUTH_CACHE);
      const items = await listAdminFeedback(env.DB, {
        intent: url.searchParams.get("intent"),
        status: url.searchParams.get("status"),
        reporter_kind:
          url.searchParams.get("reporter_kind") || url.searchParams.get("audience"),
        published:
          url.searchParams.get("published") || url.searchParams.get("visibility"),
        limit: url.searchParams.get("limit"),
      });
      return json({ ok: true, items, counts }, 200, ADMIN_AUTH_CACHE);
    }
    if (id && request.method === "GET") {
      const item = await getAdminFeedback(env.DB, id);
      return item
        ? json({ ok: true, item }, 200, ADMIN_AUTH_CACHE)
        : json({ ok: false, error: "Feedback item not found." }, 404, ADMIN_AUTH_CACHE);
    }
    if (id && request.method === "PATCH") {
      const patch = await readBody(request);
      if (!patch || typeof patch !== "object") {
        return json({ ok: false, error: "Invalid update payload." }, 400, ADMIN_AUTH_CACHE);
      }
      const before = await env.DB.prepare(
        "SELECT status FROM feedback_items WHERE id = ? OR ticket_code = ?",
      )
        .bind(id, id)
        .first();
      const updated = await updateFeedbackTriage(env.DB, id, patch);
      if (updated && updated.status === "complete" && before && before.status !== "complete") {
        const job = notifyFeedbackWatchers(env, updated, {
          origin: new URL(request.url).origin,
        }).catch((err) => console.error("feedback ship notify failed:", err));
        if (ctx?.waitUntil) ctx.waitUntil(job);
        else await job;
      }
      return updated
        ? json({ ok: true, item: updated }, 200, ADMIN_AUTH_CACHE)
        : json({ ok: false, error: "Feedback item not found." }, 404, ADMIN_AUTH_CACHE);
    }
    return json({ ok: false, error: "Method not allowed" }, 405, ADMIN_AUTH_CACHE);
  } catch (err) {
    if (err?.status === 422 && err?.name === "FeedbackValidationError") {
      return json({ ok: false, error: err.message, code: err.code }, 422, ADMIN_AUTH_CACHE);
    }
    if (err instanceof Error && /-invalid$/.test(err.message)) {
      return json({ ok: false, error: "Invalid field value." }, 422, ADMIN_AUTH_CACHE);
    }
    console.error("admin feedback error:", err);
    return json({ ok: false, error: "Admin feedback action failed." }, 500, ADMIN_AUTH_CACHE);
  }
}

// Idempotent admin backfill/retry: files an unlinked feedback item into ClickUp and saves clickup_task_id.
async function handleAdminFeedbackClickup(request, env, id) {
  if (request.method !== "POST") {
    return json({ ok: false, error: "Method not allowed" }, 405, ADMIN_AUTH_CACHE);
  }
  const session = await authorizedAdminSession(request, env);
  if (!session) {
    return json(
      { ok: false, error: "Sign in to access the admin dashboard." },
      401,
      ADMIN_AUTH_CACHE,
    );
  }
  if (!env.DB) {
    return json({ ok: false, error: "Database unavailable." }, 503, ADMIN_AUTH_CACHE);
  }
  try {
    const existing = await getAdminFeedback(env.DB, id);
    if (!existing) {
      return json({ ok: false, error: "Feedback item not found." }, 404, ADMIN_AUTH_CACHE);
    }
    if (existing.clickup_task_id) {
      return json(
        {
          ok: true,
          already_linked: true,
          clickup_task_id: existing.clickup_task_id,
          clickup_url: existing.clickup_url,
          item: existing,
        },
        200,
        ADMIN_AUTH_CACHE,
      );
    }
    if (!clickupFeedbackConfigured(env, request.url)) {
      return json(
        { ok: false, error: "ClickUp feedback filing is not configured." },
        503,
        ADMIN_AUTH_CACHE,
      );
    }
    const result = await fileFeedbackToClickup(
      env,
      { id: existing.id, ticket_code: existing.ticket_code, created_at: existing.created_at },
      existing,
      [],
      { origin: feedbackOrigin(env, request.url), url: request.url },
    );
    if (result.already_claimed) {
      const latest = (await getAdminFeedback(env.DB, existing.id)) || existing;
      if (latest.clickup_task_id) {
        return json(
          {
            ok: true,
            already_linked: true,
            clickup_task_id: latest.clickup_task_id,
            clickup_url: latest.clickup_url,
            item: latest,
          },
          200,
          ADMIN_AUTH_CACHE,
        );
      }
      return json(
        { ok: false, error: "ClickUp filing is already in progress for this feedback item." },
        409,
        ADMIN_AUTH_CACHE,
      );
    }
    if (!result.ok) {
      return json(
        { ok: false, error: "Could not create a ClickUp task right now." },
        502,
        ADMIN_AUTH_CACHE,
      );
    }
    const refreshed = (await getAdminFeedback(env.DB, existing.id)) || existing;
    return json(
      {
        ok: true,
        created: true,
        saved_to_db: result.saved_to_db,
        clickup_task_id: result.task_id,
        clickup_url: result.task_url,
        item: refreshed,
      },
      200,
      ADMIN_AUTH_CACHE,
    );
  } catch (err) {
    console.error("admin feedback ClickUp action failed:", err);
    return json({ ok: false, error: "Admin feedback action failed." }, 500, ADMIN_AUTH_CACHE);
  }
}
