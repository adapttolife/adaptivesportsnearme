import * as A from "../app.js";
import { site, PAGES } from "../page-meta.js";

const code = (value) => `<pre><code>${A.esc(value)}</code></pre>`;

const route = (method, path, description) => `
  <div class="api-route">
    <span class="api-method api-method--${method.toLowerCase()}">${method}</span>
    <code>${A.esc(path)}</code>
    <p>${A.esc(description)}</p>
  </div>`;

export function render() {
  const html = `<article class="api-doc">
    <header class="api-head">
      <p class="api-kicker">Developer documentation</p>
      <h1 tabindex="-1">Adaptive Sports Near Me API</h1>
      <p>Read the public directory or manage programs and events for an organization you own.</p>
    </header>

    <section class="api-section" aria-labelledby="api-auth">
      <h2 id="api-auth">Authentication</h2>
      <p>Program and event changes require an active organization session. Sign in at <a href="/manage">/manage</a> using an email address that matches the organization’s claim email. The organization must be public and active.</p>
      <p>On the ASNM website, send requests with same-origin credentials. For server-to-server requests, send the signed <code>asnm_org</code> session value as a bearer credential. It is the session value issued after passwordless verification, expires after five days, and is revoked when you sign out. Treat it like a password and send it only over HTTPS.</p>
      ${code(`fetch("/api/programs", {
  method: "POST",
  credentials: "same-origin",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ organization_id: "YOUR_ORGANIZATION_ID", name: "Wheelchair tennis" })
});`)}
      ${code(`curl https://adaptivesportsnearme.com/api/programs \\
  -H 'Authorization: Bearer SESSION_ID.SESSION_SIGNATURE' \\
  -H 'Content-Type: application/json' \\
  --data '{"organization_id":"YOUR_ORGANIZATION_ID","name":"Wheelchair tennis"}'`)}
    </section>

    <section class="api-section" aria-labelledby="api-read">
      <h2 id="api-read">Public directory reads</h2>
      <p>These endpoints return public, active entries only. No login is required.</p>
      ${route("GET", "/api/programs", "List public programs. Supports q, state, city, organization_id, limit (1–200), and offset query parameters.")}
      ${route("GET", "/api/events", "List upcoming public events. Supports sport, state, and limit (1–100) query parameters.")}
      ${code(`{
  "ok": true,
  "total": 1,
  "limit": 60,
  "offset": 0,
  "items": [{ "id": "…", "name": "Wheelchair tennis", "organization": { "id": "…", "name": "Example Organization" } }]
}`)}
    </section>

    <section class="api-section" aria-labelledby="api-write">
      <h2 id="api-write">Create and update</h2>
      <p>Each write is checked against the signed-in email and the organization’s claim email. When creating an item, <code>organization_id</code> must be an organization the session owns. Updates use the item ID to find its owner; an update cannot move an item to another organization.</p>
      ${route("POST", "/api/programs", "Create a program for an owned organization. Returns 201 and the created item.")}
      ${route("PATCH", "/api/programs/{program_id}", "Update a program belonging to an owned organization. PUT is also accepted with the same partial-update behavior.")}
      ${route("POST", "/api/events", "Create an event for an owned organization. Returns 201 and the created item.")}
      ${route("PATCH", "/api/events/{event_id}", "Update an event belonging to an owned organization. PUT is also accepted with the same partial-update behavior.")}
      <h3>Program fields</h3>
      <p>Creation requires <code>organization_id</code> and <code>name</code>. Optional fields are <code>sport</code>, <code>sport_key</code>, <code>sports_json</code> (JSON array), <code>website_url</code>, <code>city</code>, <code>state</code>, <code>description</code>, <code>cost_note</code>, <code>ages</code>, <code>equipment_provided</code>, <code>is_public</code>, and <code>seasons_json</code> (JSON array).</p>
      <h3>Event fields</h3>
      <p>Creation requires <code>organization_id</code>, <code>title</code>, and <code>starts_at</code> (ISO 8601 date or timestamp). Optional fields are <code>description</code>, <code>sport_key</code>, <code>venue</code>, <code>city</code>, <code>state</code>, <code>url</code>, <code>ends_at</code>, <code>all_day</code>, <code>is_public</code>, <code>yearly</code>, <code>first_year</code>, and <code>recap_url</code>.</p>
      <p>New entries are verified as organization-submitted, but default to private. Set <code>is_public</code> to <code>true</code> when the listing is ready to appear publicly.</p>
    </section>

    <section class="api-section" aria-labelledby="api-responses">
      <h2 id="api-responses">Responses and errors</h2>
      <p>Successful responses are JSON objects with <code>ok: true</code>. Write responses include <code>item</code>; list responses include <code>items</code>.</p>
      <ul>
        <li><code>400</code> — malformed JSON request.</li>
        <li><code>401</code> — sign in with an organization claim email.</li>
        <li><code>403</code> — the organization dashboard feature is unavailable to this account.</li>
        <li><code>404</code> — the organization is not public and active, or the item is not owned by this session.</li>
        <li><code>405</code> — unsupported method or route shape.</li>
        <li><code>415</code> — write requests must use <code>Content-Type: application/json</code>.</li>
        <li><code>422</code> — required item fields or values are invalid.</li>
        <li><code>503</code> — temporary service or database failure.</li>
      </ul>
    </section>
  </article>`;

  return {
    title: site(PAGES.api.title),
    description: PAGES.api.description,
    html,
  };
}
