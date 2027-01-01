import { createHmac, timingSafeEqual } from "node:crypto";
import { CompanyError } from "./company.ts";
import type { Sql } from "./company-store.ts";

export const PLATFORM_OWNER_ENV = "NEXUS_PLATFORM_OWNER_USER_ID";
export const BILLING_ENABLED_ENV = "NEXUS_BILLING_ENABLED";
export const BILLING_SECRET_ENV = "NEXUS_BILLING_WEBHOOK_SECRET";
export const USAGE_LIMIT_ENV = "NEXUS_USAGE_LIMIT_UNITS";

export type BillingEnv = {
  billingEnabled?: string;
  platformOwnerUserId?: string;
  webhookSecret?: string;
  usageLimitUnits?: string;
};

export type EntitlementRow = {
  status: string;
  expiresAt: string | null;
};

export type AccessDecision =
  | { allow: true; reason: "billing-disabled" | "platform-owner" | "active-entitlement" }
  | { allow: false; reason: string; failClosed: boolean };

export function readBillingEnv(env: NodeJS.ProcessEnv = process.env): BillingEnv {
  return {
    billingEnabled: env[BILLING_ENABLED_ENV],
    platformOwnerUserId: env[PLATFORM_OWNER_ENV],
    webhookSecret: env[BILLING_SECRET_ENV],
    usageLimitUnits: env[USAGE_LIMIT_ENV],
  };
}

export function billingIsEnabled(env: BillingEnv): boolean {
  const value = env.billingEnabled?.trim().toLowerCase();
  return value === "1" || value === "true";
}

/** Verified user ids only. Email, service identities, and blank values are invalid. */
export function platformOwnerIdIsValid(value: string | undefined): boolean {
  const id = value?.trim() ?? "";
  if (id.length < 1 || id.length > 200) return false;
  if (/\s/.test(id) || id.includes("@")) return false;
  if (id.startsWith("svc:")) return false;
  return true;
}

export function entitlementDecision(input: {
  verifiedUserId: string;
  env: BillingEnv;
  entitlement: EntitlementRow | null;
  now: string;
}): AccessDecision {
  if (!billingIsEnabled(input.env)) {
    return { allow: true, reason: "billing-disabled" };
  }
  const ownerId = input.env.platformOwnerUserId?.trim() ?? "";
  if (!platformOwnerIdIsValid(ownerId)) {
    return {
      allow: false,
      failClosed: true,
      reason: "Platform billing is enabled but the platform owner identity is missing or invalid. Access is closed.",
    };
  }
  if (input.verifiedUserId === ownerId) {
    return { allow: true, reason: "platform-owner" };
  }
  if (!input.entitlement || input.entitlement.status !== "active") {
    return {
      allow: false,
      failClosed: false,
      reason: "An active paid entitlement is required. Workspace data was not deleted.",
    };
  }
  if (input.entitlement.expiresAt && input.entitlement.expiresAt <= input.now) {
    return {
      allow: false,
      failClosed: false,
      reason: "Platform access has expired. Workspace data was not deleted.",
    };
  }
  return { allow: true, reason: "active-entitlement" };
}

export function usageLimitUnits(env: BillingEnv): number | null {
  const raw = env.usageLimitUnits?.trim() ?? "";
  if (!/^[1-9][0-9]*$/.test(raw)) return null;
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : null;
}

export function providerPayload(input: {
  provider: string;
  eventId: string;
  userId: string;
  expiresAt: string | null;
}): string {
  return ["nexus-billing-v1", input.provider, input.eventId, input.userId, input.expiresAt ?? ""].join("\n");
}

export function signProviderPayload(secret: string, payload: string): string {
  return createHmac("sha256", secret).update(payload).digest("hex");
}

export function providerSignatureMatches(secret: string, payload: string, signature: string): boolean {
  if (!secret || !/^[0-9a-f]{64}$/i.test(signature)) return false;
  const expected = Buffer.from(signProviderPayload(secret, payload), "hex");
  const actual = Buffer.from(signature, "hex");
  if (expected.length !== actual.length) return false;
  return timingSafeEqual(expected, actual);
}

async function latestEntitlement(sql: Sql, userId: string): Promise<EntitlementRow | null> {
  const rows = await sql<{ status: string; expires_at: unknown }>`
    select status, expires_at from platform_entitlements
    where user_id = ${userId}
    order by verified_at desc
    limit 1`;
  const row = rows[0];
  if (!row) return null;
  const expiresAt = row.expires_at instanceof Date ? row.expires_at.toISOString() : typeof row.expires_at === "string" ? row.expires_at : null;
  return { status: row.status, expiresAt };
}

/**
 * Billing access uses the verified user id only.
 * It does not authorize a mission, execute a task, or approve an action.
 * Denial does not delete workspace data.
 */
export async function assertProductAccess(sql: Sql, verifiedUserId: string, env: BillingEnv = readBillingEnv()): Promise<AccessDecision> {
  const entitlement = billingIsEnabled(env) ? await latestEntitlement(sql, verifiedUserId) : null;
  const decision = entitlementDecision({
    verifiedUserId,
    env,
    entitlement,
    now: new Date().toISOString(),
  });
  if (!decision.allow) throw new CompanyError(decision.reason);
  return decision;
}

export async function grantPaidEntitlement(
  sql: Sql,
  input: {
    verifiedUserId: string;
    provider: string;
    eventId: string;
    subjectUserId: string;
    expiresAt: string | null;
    signature: string;
    secret: string;
  },
): Promise<void> {
  if (!input.secret.trim()) throw new CompanyError("Provider verification is not configured. Nothing was granted.");
  if (input.subjectUserId !== input.verifiedUserId) {
    throw new CompanyError("The provider event does not match the verified user. Nothing was granted.");
  }
  const payload = providerPayload({
    provider: input.provider,
    eventId: input.eventId,
    userId: input.subjectUserId,
    expiresAt: input.expiresAt,
  });
  if (!providerSignatureMatches(input.secret, payload, input.signature)) {
    throw new CompanyError("The provider event was not authenticated. Nothing was granted.");
  }
  const existing = await sql<{ user_id: string }>`
    select user_id from platform_entitlements
    where provider = ${input.provider} and provider_event_id = ${input.eventId}
    limit 1`;
  if (existing[0]) {
    if (existing[0].user_id !== input.verifiedUserId) {
      throw new CompanyError("That provider event is already bound to another user. Nothing was granted.");
    }
    return;
  }
  await sql`insert into platform_entitlements (
    id, user_id, status, provider, provider_event_id, verified_at, expires_at
  ) values (
    ${`ent_${crypto.randomUUID().replace(/-/g, "")}`}, ${input.verifiedUserId}, ${"active"},
    ${input.provider}, ${input.eventId}, now(), ${input.expiresAt}
  )`;
}

/**
 * Atomically consume platform usage. The platform owner is exempt.
 * This charge is not a customer spending-ceiling decision and does not authorize work.
 */
export async function consumePlatformUsage(
  sql: Sql,
  orgId: string,
  units: number,
  env: BillingEnv = readBillingEnv(),
): Promise<{ allow: boolean; charged: boolean; reason: string }> {
  if (!billingIsEnabled(env)) return { allow: true, charged: false, reason: "billing-disabled" };
  if (!Number.isInteger(units) || units <= 0) return { allow: false, charged: false, reason: "Usage units must be a positive integer." };
  const ownerId = env.platformOwnerUserId?.trim() ?? "";
  if (!platformOwnerIdIsValid(ownerId)) {
    return { allow: false, charged: false, reason: "Platform billing is enabled but the platform owner identity is missing or invalid. Access is closed." };
  }
  const owners = await sql<{ owner_user_id: string }>`select owner_user_id from organizations where id = ${orgId} limit 1`;
  const userId = owners[0]?.owner_user_id;
  if (!userId) return { allow: false, charged: false, reason: "The workspace owner could not be resolved. Nothing was charged." };
  if (userId === ownerId) return { allow: true, charged: false, reason: "platform-owner" };
  const limit = usageLimitUnits(env);
  if (limit == null) return { allow: false, charged: false, reason: "The usage limit is missing or invalid. Nothing was charged." };
  if (!sql.transaction) return { allow: false, charged: false, reason: "The usage lock is unavailable. Nothing was charged." };
  return sql.transaction(async (tx) => {
    await tx`insert into platform_usage_counters (user_id, used_units, limit_units)
      values (${userId}, ${0}, ${limit})
      on conflict (user_id) do nothing`;
    await tx`select used_units from platform_usage_counters where user_id = ${userId} for update`;
    const saved = await tx<{ used_units: unknown }>`update platform_usage_counters
      set used_units = used_units + ${units}, limit_units = ${limit}, updated_at = now()
      where user_id = ${userId} and used_units + ${units} <= ${limit}
      returning used_units`;
    if (!saved[0]) return { allow: false, charged: false, reason: "The usage limit is exhausted. Nothing was charged." };
    return { allow: true, charged: true, reason: "charged" };
  });
}
