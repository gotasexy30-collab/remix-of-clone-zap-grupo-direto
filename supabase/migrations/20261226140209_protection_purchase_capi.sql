create table if not exists public.protection_purchases (
  id uuid primary key default gen_random_uuid(),
  mp_payment_id text not null unique,
  parent_payment_id text not null,
  session_id text not null,
  amount numeric(10,2) not null check (amount = 7.90),
  status text not null check (status = 'approved'),
  approved_at timestamptz not null,
  created_at timestamptz not null default now(),
  meta_capi_enqueued_at timestamptz not null default now(),
  meta_capi_sent_at timestamptz,
  meta_capi_next_attempt_at timestamptz not null default now(),
  meta_capi_attempts integer not null default 0 check (meta_capi_attempts >= 0),
  check (mp_payment_id <> parent_payment_id)
);
alter table public.protection_purchases enable row level security;
revoke all on table public.protection_purchases from public, anon, authenticated;
grant select, insert, update on table public.protection_purchases to service_role;
create index if not exists protection_purchases_capi_pending on public.protection_purchases(meta_capi_next_attempt_at) where meta_capi_sent_at is null;
