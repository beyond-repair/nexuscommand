-- Separate customer revenue from business expenditure.
-- Historical payment rows were written only by recordPayment: a named payer,
-- Cash App method, and a positive amount. They are classified as incoming
-- revenue. Amounts, ids, void timestamps, audit history, and organization
-- ownership are not rewritten. Rows that do not match that receipt shape are
-- left unclassified and this migration fails closed.

alter table payments add column if not exists direction text;
alter table payments add column if not exists entry_kind text;
alter table payments add column if not exists reverses_id text;

create table if not exists payment_classifications (
  payment_id text primary key references payments (id),
  organization_id text not null,
  amount_cents integer not null,
  classified_direction text not null check (classified_direction in ('in', 'out')),
  classified_kind text not null check (classified_kind in ('receipt', 'reversal', 'expenditure')),
  basis text not null,
  classified_at timestamptz not null default now()
);

insert into payment_classifications (
  payment_id, organization_id, amount_cents, classified_direction, classified_kind, basis
)
select
  id,
  organization_id,
  amount_cents,
  'in',
  'receipt',
  'Historical row matched recordPayment: method Cash App and a positive amount. Amount, id, void state, audit, and organization were not rewritten.'
from payments
where direction is null
  and method = 'Cash App'
  and amount_cents > 0
on conflict (payment_id) do nothing;

update payments p
set direction = c.classified_direction,
    entry_kind = c.classified_kind
from payment_classifications c
where p.id = c.payment_id
  and p.direction is null;

do $$
declare
  unclassified integer;
begin
  select count(*) into unclassified
  from payments
  where direction is null
     or entry_kind is null
     or direction not in ('in', 'out')
     or entry_kind not in ('receipt', 'reversal', 'expenditure');
  if unclassified > 0 then
    raise exception 'unclassified payment rows (%). Migration refused; amounts, ids, and organization ownership were not rewritten.', unclassified;
  end if;
end $$;

alter table payments alter column direction set not null;
alter table payments alter column entry_kind set not null;

alter table payments drop constraint if exists payments_flow_check;
alter table payments add constraint payments_flow_check check (
  (direction = 'in' and entry_kind = 'receipt' and reverses_id is null)
  or (direction = 'in' and entry_kind = 'reversal' and reverses_id is not null)
  or (direction = 'out' and entry_kind = 'expenditure' and reverses_id is null)
);

alter table payments drop constraint if exists payments_reverses_id_fkey;
alter table payments add constraint payments_reverses_id_fkey
  foreign key (reverses_id) references payments (id);

-- One active reversal per receipt. A voided reversal stays in history and does not block a later one.
create unique index if not exists payments_active_reversal_uidx
  on payments (reverses_id)
  where reverses_id is not null and voided_at is null;

create index if not exists payments_org_direction_idx on payments (organization_id, direction, voided_at);

-- Platform billing is separate from customer business accounting.
-- Entitlements are granted only after server-side provider verification.
-- Expired access does not delete workspace rows.

create table if not exists platform_entitlements (
  id text primary key,
  user_id text not null,
  status text not null check (status in ('active', 'expired')),
  provider text not null,
  provider_event_id text not null,
  verified_at timestamptz not null default now(),
  expires_at timestamptz,
  created_at timestamptz not null default now(),
  unique (provider, provider_event_id)
);

create index if not exists platform_entitlements_user_idx on platform_entitlements (user_id, status);

create table if not exists platform_usage_counters (
  user_id text primary key,
  used_units integer not null default 0 check (used_units >= 0),
  limit_units integer not null check (limit_units >= 0),
  updated_at timestamptz not null default now()
);
