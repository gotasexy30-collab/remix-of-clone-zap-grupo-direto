-- Additive only. No modifications to existing NexusPag rows, policies or settings.
create table if not exists public.onix_orders (
  identifier text primary key check (identifier ~ '^gz-[A-Za-z0-9_-]{1,100}$'),
  payment_id text unique check (payment_id ~ '^onix_[A-Za-z0-9_-]{1,120}$'),
  session_id text not null check (session_id ~ '^[A-Za-z0-9_-]{1,200}$'),
  offer text not null check (offer in ('main','group_protection')),
  parent_payment_id text not null default '',
  amount numeric(10,2) not null,
  status text not null default 'creating' check (status in ('creating','uncertain','pending','approved','failed','canceled','refunded','charged_back')),
  pix_code text check (length(pix_code) <= 4096),
  token_hash text check (token_hash ~ '^[a-f0-9]{64}$'),
  meta jsonb not null default '{}'::jsonb check (jsonb_typeof(meta) = 'object'),
  created_at timestamptz not null default now(),
  expires_at timestamptz,
  next_reconcile_at timestamptz not null default (now() + interval '5 minutes'),
  approved_at timestamptz,
  check ((offer='main' and amount=19.90 and parent_payment_id='') or
         (offer='group_protection' and amount=7.90 and parent_payment_id ~ '^onix_[A-Za-z0-9_-]{1,120}$')),
  check (status not in ('pending','approved','canceled','refunded','charged_back') or (payment_id is not null and token_hash is not null and pix_code is not null)),
  check (status <> 'approved' or approved_at is not null)
);
-- One open intent per offer, session and parent. A failed known rejection does not prevent retry.
create unique index if not exists onix_orders_active_intent_idx
  on public.onix_orders(session_id,offer,parent_payment_id)
  where status in ('creating','uncertain','pending','approved');
alter table public.onix_orders enable row level security;
revoke all on table public.onix_orders from public, anon, authenticated;
grant select,insert,update on table public.onix_orders to service_role;

-- Atomic approval and insertion into the existing CAPI outbox.
-- SECURITY INVOKER by design; the public roles have neither function nor table access.
create or replace function public.onix_approve_order(
  p_identifier text, p_payment_id text, p_token_hash text, p_approved_at timestamptz
) returns boolean language plpgsql security invoker set search_path = '' as $$
declare o public.onix_orders%rowtype;
begin
  select * into o from public.onix_orders
    where identifier=p_identifier and payment_id=p_payment_id and token_hash=p_token_hash for update;
  if not found then return false; end if;
  if o.status='approved' then return true; end if;
  if o.status<>'pending' or p_approved_at is null or p_approved_at > now()+interval '5 minutes'
     or p_approved_at < o.created_at-interval '5 minutes' then return false; end if;
  if o.offer='group_protection' and not exists (
    select 1 from public.onix_orders p where p.payment_id=o.parent_payment_id
      and p.session_id=o.session_id and p.offer='main' and p.approved_at is not null
  ) then return false; end if;
  update public.onix_orders set status='approved',approved_at=p_approved_at where identifier=o.identifier;
  if o.offer='main' then
    insert into public.purchases(mp_payment_id,amount,session_id,status,approved_at,meta_capi_enqueued_at,meta_capi_next_attempt_at,meta_capi_attempts,meta_capi_sent_at)
      values(o.payment_id,o.amount,o.session_id,'approved',p_approved_at,now(),now(),0,null)
      on conflict(mp_payment_id) do update set
        amount=excluded.amount,session_id=excluded.session_id,status='approved',approved_at=excluded.approved_at,
        meta_capi_enqueued_at=excluded.meta_capi_enqueued_at,meta_capi_next_attempt_at=excluded.meta_capi_next_attempt_at,
        meta_capi_attempts=0,meta_capi_sent_at=null;
  else
    insert into public.protection_purchases(mp_payment_id,parent_payment_id,session_id,amount,status,approved_at,meta_capi_enqueued_at,meta_capi_next_attempt_at)
      values(o.payment_id,o.parent_payment_id,o.session_id,o.amount,'approved',p_approved_at,now(),now())
      on conflict(mp_payment_id) do update set
        parent_payment_id=excluded.parent_payment_id,session_id=excluded.session_id,amount=excluded.amount,status='approved',
        approved_at=excluded.approved_at,meta_capi_enqueued_at=excluded.meta_capi_enqueued_at,
        meta_capi_next_attempt_at=excluded.meta_capi_next_attempt_at,meta_capi_attempts=0,meta_capi_sent_at=null;
  end if;
  return true;
end;
$$;
revoke all on function public.onix_approve_order(text,text,text,timestamptz) from public,anon,authenticated;
grant execute on function public.onix_approve_order(text,text,text,timestamptz) to service_role;

create or replace function public.onix_reverse_order(
  p_identifier text, p_payment_id text, p_token_hash text, p_event text
) returns boolean language plpgsql security invoker set search_path = '' as $$
declare o public.onix_orders%rowtype; new_status text;
begin
  select * into o from public.onix_orders
    where identifier=p_identifier and payment_id=p_payment_id and token_hash=p_token_hash for update;
  if not found then return false; end if;
  if o.status in ('refunded','charged_back','canceled') then return true; end if;
  new_status := case p_event when 'TRANSACTION_CANCELED' then 'canceled' when 'TRANSACTION_REFUNDED' then 'refunded'
    when 'TRANSACTION_CHARGED_BACK' then 'charged_back' else null end;
  if new_status is null or (new_status='canceled' and o.status='approved') then return false; end if;
  update public.onix_orders set status=new_status where identifier=o.identifier;
  if o.offer='main' then
    update public.purchases set status=new_status where mp_payment_id=o.payment_id;
  end if;
  -- protection_purchases is an existing history table restricted to approved rows.
  -- Keep history intact; the trusted Onix row prevents further delivery/CAPI.
  return true;
end;
$$;
revoke all on function public.onix_reverse_order(text,text,text,text) from public,anon,authenticated;
grant execute on function public.onix_reverse_order(text,text,text,text) to service_role;
notify pgrst, 'reload schema';
