import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { CompanyError } from "./company.ts";
import { authorizeMission, commandCenter, planMission, submitMission, type Sql } from "./company-store.ts";
import {
  assertProductAccess,
  consumePlatformUsage,
  entitlementDecision,
  grantPaidEntitlement,
  platformOwnerIdIsValid,
  providerPayload,
  signProviderPayload,
  type BillingEnv,
} from "./entitlement.ts";

const migrations = join(dirname(fileURLToPath(import.meta.url)), "../../../migrations");

function wrap(db: PGlite): Sql {
  const sql = (async <T>(strings: TemplateStringsArray, ...values: unknown[]): Promise<T[]> => {
    let text = strings[0] ?? "";
    for (let i = 0; i < values.length; i += 1) text += `$${i + 1}${strings[i + 1] ?? ""}`;
    const result = await db.query<T>(text, values);
    return result.rows;
  }) as Sql;
  sql.transaction = async <T>(fn: (tx: Sql) => Promise<T>): Promise<T> =>
    db.transaction(async (tx) => {
      const inner = (async <R>(strings: TemplateStringsArray, ...values: unknown[]): Promise<R[]> => {
        let text = strings[0] ?? "";
        for (let i = 0; i < values.length; i += 1) text += `$${i + 1}${strings[i + 1] ?? ""}`;
        const result = await tx.query<R>(text, values);
        return result.rows;
      }) as Sql;
      return fn(inner);
    });
  return sql;
}

async function migrated(): Promise<{ db: PGlite; sql: Sql }> {
  const db = new PGlite();
  const files = readdirSync(migrations).filter((name) => name.endsWith(".sql")).sort();
  for (const name of files) await db.exec(readFileSync(join(migrations, name), "utf8"));
  return { db, sql: wrap(db) };
}

const enabled: BillingEnv = {
  billingEnabled: "1",
  platformOwnerUserId: "user_platform",
  usageLimitUnits: "1",
  webhookSecret: "test-secret",
};

test("platform owner identity is a verified user id, not an email or a service identity", () => {
  assert.equal(platformOwnerIdIsValid("user_platform"), true);
  assert.equal(platformOwnerIdIsValid("owner@example.com"), false);
  assert.equal(platformOwnerIdIsValid("svc:nexus"), false);
  assert.equal(platformOwnerIdIsValid(""), false);
  assert.equal(platformOwnerIdIsValid("user platform"), false);
});

test("billing fails closed when the platform owner id is missing, and workspace ownership is not the exemption", () => {
  const missing = entitlementDecision({
    verifiedUserId: "user_customer",
    env: { billingEnabled: "1", platformOwnerUserId: "" },
    entitlement: { status: "active", expiresAt: null },
    now: "2026-01-01T00:00:00.000Z",
  });
  assert.equal(missing.allow, false);
  if (!missing.allow) assert.equal(missing.failClosed, true);

  const customerOwner = entitlementDecision({
    verifiedUserId: "user_customer",
    env: enabled,
    entitlement: null,
    now: "2026-01-01T00:00:00.000Z",
  });
  assert.equal(customerOwner.allow, false);

  const platform = entitlementDecision({
    verifiedUserId: "user_platform",
    env: enabled,
    entitlement: null,
    now: "2026-01-01T00:00:00.000Z",
  });
  assert.equal(platform.allow, true);
  if (platform.allow) assert.equal(platform.reason, "platform-owner");
});

test("an expired entitlement denies access and leaves workspace rows in place", async () => {
  const { db, sql } = await migrated();
  await commandCenter(sql, "user_customer");
  const before = await db.query<{ n: number }>("select count(*)::int as n from organizations where owner_user_id = 'user_customer'");
  await db.query(
    `insert into platform_entitlements (id, user_id, status, provider, provider_event_id, expires_at)
     values ('ent_old', 'user_customer', 'active', 'test', 'evt_old', '2020-01-01T00:00:00Z')`,
  );
  await assert.rejects(assertProductAccess(sql, "user_customer", enabled), /expired/);
  const after = await db.query<{ n: number }>("select count(*)::int as n from organizations where owner_user_id = 'user_customer'");
  assert.equal(after.rows[0]?.n, before.rows[0]?.n);
  const ownerAccess = await assertProductAccess(sql, "user_platform", enabled);
  assert.equal(ownerAccess.allow, true);
  await db.close();
});

test("provider verification is server-side, and a grant does not authorize a mission", async () => {
  const { db, sql } = await migrated();
  const mission = await submitMission(sql, "user_customer", "A paid entitlement must not authorize this mission.");
  await planMission(sql, "user_customer", mission.missionId);
  const secret = "test-secret";
  const payload = providerPayload({
    provider: "test-provider",
    eventId: "evt_1",
    userId: "user_customer",
    expiresAt: null,
  });
  await assert.rejects(
    grantPaidEntitlement(sql, {
      verifiedUserId: "user_customer",
      provider: "test-provider",
      eventId: "evt_1",
      subjectUserId: "user_customer",
      expiresAt: null,
      signature: "00".repeat(32),
      secret,
    }),
    /not authenticated/,
  );
  await grantPaidEntitlement(sql, {
    verifiedUserId: "user_customer",
    provider: "test-provider",
    eventId: "evt_1",
    subjectUserId: "user_customer",
    expiresAt: null,
    signature: signProviderPayload(secret, payload),
    secret,
  });
  const access = await assertProductAccess(sql, "user_customer", enabled);
  assert.equal(access.allow, true);
  const status = await db.query<{ status: string }>("select status from missions where id = $1", [mission.missionId]);
  assert.equal(status.rows[0]?.status, "PLANNED");
  await assert.rejects(authorizeMission(sql, "user_other", mission.missionId), CompanyError);
  await db.close();
});

test("usage charges are atomic under concurrent requests, and the platform owner is exempt", async () => {
  const { db, sql } = await migrated();
  await commandCenter(sql, "user_customer");
  await commandCenter(sql, "user_platform");
  const customerOrg = await db.query<{ id: string }>("select id from organizations where owner_user_id = 'user_customer'");
  const ownerOrg = await db.query<{ id: string }>("select id from organizations where owner_user_id = 'user_platform'");
  const orgId = customerOrg.rows[0]?.id ?? "";
  const [first, second] = await Promise.all([
    consumePlatformUsage(sql, orgId, 1, enabled),
    consumePlatformUsage(sql, orgId, 1, enabled),
  ]);
  const allowed = [first, second].filter((row) => row.allow);
  assert.equal(allowed.length, 1);
  const used = await db.query<{ used_units: number }>("select used_units from platform_usage_counters where user_id = 'user_customer'");
  assert.equal(used.rows[0]?.used_units, 1);

  const ownerUse = await consumePlatformUsage(sql, ownerOrg.rows[0]?.id ?? "", 1, enabled);
  assert.equal(ownerUse.allow, true);
  assert.equal(ownerUse.charged, false);
  const ownerCounter = await db.query<{ n: number }>("select count(*)::int as n from platform_usage_counters where user_id = 'user_platform'");
  assert.equal(ownerCounter.rows[0]?.n, 0);
  await db.close();
});
