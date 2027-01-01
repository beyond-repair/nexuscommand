-- Tenant integrity for parties. A role or contact must belong to the same
-- organization as its party. Existing cross-organization references are
-- reported and this migration stops. No row is deleted or rewritten.

do $$
declare
  cross_roles integer;
  cross_contacts integer;
begin
  select count(*) into cross_roles
  from party_roles r
  join parties p on p.id = r.party_id
  where r.organization_id is distinct from p.organization_id;

  select count(*) into cross_contacts
  from party_contacts c
  join parties p on p.id = c.party_id
  where c.organization_id is distinct from p.organization_id;

  if cross_roles > 0 or cross_contacts > 0 then
    raise exception
      'cross-organization party references: roles=%, contacts=%. Migration refused; no rows were deleted or rewritten.',
      cross_roles,
      cross_contacts;
  end if;
end $$;

alter table party_roles drop constraint if exists party_roles_party_org_fk;
alter table party_roles add constraint party_roles_party_org_fk
  foreign key (organization_id, party_id) references parties (organization_id, id);

alter table party_contacts drop constraint if exists party_contacts_party_org_fk;
alter table party_contacts add constraint party_contacts_party_org_fk
  foreign key (organization_id, party_id) references parties (organization_id, id);
