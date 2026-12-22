import assert from "node:assert/strict";
import test from "node:test";

import { serializeAdminCookie } from "../src/admin-access.js";
import { serializeBetaCookie } from "../src/beta-access.js";
import { serializeOrgCookie } from "../src/organization-access.js";
import { serializeProfileCookie } from "../src/profile.js";

const FIVE_DAYS = 60 * 60 * 24 * 5;
const TWELVE_HOURS = 60 * 60 * 12;

test("the admin session cookie expires after twelve hours", () => {
  assert.match(
    serializeAdminCookie("admin", "signature"),
    new RegExp(`Max-Age=${TWELVE_HOURS}$`),
  );
});

test("beta, organization and profile session cookies expire after five days", () => {
  const cookies = [
    serializeBetaCookie("beta", "signature"),
    serializeOrgCookie("organization", "signature"),
    serializeProfileCookie("profile", "signature"),
  ];

  for (const cookie of cookies) {
    assert.match(cookie, new RegExp(`Max-Age=${FIVE_DAYS}`));
  }
});
