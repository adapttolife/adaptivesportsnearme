// db/schema.sql is a copy of the live database, so a new migration's table has to be added to it
// too. organization_discovery_pairs (0025) was missed; this catches the next one.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const tables = (sql) =>
  [...sql.matchAll(/^\s*CREATE TABLE(?: IF NOT EXISTS)?\s+"?(\w+)/gim)].map((m) => m[1]);

test("every table a migration creates is in the schema files", () => {
  const known = new Set(
    ["db/schema.sql", "db/intake-schema.sql"].flatMap((f) => tables(read(f))),
  );
  const missing = readdirSync(new URL("../db/migrations", import.meta.url))
    .filter((f) => f.endsWith(".sql"))
    .flatMap((f) =>
      tables(read(`db/migrations/${f}`))
        .filter((t) => !known.has(t))
        .map((t) => `${t} (${f})`),
    );
  assert.deepEqual(missing, []);
});
