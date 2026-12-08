import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import {
  consumeLoginToken,
  createOrganizationSession,
  hashToken,
  issueLoginToken,
  organizationForClaimEmail,
  organizationsForClaimEmail,
  readOrganizationSession,
  serializeOrgCookie,
  updateClaimedOrganization,
  validEmail,
  createManagedProgram,
  managedOrganizationPrograms,
  updateManagedProgram,
  deleteManagedProgram,
  createManagedEvent,
  managedOrganizationEvents,
  updateManagedEvent,
  deleteManagedEvent,
} from "../src/organization-access.js";
import worker from "../src/index.js";
import {
  createProfile,
  createProfileSession,
  serializeProfileCookie,
} from "../src/profile.js";

function database() {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(
    readFileSync(new URL("../db/schema.sql", import.meta.url), "utf8"),
  );
  const db = {
    prepare(sql) {
      let values = [];
      const statement = sqlite.prepare(sql);
      return {
        bind(...args) {
          values = args;
          return this;
        },
        async first() {
          return statement.get(...values) || null;
        },
        async all() {
          return { results: statement.all(...values) };
        },
        async run() {
          return {
            meta: { changes: Number(statement.run(...values).changes) },
          };
        },
      };
    },
  };
  return { sqlite, db };
}

test("organization access uses the separate claim email and consumes a magic link once", async () => {
  const { sqlite, db } = database();
  try {
    sqlite
      .prepare(
        "INSERT INTO organizations (id,name,claim_email,created_at,updated_at) VALUES (?,?,?,?,?)",
      )
      .run(
        "9fd14fc2-5d5d-472d-a0ca-a0a1de7651f6",
        "Example Program",
        "manager@example.test",
        "2026",
        "2026",
      );
    assert.equal(validEmail("Manager@Example.test"), "manager@example.test");
    assert.equal(
      (await organizationsForClaimEmail(db, "manager@example.test")).length,
      1,
    );
    const nonce = "browser-nonce";
    const token = await issueLoginToken(db, "manager@example.test", nonce);
    assert.ok(await hashToken(token));
    assert.equal(await consumeLoginToken(db, token, "wrong-nonce"), null);
    assert.equal(await consumeLoginToken(db, token, nonce), "manager@example.test");
    assert.equal(await consumeLoginToken(db, token, nonce), null);
  } finally {
    sqlite.close();
  }
});

test("a manager can manage only programs and events linked to their organization", async () => {
  const { sqlite, db } = database();
  try {
    const orgId = "9fd14fc2-5d5d-472d-a0ca-a0a1de7651f6";
    sqlite
      .prepare(
        "INSERT INTO organizations (id,name,claim_email,created_at,updated_at) VALUES (?,?,?,?,?)",
      )
      .run(
        orgId,
        "Example Organization",
        "manager@example.test",
        "2026",
        "2026",
      );
    const program = await createManagedProgram(
      db,
      orgId,
      "manager@example.test",
      {
        name: "Wheelchair Tennis",
        sport: "Tennis",
        sport_key: "tennis",
        sports_json: '["tennis","basketball"]',
        city: "Troy",
        state: "NY",
        is_public: 1,
      },
    );
    assert.equal(program.state_name, "New York");
    assert.equal(program.sports_json, '["tennis","basketball"]');
    assert.equal(
      sqlite
        .prepare("SELECT verification_status FROM programs WHERE id = ?")
        .get(program.id).verification_status,
      "verified",
    );
    assert.equal(
      (await managedOrganizationPrograms(db, orgId, "manager@example.test"))
        .length,
      1,
    );
    const changedProgram = await updateManagedProgram(
      db,
      orgId,
      program.id,
      "manager@example.test",
      {
        name: "Tennis clinic",
        sport: "Basketball",
        sport_key: "basketball",
        sports_json: '["basketball","tennis"]',
        is_public: 0,
      },
    );
    assert.equal(changedProgram.name, "Tennis clinic");
    assert.equal(changedProgram.sport_key, "basketball");
    assert.equal(changedProgram.sports_json, '["basketball","tennis"]');
    assert.equal(changedProgram.is_public, 0);
    assert.equal(
      await updateManagedProgram(db, orgId, program.id, "other@example.test", {
        name: "Nope",
      }),
      null,
    );
    assert.equal(
      await deleteManagedProgram(db, orgId, program.id, "manager@example.test"),
      true,
    );

    const event = await createManagedEvent(db, orgId, "manager@example.test", {
      title: "Fall clinic",
      starts_at: "2026-11-01T10:00",
      city: "Troy",
      state: "NY",
    });
    assert.equal(
      (await managedOrganizationEvents(db, orgId, "manager@example.test"))
        .length,
      1,
    );
    const changedEvent = await updateManagedEvent(
      db,
      orgId,
      event.id,
      "manager@example.test",
      {
        title: "Fall tennis clinic",
        starts_at: "2026-11-02T10:00",
        is_public: 0,
      },
    );
    assert.equal(changedEvent.title, "Fall tennis clinic");
    assert.equal(
      sqlite.prepare("SELECT org_id FROM events WHERE id = ?").get(event.id)
        .org_id,
      orgId,
    );
    assert.equal(
      await deleteManagedEvent(db, orgId, event.id, "manager@example.test"),
      true,
    );
  } finally {
    sqlite.close();
  }
});

test("an organization session can edit only its claimed organization", async () => {
  const { sqlite, db } = database();
  try {
    const id = "9fd14fc2-5d5d-472d-a0ca-a0a1de7651f6";
    sqlite
      .prepare(
        "INSERT INTO organizations (id,name,claim_email,created_at,updated_at) VALUES (?,?,?,?,?)",
      )
      .run(id, "Example Program", "manager@example.test", "2026", "2026");
    const session = await createOrganizationSession(
      db,
      "manager@example.test",
      "test-secret",
    );
    const request = new Request("https://example.test", {
      headers: { Cookie: serializeOrgCookie(session.id, session.signature) },
    });
    assert.equal(
      (await readOrganizationSession(request, db, "test-secret")).email,
      "manager@example.test",
    );
    const changed = await updateClaimedOrganization(
      db,
      id,
      "manager@example.test",
      { name: "New Name", city: "Troy", state: "ny" },
    );
    assert.equal(changed.name, "New Name");
    assert.equal(changed.state, "NY");
    assert.equal(changed.state_name, "New York");
    assert.equal(
      await organizationForClaimEmail(db, id, "other@example.test"),
      null,
    );
  } finally {
    sqlite.close();
  }
});

test("a signed-in profile can manage organizations claimed by its verified email", async () => {
  const { sqlite, db } = database();
  try {
    const email = "contact@example.test";
    const ownedId = "9fd14fc2-5d5d-472d-a0ca-a0a1de7651f6";
    const otherId = "1d2c3b4a-5d5d-472d-a0ca-a0a1de7651f7";
    sqlite
      .prepare(
        "INSERT INTO organizations (id,name,claim_email,created_at,updated_at) VALUES (?,?,?,?,?)",
      )
      .run(ownedId, "Owned Organization", email, "2026", "2026");
    sqlite
      .prepare(
        "INSERT INTO organizations (id,name,claim_email,created_at,updated_at) VALUES (?,?,?,?,?)",
      )
      .run(otherId, "Other Organization", "other@example.test", "2026", "2026");

    const profileId = await createProfile(db, {
      email,
      name: "Account Owner",
      state: "NY",
      sports: [],
      newsletter: false,
    });
    const profileSecret = "profile-session-test";
    const profileSession = await createProfileSession(
      db,
      profileId,
      profileSecret,
    );
    const cookie = serializeProfileCookie(
      profileSession.id,
      profileSession.signature,
    ).split(";")[0];
    const env = {
      DB: db,
      ENV_NAME: "staging",
      PROFILE_SIGNING_KEY: profileSecret,
    };
    const request = (path, init = {}) =>
      new Request(`https://example.test${path}`, {
        ...init,
        headers: { Cookie: cookie, ...(init.headers || {}) },
      });

    const sessionResponse = await worker.fetch(
      request("/api/org-auth/session"),
      env,
      { waitUntil() {} },
    );
    const sessionBody = await sessionResponse.json();
    assert.equal(sessionResponse.status, 200);
    assert.equal(sessionBody.authSource, "profile");
    assert.deepEqual(
      sessionBody.organizations.map((organization) => organization.id),
      [ownedId],
    );

    const updateResponse = await worker.fetch(
      request(`/api/organizations/${ownedId}/manage`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Updated Organization" }),
      }),
      env,
      { waitUntil() {} },
    );
    assert.equal(updateResponse.status, 200);

    const unauthorizedResponse = await worker.fetch(
      request(`/api/organizations/${otherId}/manage`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Not allowed" }),
      }),
      env,
      { waitUntil() {} },
    );
    assert.equal(unauthorizedResponse.status, 404);

    const signoutResponse = await worker.fetch(
      request("/api/org-auth/signout", { method: "POST" }),
      env,
      { waitUntil() {} },
    );
    assert.equal(signoutResponse.status, 200);
    const afterSignout = await worker.fetch(
      request("/api/org-auth/session"),
      env,
      { waitUntil() {} },
    );
    assert.equal(afterSignout.status, 401);
  } finally {
    sqlite.close();
  }
});

test("organization magic-link sign-in also establishes the saved-items profile session", async () => {
  const { sqlite, db } = database();
  try {
    const email = "contact@example.test";
    const orgId = "9fd14fc2-5d5d-472d-a0ca-a0a1de7651f6";
    sqlite
      .prepare(
        "INSERT INTO organizations (id,name,claim_email,created_at,updated_at) VALUES (?,?,?,?,?)",
      )
      .run(orgId, "Owned Organization", email, "2026", "2026");

    const nonce = "organization-login-nonce";
    const token = await issueLoginToken(db, email, nonce);
    const response = await worker.fetch(
      new Request("https://example.test/api/org-auth/verify", {
        method: "POST",
        headers: {
          Cookie: `asnm_org_login_nonce=${nonce}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ token }),
      }),
      {
        DB: db,
        ENV_NAME: "staging",
        ORG_AUTH_SIGNING_KEY: "organization-session-test",
        PROFILE_SIGNING_KEY: "profile-session-test",
      },
      { waitUntil() {} },
    );

    assert.equal(response.status, 303);
    const cookies = response.headers.getSetCookie();
    assert.equal(cookies.length, 2);
    const cookie = cookies
      .map((value) => value.split(";")[0])
      .join("; ");
    const profileResponse = await worker.fetch(
      new Request("https://example.test/api/profile-auth/session", {
        headers: { Cookie: cookie },
      }),
      { DB: db, PROFILE_SIGNING_KEY: "profile-session-test" },
      { waitUntil() {} },
    );
    const profileBody = await profileResponse.json();
    assert.equal(profileResponse.status, 200);
    assert.equal(profileBody.ok, true);
    assert.equal(profileBody.profile.email, email);
  } finally {
    sqlite.close();
  }
});

test("signing out from Saved Items also revokes the organization dashboard session", async () => {
  const { sqlite, db } = database();
  try {
    const email = "contact@example.test";
    const orgId = "9fd14fc2-5d5d-472d-a0ca-a0a1de7651f6";
    sqlite
      .prepare(
        "INSERT INTO organizations (id,name,claim_email,created_at,updated_at) VALUES (?,?,?,?,?)",
      )
      .run(orgId, "Owned Organization", email, "2026", "2026");
    const profileId = await createProfile(db, {
      email,
      name: "Account Owner",
      state: "NY",
      sports: [],
      newsletter: false,
    });
    const profileSecret = "profile-session-test";
    const organizationSecret = "organization-session-test";
    const profileSession = await createProfileSession(
      db,
      profileId,
      profileSecret,
    );
    const organizationSession = await createOrganizationSession(
      db,
      email,
      organizationSecret,
    );
    const cookie = [
      serializeProfileCookie(profileSession.id, profileSession.signature),
      serializeOrgCookie(organizationSession.id, organizationSession.signature),
    ]
      .map((value) => value.split(";")[0])
      .join("; ");
    const env = {
      DB: db,
      ENV_NAME: "staging",
      ORG_AUTH_SIGNING_KEY: organizationSecret,
      PROFILE_SIGNING_KEY: profileSecret,
    };
    const request = (path, init = {}) =>
      new Request(`https://example.test${path}`, {
        ...init,
        headers: { Cookie: cookie, ...(init.headers || {}) },
      });

    const signout = await worker.fetch(
      request("/api/profile/signout", { method: "POST" }),
      env,
      { waitUntil() {} },
    );
    assert.equal(signout.status, 200);
    assert.equal(signout.headers.getSetCookie().length, 2);

    const profileSessionResponse = await worker.fetch(
      request("/api/profile-auth/session"),
      env,
      { waitUntil() {} },
    );
    const organizationSessionResponse = await worker.fetch(
      request("/api/org-auth/session"),
      env,
      { waitUntil() {} },
    );
    assert.equal(profileSessionResponse.status, 401);
    assert.equal(organizationSessionResponse.status, 401);
  } finally {
    sqlite.close();
  }
});

test("a claimed organization can control listing visibility and save resolved address coordinates", async (t) => {
  const { sqlite, db } = database();
  const originalFetch = globalThis.fetch;
  let geocoded;
  globalThis.fetch = async (url) => {
    geocoded = new URL(url).searchParams.get("address");
    return Response.json({
      result: {
        addressMatches: [{ coordinates: { y: 42.7284, x: -73.6918 } }],
      },
    });
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  try {
    const id = "9fd14fc2-5d5d-472d-a0ca-a0a1de7651f6";
    sqlite
      .prepare(
        "INSERT INTO organizations (id,name,claim_email,is_public,created_at,updated_at) VALUES (?,?,?,?,?,?)",
      )
      .run(
        id,
        "Example Organization",
        "manager@example.test",
        1,
        "2026",
        "2026",
      );
    const changed = await updateClaimedOrganization(
      db,
      id,
      "manager@example.test",
      {
        address: "200 Innovation Drive",
        city: "Troy",
        state: "NY",
        zip: "12180",
        is_public: 0,
        address_publicity_consent: 1,
      },
    );
    assert.equal(changed.is_public, 0);
    assert.equal(changed.address, "200 Innovation Drive");
    assert.equal(
      geocoded,
      "200 Innovation Drive, Troy NY 12180, United States",
    );
    assert.equal(changed.lat, 42.7284);
    assert.equal(changed.lng, -73.6918);
    assert.equal(changed.geo_precision, "address");
    assert.equal(changed.address_publicity_consent, 1);
    const cleared = await updateClaimedOrganization(
      db,
      id,
      "manager@example.test",
      { address: "" },
    );
    assert.equal(cleared.address, null);
    assert.equal(cleared.lat, null);
    assert.equal(cleared.lng, null);
  } finally {
    sqlite.close();
  }
});

test("an organization session row expires after five days, not minutes", async () => {
  const { sqlite, db } = database();
  try {
    const fiveDaysMs = 60 * 60 * 24 * 5 * 1000;
    const before = Date.now();
    const session = await createOrganizationSession(
      db,
      "manager@example.test",
      "test-secret",
    );
    const after = Date.now();
    const expires = Date.parse(
      sqlite
        .prepare("SELECT expires_at FROM organization_sessions WHERE id = ?")
        .get(session.id).expires_at,
    );
    assert.ok(
      expires - before >= fiveDaysMs - 5_000,
      `expected about five days, got ${expires - before}ms`,
    );
    assert.ok(
      expires - after <= fiveDaysMs + 5_000,
      `expected about five days, got ${expires - after}ms`,
    );
  } finally {
    sqlite.close();
  }
});
