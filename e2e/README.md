# Regression Bot Suite (`e2e/`)

Playwright persona regression bots for Adaptive Sports Near Me, mapped directly to our six Audience Avatar Profiles plus the beta gate and community feedback flows.

This folder is isolated from the root `package.json` on purpose so `npm ci && npm test` (and Cloudflare Workers Builds) stays fast and Node-only.

## What each bot checks

| File | Persona / Flow | What it verifies |
|---|---|---|
| `specs/00-gate.spec.js` | Unauthenticated Visitor & Beta Gate | Beta front door (`#beta-login`), `/api/config` 401, native email validation, dialog, and local-only 422/403 API checks |
| `specs/01-marcus-athlete.spec.js` | Marcus (Adult Athlete) | Nearby search, zero `"unverified"` trust-copy rule, zero horizontal overflow, org detail, `/grants` tabs, `/letter`, 404 grant check |
| `specs/02-elena-parent.spec.js` | Elena (Parent / Caregiver) | ZIP search + `?w=kids`, filter persistence across reload, filter drawer, Save button, `/account` sign-in form |
| `specs/03-derek-veteran.spec.js` | Derek (Rural Veteran) | Wide radius (`?mi=250`), distance chips, interactive state map (`.mp-stage.is-ready` + canvas, zero CSP errors), Veteran-Owned Businesses |
| `specs/04-priya-a11y.spec.js` | Priya (Keyboard & Screen-Reader) | WCAG 2.2 AA `@axe-core/playwright` scan on 6 core pages, search sheet & drawer focus trap + Escape restore, sport guides, 404s |
| `specs/05-jordan-clinician.spec.js` | Jordan (Rehab Clinician) | Empty-state fallback (`/sports/skiing?st=FL`), `/events`, `/events.ics`, `/events.xml`, gibberish search copy, `/update/:uuid?fix=1` |
| `specs/06-sam-director.spec.js` | Coach Sam (Program Director) | Inline form validation on `/add/organization` and `/add/event`, `https://` check, `/manage` sign-in screen, local-only `[BOT-TEST]` submit |
| `specs/07-feedback-and-robots.spec.js` | Robots & Community Feedback | Ungated `/robots.txt` contract on all environments, `/feedback` board & tabs, `/api/feedback` 200/404, local-only ticket creation |

## Run on your computer (local sample data)

First, set up the local sample database from the repo root:

```sh
npm run setup
```

Install the E2E dependencies and Chromium once:

```sh
cd e2e
npm install
npx playwright install chromium
```

Run the full suite (starts a local Worker on `http://127.0.0.1:8787` automatically):

```sh
npm run test:local
```

Test the production beta gate locally (`PRELAUNCH=true`):

```sh
npm run test:gate
```

## Run against staging (Cloudflare Workers Previews)

Staging sits behind Cloudflare Access. Set your Access service token in the environment; the suite attaches the headers strictly to the staging origin via request interception (never to third-party scripts or fonts).

```sh
export ASNM_TARGET=staging
export ASNM_BASE_URL=https://staging.adaptivesportsnearme.com
export CF_ACCESS_CLIENT_ID="your-access-client-id"
export CF_ACCESS_CLIENT_SECRET="your-access-client-secret"
npm run test:staging
```

**Note on staging email:** Staging Worker Previews intentionally omit the Resend email and webhook keys. Sign-in link endpoints, `/api/subscribe`, and `/api/resend-events` return `503` on staging by design, so staging bots never expect real emails to be sent.

## Run against production (read-only)

Production runs behind the beta gate and **never** accepts bot writes:

```sh
npm run test:prod
```

Without a beta session cookie, `test:prod` runs the ungated checks (`00-gate.spec.js` and `/robots.txt` in `07-feedback-and-robots.spec.js`). To run the read-only persona journeys against gated production, save a 5-day beta session once:

```sh
npm run login
ASNM_STORAGE_STATE=.auth/prod-beta.json npm run test:prod
```

## Run nightly on a Raspberry Pi (or Hetzner server)

The suite is tuned for ARM64 Linux (Raspberry Pi 4/5) and low-memory servers:

- Runs Chromium only (desktop `1280x800` + mobile `390x844` with touch).
- Automatically switches to `workers: 1` when `ASNM_PI_MODE=1` or `process.arch === "arm64"`.
- Supports system Chromium on Raspberry Pi OS if Playwright's bundled browser isn't used:
  `export PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH=/usr/bin/chromium`

Create a `chmod 600 ~/.asnm-e2e.env` file with your staging URL and Access token, then schedule a nightly cron (or systemd timer):

```cron
17 6 * * * cd ~/adaptivesportsnearme/e2e && set -a && . ~/.asnm-e2e.env && set +a && flock -n /tmp/asnm-e2e.lock npm run test:pi >> ~/asnm-e2e.log 2>&1
```

**Security note for GitHub:** Do not attach a self-hosted Raspberry Pi runner to `pull_request` events on this public repository (fork PRs could execute arbitrary code on the Pi). Run the Pi on a nightly timer or `workflow_dispatch` from `main`/`staging` only.

## Reports & safety rules

- HTML report: `e2e/playwright-report/index.html`
- Machine-readable JSON report: `e2e/playwright-report/results.json`
- **Zero writes to production:** `helpers/target.mjs` and `helpers/guard.mjs` abort every non-GET/HEAD/OPTIONS request unless the target is on the explicit local/staging allowlist and `/api/config` confirms `env !== "production"`.
- **Origin-scoped headers:** `helpers/access.mjs` never uses context-wide headers; Access credentials are only ever sent to the exact ASNM target origin.
