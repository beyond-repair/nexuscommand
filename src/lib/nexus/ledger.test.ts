import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { CompanyError, DEFAULT_WORKSPACE_NAME } from "./company.ts";
import {
  commandCenter,
  missionView,
  payments,
  recordExpenditure,
  recordPayment,
  reverseRevenue,
  setMissionBudget,
  setSpendingCeiling,
  submitMission,
  voidPayment,
  type Sql,
} from "./company-store.ts";
import { eligibleMissionId } from "./scheduler.ts";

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

async function migrated(through?: string): Promise<{ db: PGlite; sql: Sql }> {
  const db = new PGlite();
  const files = readdirSync(migrations).filter((name) => name.endsWith(".sql")).sort();
  for (const name of files) {
    if (through && name > through) continue;
    await db.exec(readFileSync(join(migrations, name), "utf8"));
  }
  return { db, sql: wrap(db) };
}

test("incoming revenue does not consume ceilings or mission budgets, and expenditure still does", async () => {
  const { db, sql } = await migrated();
  const userId = "user_ledger";
  const center = await commandCenter(sql, userId);
  assert.equal(center.organization.name, DEFAULT_WORKSPACE_NAME);
  const mission = await submitMission(sql, userId, "Keep revenue separate from the spending ceiling.");
  await setSpendingCeiling(sql, userId, "20.00");
  await setMissionBudget(sql, userId, mission.missionId, "15.00");

  await recordPayment(sql, userId, {
    payer: "Customer",
    amount: "18.00",
    note: "Invoice paid",
    missionId: mission.missionId,
    department: "engineering",
  });
  const afterRevenue = await payments(sql, userId);
  assert.equal(afterRevenue.revenueCents, 1800);
  assert.equal(afterRevenue.expenditureCents, 0);
  assert.equal(afterRevenue.finance.remainingCents, 2000);
  assert.equal(afterRevenue.rows[0]?.direction, "in");
  assert.equal(afterRevenue.rows[0]?.destination, DEFAULT_WORKSPACE_NAME);
  assert.notEqual(afterRevenue.rows[0]?.destination, "$AtomicDreamLabs");

  await recordExpenditure(sql, userId, {
    payee: "Vendor",
    amount: "12.00",
    note: "Hosting",
    missionId: mission.missionId,
    department: "engineering",
  });
  const afterSpend = await payments(sql, userId);
  assert.equal(afterSpend.revenueCents, 1800);
  assert.equal(afterSpend.expenditureCents, 1200);
  assert.equal(afterSpend.finance.remainingCents, 800);

  await assert.rejects(
    recordExpenditure(sql, userId, {
      payee: "Vendor",
      amount: "9.00",
      note: "Over ceiling",
      missionId: mission.missionId,
    }),
    CompanyError,
  );

  const spend = afterSpend.rows.find((row) => row.entryKind === "expenditure");
  assert.ok(spend);
  await voidPayment(sql, userId, spend.id);
  const afterVoid = await payments(sql, userId);
  assert.equal(afterVoid.expenditureCents, 0);
  assert.equal(afterVoid.finance.remainingCents, 2000);
  assert.equal(afterVoid.rows.some((row) => row.id === spend.id && row.voidedAt), true);

  const receipt = afterVoid.rows.find((row) => row.entryKind === "receipt");
  assert.ok(receipt);
  await reverseRevenue(sql, userId, receipt.id, "Customer refund");
  const afterReversal = await payments(sql, userId);
  assert.equal(afterReversal.revenueCents, 0);
  assert.equal(afterReversal.expenditureCents, 0);
  assert.equal(afterReversal.finance.remainingCents, 2000);
  await db.close();
});

test("historical Cash App receipts stay readable and are classified as revenue without changing amounts", async () => {
  const { db, sql } = await migrated("0017_parties.sql");
  await db.exec(`
    insert into organizations (id, name, owner_user_id) values ('org_hist', 'Kept Name', 'user_hist');
    insert into memberships (id, organization_id, user_id, role) values ('mbr_hist', 'org_hist', 'user_hist', 'owner');
    insert into payments (
      id, organization_id, payer, amount_cents, method, destination, note, created_by
    ) values (
      'pay_hist', 'org_hist', 'Old Payer', 2500, 'Cash App', '$AtomicDreamLabs', 'legacy receipt', 'user_hist'
    );
  `);
  await db.exec(readFileSync(join(migrations, "0018_ledger_direction.sql"), "utf8"));
  const row = await db.query<{
    id: string;
    amount_cents: number;
    organization_id: string;
    direction: string;
    entry_kind: string;
    destination: string;
  }>("select id, amount_cents, organization_id, direction, entry_kind, destination from payments where id = 'pay_hist'");
  assert.equal(row.rows[0]?.id, "pay_hist");
  assert.equal(row.rows[0]?.amount_cents, 2500);
  assert.equal(row.rows[0]?.organization_id, "org_hist");
  assert.equal(row.rows[0]?.direction, "in");
  assert.equal(row.rows[0]?.entry_kind, "receipt");
  assert.equal(row.rows[0]?.destination, "$AtomicDreamLabs");
  const classified = await db.query<{ amount_cents: number; basis: string }>(
    "select amount_cents, basis from payment_classifications where payment_id = 'pay_hist'",
  );
  assert.equal(classified.rows[0]?.amount_cents, 2500);
  assert.match(classified.rows[0]?.basis ?? "", /not rewritten/);
  const view = await payments(sql, "user_hist");
  assert.equal(view.rows[0]?.id, "pay_hist");
  assert.equal(view.revenueCents, 2500);
  assert.equal(view.expenditureCents, 0);
  await db.close();
});

test("a recorded revenue row does not make a mission ineligible under its budget", async () => {
  const { db, sql } = await migrated();
  const userId = "user_sched";
  await commandCenter(sql, userId);
  const org = await db.query<{ id: string }>("select id from organizations where owner_user_id = 'user_sched'");
  const orgId = org.rows[0]?.id ?? "";
  await db.exec(`
    insert into missions (id, organization_id, title, objective, status, created_by, budget_cents, priority)
      values ('msn_rev', '${orgId}', 'Revenue', 'Do the work', 'AUTHORIZED', 'user_sched', 1000, 50);
    insert into assignments (id, mission_id, organization_id, agent_slug, department_slug, title, brief, position, status)
      values ('asg_rev', 'msn_rev', '${orgId}', 'researcher', 'research', 'Research', 'Find it', 0, 'READY');
    insert into payments (
      id, organization_id, mission_id, payer, amount_cents, method, destination, created_by, direction, entry_kind
    ) values (
      'pay_rev', '${orgId}', 'msn_rev', 'Customer', 1000, 'recorded', 'My Workspace', 'user_sched', 'in', 'receipt'
    );
  `);
  assert.equal(await eligibleMissionId(sql, orgId), "msn_rev");
  await db.exec(`
    insert into payments (
      id, organization_id, mission_id, payer, amount_cents, method, destination, created_by, direction, entry_kind
    ) values (
      'pay_exp', '${orgId}', 'msn_rev', 'Vendor', 1000, 'recorded', 'My Workspace', 'user_sched', 'out', 'expenditure'
    );
  `);
  assert.equal(await eligibleMissionId(sql, orgId), null);
  await db.close();
});

test("voiding a reversed receipt does not drive revenue negative, and concurrent reversals cannot double-subtract", async () => {
  const { db, sql } = await migrated();
  const userId = "user_reverse";
  await commandCenter(sql, userId);
  const mission = await submitMission(sql, userId, "Reverse a receipt without losing the ledger total.");
  await recordPayment(sql, userId, {
    payer: "Customer",
    amount: "10.00",
    note: "Paid",
    missionId: mission.missionId,
  });
  const receipt = (await payments(sql, userId)).rows.find((row) => row.entryKind === "receipt");
  assert.ok(receipt);
  const attempts = await Promise.allSettled([
    reverseRevenue(sql, userId, receipt.id, "First reversal"),
    reverseRevenue(sql, userId, receipt.id, "Second reversal"),
  ]);
  assert.equal(attempts.filter((row) => row.status === "fulfilled").length, 1);
  assert.equal(attempts.filter((row) => row.status === "rejected").length, 1);
  const reversed = await payments(sql, userId);
  assert.equal(reversed.revenueCents, 0);
  assert.equal(reversed.rows.filter((row) => row.entryKind === "reversal" && !row.voidedAt).length, 1);

  await voidPayment(sql, userId, receipt.id);
  const voided = await payments(sql, userId);
  assert.equal(voided.revenueCents, 0);
  assert.equal(voided.rows.filter((row) => row.entryKind === "reversal" && row.voidedAt).length, 1);
  await db.close();
});

test("mission revenue uses every receipt, not only the latest twenty rows", async () => {
  const { db, sql } = await migrated();
  const userId = "user_window";
  await commandCenter(sql, userId);
  const mission = await submitMission(sql, userId, "Keep the mission revenue total complete.");
  const org = await db.query<{ id: string }>("select id from organizations where owner_user_id = 'user_window'");
  const orgId = org.rows[0]?.id ?? "";
  await db.query(
    `insert into payments (
      id, organization_id, mission_id, payer, amount_cents, method, destination, created_by, direction, entry_kind, created_at
    ) values (
      'pay_old', $1, $2, 'Early customer', 500, 'recorded', 'My Workspace', $3, 'in', 'receipt', now() - interval '2 days'
    )`,
    [orgId, mission.missionId, userId],
  );
  for (let index = 0; index < 20; index += 1) {
    await db.query(
      `insert into payments (
        id, organization_id, mission_id, payer, amount_cents, method, destination, created_by, direction, entry_kind
      ) values ($1, $2, $3, 'Later customer', 100, 'recorded', 'My Workspace', $4, 'in', 'receipt')`,
      [`pay_later_${index}`, orgId, mission.missionId, userId],
    );
  }
  await db.query(
    `insert into payments (
      id, organization_id, mission_id, payer, amount_cents, method, destination, created_by, direction, entry_kind, reverses_id
    ) values (
      'pay_rev_old', $1, $2, 'Early customer', 500, 'recorded', 'My Workspace', $3, 'in', 'reversal', 'pay_old'
    )`,
    [orgId, mission.missionId, userId],
  );
  const view = await missionView(sql, userId, mission.missionId);
  assert.equal(view.payments.length, 20);
  assert.equal(view.payments.some((row) => row.id === "pay_old"), false);
  assert.equal(view.revenueCents, 2000);
  await db.close();
});
