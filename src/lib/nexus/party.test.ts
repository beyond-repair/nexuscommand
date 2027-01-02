import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { CompanyError } from "./company.ts";
import type { Sql } from "./company-store.ts";
import {
  addContact,
  assignRole,
  createParty,
  deactivateRole,
  getParty,
  listPartiesByRole,
  reactivateRole,
} from "./party.ts";

const migrations = join(dirname(fileURLToPath(import.meta.url)), "../../../migrations");

function wrap(db: PGlite): Sql {
  const sql = (async <T>(strings: TemplateStringsArray, ...values: unknown[]): Promise<T[]> => {
    let text = strings[0] ?? "";
    for (let i = 0; i < values.length; i += 1) text += `$${i + 1}${strings[i + 1] ?? ""}`;
    const result = await db.query<T>(text, values);
    return result.rows;
  }) as Sql;
  return sql;
}

async function migrated(files: string[]): Promise<{ db: PGlite; sql: Sql }> {
  const db = new PGlite();
  for (const name of files) await db.exec(readFileSync(join(migrations, name), "utf8"));
  await db.exec(`
    insert into organizations (id, name, owner_user_id) values
      ('org_a', 'My Workspace', 'user_a'),
      ('org_b', 'My Workspace', 'user_b');
    insert into memberships (id, organization_id, user_id, role) values
      ('mbr_a', 'org_a', 'user_a', 'owner'),
      ('mbr_b', 'org_b', 'user_b', 'owner');
  `);
  return { db, sql: wrap(db) };
}

const schema = ["0002_nexus.sql", "0017_parties.sql", "0019_party_tenant_fk.sql"];

test("a party is created inside one company and can hold multiple roles", async () => {
  const { db, sql } = await migrated(schema);
  const party = await createParty(sql, {
    orgId: "org_a",
    partyId: "pty_1",
    kind: "person",
    displayName: "Ada",
    actorId: "user_a",
  });
  assert.equal(party.displayName, "Ada");
  assert.equal(party.organizationId, "org_a");

  assert.equal(
    await assignRole(sql, { orgId: "org_a", partyId: "pty_1", roleId: "rol_1", role: "customer", actorId: "user_a" }),
    "created",
  );
  assert.equal(
    await assignRole(sql, { orgId: "org_a", partyId: "pty_1", roleId: "rol_2", role: "supplier", actorId: "user_a" }),
    "created",
  );
  assert.equal(
    await assignRole(sql, { orgId: "org_a", partyId: "pty_1", roleId: "rol_3", role: "customer", actorId: "user_a" }),
    "exists",
  );

  const customers = await listPartiesByRole(sql, "org_a", "customer");
  assert.equal(customers.length, 1);
  assert.equal(customers[0].id, "pty_1");

  const suppliers = await listPartiesByRole(sql, "org_a", "supplier");
  assert.equal(suppliers.length, 1);
  await db.close();
});

test("cross-organization operations are refused and the composite foreign key rejects a mismatched row", async () => {
  const { db, sql } = await migrated(schema);
  await createParty(sql, { orgId: "org_a", partyId: "pty_a", kind: "person", displayName: "Ada", actorId: "user_a" });

  await assert.rejects(
    assignRole(sql, { orgId: "org_b", partyId: "pty_a", roleId: "rol_x", role: "customer", actorId: "user_b" }),
    /not in this company/,
  );
  await assert.rejects(
    addContact(sql, { orgId: "org_b", partyId: "pty_a", contactId: "cnt_x", label: "email", value: "a@example.com", actorId: "user_b" }),
    /not in this company/,
  );
  await assert.rejects(
    db.query(
      "insert into party_roles (id, organization_id, party_id, role, assigned_by) values ('rol_bad', 'org_b', 'pty_a', 'customer', 'user_b')",
    ),
  );
  await assert.rejects(
    db.query(
      "insert into party_contacts (id, organization_id, party_id, label, value, created_by) values ('cnt_bad', 'org_b', 'pty_a', 'email', 'a@example.com', 'user_b')",
    ),
  );
  const cross = await getParty(sql, "org_b", "pty_a");
  assert.equal(cross, null);

  const same = await getParty(sql, "org_a", "pty_a");
  assert.equal(same?.displayName, "Ada");
  await db.close();
});

test("deactivating a role leaves the party and contact history intact, and reactivation is explicit", async () => {
  const { db, sql } = await migrated(schema);
  await createParty(sql, { orgId: "org_a", partyId: "pty_1", kind: "person", displayName: "Ada", actorId: "user_a" });
  await assignRole(sql, { orgId: "org_a", partyId: "pty_1", roleId: "rol_1", role: "customer", actorId: "user_a" });
  await addContact(sql, { orgId: "org_a", partyId: "pty_1", contactId: "cnt_1", label: "email", value: "ada@example.com", actorId: "user_a" });

  await deactivateRole(sql, { orgId: "org_a", partyId: "pty_1", role: "customer", actorId: "user_a" });
  assert.equal((await listPartiesByRole(sql, "org_a", "customer")).length, 0);
  await assert.rejects(
    assignRole(sql, { orgId: "org_a", partyId: "pty_1", roleId: "rol_again", role: "customer", actorId: "user_a" }),
    /inactive/,
  );

  assert.equal(
    await reactivateRole(sql, { orgId: "org_a", partyId: "pty_1", role: "customer", actorId: "user_a" }),
    "reactivated",
  );
  assert.equal((await listPartiesByRole(sql, "org_a", "customer")).length, 1);
  await assert.rejects(
    reactivateRole(sql, { orgId: "org_a", partyId: "pty_1", role: "customer", actorId: "user_a" }),
    /already active/,
  );

  const party = await getParty(sql, "org_a", "pty_1");
  assert.equal(party?.status, "active");
  assert.equal(party?.displayName, "Ada");
  const contacts = await db.query<{ id: string; value: string }>("select id, value from party_contacts where party_id = 'pty_1'");
  assert.equal(contacts.rows[0]?.id, "cnt_1");
  assert.equal(contacts.rows[0]?.value, "ada@example.com");
  const roles = await db.query<{ id: string }>("select id from party_roles where party_id = 'pty_1' and role = 'customer'");
  assert.equal(roles.rows.length, 1);
  assert.equal(roles.rows[0]?.id, "rol_1");
  await db.close();
});

test("agents cannot create parties, assign roles, or reactivate roles", async () => {
  const { db, sql } = await migrated(schema);
  await createParty(sql, { orgId: "org_a", partyId: "pty_1", kind: "person", displayName: "Ada", actorId: "user_a" });
  await assignRole(sql, { orgId: "org_a", partyId: "pty_1", roleId: "rol_1", role: "customer", actorId: "user_a" });
  await deactivateRole(sql, { orgId: "org_a", partyId: "pty_1", role: "customer", actorId: "user_a" });
  await assert.rejects(
    createParty(sql, { orgId: "org_a", partyId: "pty_x", kind: "person", displayName: "X", actorId: "svc:nexus" }),
    /agent cannot create/,
  );
  await assert.rejects(
    assignRole(sql, { orgId: "org_a", partyId: "pty_1", roleId: "rol_x", role: "supplier", actorId: "svc:nexus" }),
    /agent cannot assign/,
  );
  await assert.rejects(
    reactivateRole(sql, { orgId: "org_a", partyId: "pty_1", role: "customer", actorId: "svc:nexus" }),
    /agent cannot reactivate/,
  );
  await assert.rejects(
    reactivateRole(sql, { orgId: "org_a", partyId: "pty_1", role: "customer", actorId: "user_b" }),
    /Only the owner/,
  );
  await db.close();
});

test("the tenant migration reports cross-organization rows and does not delete them", async () => {
  const db = new PGlite();
  await db.exec(readFileSync(join(migrations, "0002_nexus.sql"), "utf8"));
  await db.exec(readFileSync(join(migrations, "0017_parties.sql"), "utf8"));
  await db.exec(`
    insert into organizations (id, name, owner_user_id) values ('org_a', 'A', 'user_a'), ('org_b', 'B', 'user_b');
    insert into parties (id, organization_id, kind, display_name, created_by)
      values ('pty_a', 'org_a', 'person', 'Ada', 'user_a');
    insert into party_roles (id, organization_id, party_id, role, assigned_by)
      values ('rol_cross', 'org_b', 'pty_a', 'customer', 'user_b');
  `);
  await assert.rejects(db.exec(readFileSync(join(migrations, "0019_party_tenant_fk.sql"), "utf8")), /cross-organization party references/);
  const left = await db.query<{ id: string }>("select id from party_roles where id = 'rol_cross'");
  assert.equal(left.rows[0]?.id, "rol_cross");
  await db.close();
});
