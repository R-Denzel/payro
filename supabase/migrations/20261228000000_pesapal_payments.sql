-- Online payments for restaurant bills through Pesapal (KES: M-Pesa and cards; UGX: MTN MoMo,
-- Airtel Money and cards), plus cash at the counter, which the restaurant marks as paid.
-- Each restaurant links its own Pesapal merchant account, so the money never passes through Payro.
-- The guest chooses the network on Pesapal's page, so Payro offers one "online" method.
-- A payment counts only once Pesapal confirms it: the Edge Functions ask Pesapal's
-- GetTransactionStatus before calling complete_pesapal_payment (service role only).

-- 'online' = started on Pesapal, network not known yet. Replaced once Pesapal says how it was paid.
alter type public.payment_provider add value if not exists 'online';

-- ---------------------------------------------------------------------------
-- Restaurants: which methods they accept
-- ---------------------------------------------------------------------------
-- Owners and managers edit their profile, but never the status or currency directly
-- (currency goes through set_restaurant_currency; status through Payro's approval).
revoke update on public.restaurants from authenticated;
grant update (name, category, location, phone, logo_url, address, accepted_payment_methods)
  on public.restaurants to authenticated;

do $$ begin
  alter table public.restaurants
    add constraint restaurants_accepted_payment_methods_check
    check (accepted_payment_methods <@ array['online', 'cash', 'mpesa', 'card', 'mtn', 'airtel']::text[]);
exception when duplicate_object then null;
end $$;

-- ---------------------------------------------------------------------------
-- Pesapal accounts (service role only)
-- ---------------------------------------------------------------------------
-- The consumer secret is encrypted by the Edge Function; the encryption key is an Edge Function
-- secret and is never in the database. Unlinked accounts are kept, inactive, because payments
-- started with them must still be checked with the same keys.
create table if not exists public.restaurant_pesapal_accounts (
  id uuid primary key default gen_random_uuid(),
  restaurant_id uuid not null references public.restaurants (id) on delete cascade,
  consumer_key text not null,
  consumer_secret_encrypted text not null,
  ipn_id text not null,
  active boolean not null default true,
  linked_by uuid references auth.users (id) on delete set null,
  created_at timestamptz not null default now()
);
create unique index if not exists restaurant_pesapal_accounts_one_active_uidx
  on public.restaurant_pesapal_accounts (restaurant_id) where active;
alter table public.restaurant_pesapal_accounts enable row level security;
revoke all on public.restaurant_pesapal_accounts from public, anon, authenticated;
grant select, insert, update on public.restaurant_pesapal_accounts to service_role;

-- Swaps the restaurant's active account in one step.
create or replace function public.link_pesapal_account(
  _restaurant_id uuid, _consumer_key text, _consumer_secret_encrypted text, _ipn_id text, _linked_by uuid
) returns uuid
language plpgsql security definer set search_path = '' as $$
declare _id uuid;
begin
  perform 1 from public.restaurants where id = _restaurant_id for update;
  if not found then raise exception 'Restaurant not found'; end if;
  update public.restaurant_pesapal_accounts set active = false
  where restaurant_id = _restaurant_id and active;
  insert into public.restaurant_pesapal_accounts
    (restaurant_id, consumer_key, consumer_secret_encrypted, ipn_id, linked_by)
  values (_restaurant_id, _consumer_key, _consumer_secret_encrypted, _ipn_id, _linked_by)
  returning id into _id;
  return _id;
end;
$$;
revoke all on function public.link_pesapal_account(uuid, text, text, text, uuid)
  from public, anon, authenticated;
grant execute on function public.link_pesapal_account(uuid, text, text, text, uuid) to service_role;

-- What the restaurant's own staff may see about the link: never the keys, only the last 4 characters.
create or replace function public.restaurant_pesapal_status(_restaurant_id uuid)
returns table (linked boolean, key_hint text, linked_at timestamptz)
language plpgsql stable security definer set search_path = '' as $$
begin
  if not public.is_restaurant_member(_restaurant_id) then
    raise exception 'Restaurant not found' using errcode = '42501';
  end if;
  return query
  select a.id is not null, right(a.consumer_key, 4), a.created_at
  from (select 1) one
  left join public.restaurant_pesapal_accounts a on a.restaurant_id = _restaurant_id and a.active;
end;
$$;
revoke all on function public.restaurant_pesapal_status(uuid) from public, anon;
grant execute on function public.restaurant_pesapal_status(uuid) to authenticated;

-- ---------------------------------------------------------------------------
-- Payments: Pesapal references
-- ---------------------------------------------------------------------------
alter table public.payments
  add column if not exists pesapal_account_id uuid references public.restaurant_pesapal_accounts (id) on delete set null,
  add column if not exists pesapal_reference text,
  add column if not exists pesapal_tracking_id text,
  add column if not exists pesapal_redirect_url text,
  add column if not exists reversed_at timestamptz,
  -- Set when Pesapal took money that Payro couldn't apply to the share (paid twice, wrong amount).
  add column if not exists review_note text;

create unique index if not exists payments_pesapal_reference_uidx
  on public.payments (pesapal_reference) where pesapal_reference is not null;
create unique index if not exists payments_pesapal_tracking_id_uidx
  on public.payments (pesapal_tracking_id) where pesapal_tracking_id is not null;
create unique index if not exists payments_one_pending_pesapal_per_participant_uidx
  on public.payments (participant_id) where status = 'pending' and pesapal_reference is not null;

-- A pending request is not a payment: notify only once a payment is successful.
drop trigger if exists on_payment_recorded on public.payments;
create trigger on_payment_recorded
  after insert on public.payments
  for each row when (new.status = 'success')
  execute function public.notify_payment_recorded();

drop trigger if exists on_payment_confirmed on public.payments;
create trigger on_payment_confirmed
  after update of status on public.payments
  for each row when (old.status is distinct from new.status and new.status = 'success')
  execute function public.notify_payment_recorded();

-- ---------------------------------------------------------------------------
-- What a guest may pay a restaurant bill with
-- ---------------------------------------------------------------------------
-- 'online' needs an approved restaurant with a linked Pesapal account and a KES or UGX bill.
-- A restaurant that hasn't chosen methods gets both. Cash is always possible as a fallback.
create or replace function public.restaurant_payment_options(_participant_id uuid)
returns table (restaurant_name text, currency text, methods text[], online boolean)
language plpgsql stable security definer set search_path = '' as $$
declare
  _p public.expense_participants;
  _e public.expenses;
  _r public.restaurants;
  _accepted text[];
begin
  select * into _p from public.expense_participants where id = _participant_id;
  if not found or auth.uid() is null
     or (_p.user_id is distinct from auth.uid()
         and not exists (select 1 from public.expenses x where x.id = _p.expense_id and x.creator_id = auth.uid())) then
    raise exception 'Share not found' using errcode = '42501';
  end if;
  select * into _e from public.expenses where id = _p.expense_id;
  if _e.restaurant_id is null then
    raise exception 'This is not a restaurant bill';
  end if;
  select * into _r from public.restaurants where id = _e.restaurant_id;
  _accepted := coalesce(_r.accepted_payment_methods, '{}');

  restaurant_name := _r.name;
  currency := _e.currency;
  -- Network names chosen before Pesapal (mpesa, card, mtn, airtel) all mean "online".
  online := _r.status = 'approved'
    and _e.currency in ('KES', 'UGX')
    and exists (select 1 from public.restaurant_pesapal_accounts a where a.restaurant_id = _r.id and a.active)
    and (cardinality(_accepted) = 0 or _accepted && array['online', 'mpesa', 'card', 'mtn', 'airtel']);
  methods := case
    when not online then array['cash']
    when cardinality(_accepted) = 0 or 'cash' = any(_accepted) then array['online', 'cash']
    else array['online']
  end;
  return next;
end;
$$;
revoke all on function public.restaurant_payment_options(uuid) from public, anon;
grant execute on function public.restaurant_payment_options(uuid) to authenticated;

-- ---------------------------------------------------------------------------
-- Pesapal confirmation and reversal (service role only)
-- ---------------------------------------------------------------------------
-- Tells the restaurant's owners and managers, and the guest, about money that needs a person.
create or replace function public.notify_payment_problem(_payment_id uuid, _kind text, _title text, _body text)
returns void
language sql security definer set search_path = '' as $$
  insert into public.notifications (user_id, kind, title, body, data)
  select u.id, _kind, _title, _body,
         jsonb_build_object('expense_id', pay.expense_id, 'payment_id', pay.id)
  from public.payments pay
  join public.expenses e on e.id = pay.expense_id
  join public.profiles u on u.id = pay.payer_id
    or u.id in (select m.user_id from public.restaurant_members m
                where m.restaurant_id = e.restaurant_id and m.role in ('owner', 'manager'))
  where pay.id = _payment_id;
$$;
revoke all on function public.notify_payment_problem(uuid, text, text, text)
  from public, anon, authenticated;

-- Called after the Edge Function has read "Completed" from Pesapal's GetTransactionStatus.
-- Returns 'success', 'review' (money arrived but can't be applied; people are notified) or
-- 'unknown'. A failed or cancelled request that Pesapal later reports as paid still counts.
-- Safe to call again for the same payment.
create or replace function public.complete_pesapal_payment(
  _tracking_id text,
  _reference text,
  _value_cents bigint,
  _currency text,
  _confirmation_code text default null,
  _provider public.payment_provider default null
) returns text
language plpgsql security definer set search_path = '' as $$
declare
  _pay public.payments;
  _p public.expense_participants;
  _problem text;
begin
  select * into _pay from public.payments
  where pesapal_tracking_id = _tracking_id and pesapal_reference = _reference;
  if not found then return 'unknown'; end if;
  -- Same lock order as record_payment: expense, then share, then payment.
  perform 1 from public.expenses where id = _pay.expense_id for update;
  select * into _p from public.expense_participants where id = _pay.participant_id for update;
  select * into _pay from public.payments where id = _pay.id for update;

  if _pay.status = 'success' then return 'success'; end if;
  if _pay.reversed_at is not null then return 'unknown'; end if;
  if _pay.review_note is not null then return 'review'; end if;

  if _value_cents is distinct from _pay.amount_cents or upper(_currency) is distinct from _pay.currency then
    _problem := 'Pesapal received ' || coalesce(upper(_currency), '?') || ' '
      || coalesce(to_char(_value_cents / 100.0, 'FM999,999,990.00'), '?') || ', not the '
      || _pay.currency || ' ' || to_char(_pay.amount_cents / 100.0, 'FM999,999,990.00') || ' requested.';
  elsif _p.id is null then
    _problem := 'The share it was for no longer exists.';
  elsif _p.amount_due_cents - _p.amount_paid_cents < _pay.amount_cents then
    _problem := 'The share was already paid or has changed.';
  end if;
  if _problem is not null then
    update public.payments set
      status = 'failed',
      review_note = _problem,
      provider_ref = coalesce(nullif(trim(_confirmation_code), ''), _tracking_id),
      provider = coalesce(_provider, provider)
    where id = _pay.id;
    perform public.notify_payment_problem(_pay.id, 'payment_review', 'A payment needs checking',
      _problem || ' It was not added to the bill. The restaurant can refund it from Pesapal. Code: '
      || coalesce(nullif(trim(_confirmation_code), ''), _tracking_id));
    return 'review';
  end if;

  update public.payments set
    status = 'success',
    provider_ref = coalesce(nullif(trim(_confirmation_code), ''), _tracking_id),
    provider = coalesce(_provider, provider)
  where id = _pay.id;

  update public.expense_participants set
    amount_paid_cents = amount_paid_cents + _pay.amount_cents,
    status = case when amount_paid_cents + _pay.amount_cents >= amount_due_cents
                  then 'paid'::public.participant_status else status end
  where id = _p.id;

  perform public.refresh_expense_status(_pay.expense_id);
  return 'success';
end;
$$;
revoke all on function public.complete_pesapal_payment(text, text, bigint, text, text, public.payment_provider)
  from public, anon, authenticated;
grant execute on function public.complete_pesapal_payment(text, text, bigint, text, text, public.payment_provider)
  to service_role;

-- Called when Pesapal reports "Reversed": the money went back to the guest, so the share is owed again.
create or replace function public.reverse_pesapal_payment(_tracking_id text, _reference text)
returns boolean
language plpgsql security definer set search_path = '' as $$
declare _pay public.payments;
begin
  select * into _pay from public.payments
  where pesapal_tracking_id = _tracking_id and pesapal_reference = _reference;
  if not found then return false; end if;
  perform 1 from public.expenses where id = _pay.expense_id for update;
  perform 1 from public.expense_participants where id = _pay.participant_id for update;
  select * into _pay from public.payments where id = _pay.id for update;
  if _pay.reversed_at is not null then return true; end if;

  update public.payments set status = 'cancelled', reversed_at = now() where id = _pay.id;
  if _pay.status = 'success' then
    update public.expense_participants set
      amount_paid_cents = greatest(0, amount_paid_cents - _pay.amount_cents),
      status = case when status = 'paid' and amount_paid_cents - _pay.amount_cents < amount_due_cents
                    then 'pending'::public.participant_status else status end
    where id = _pay.participant_id;
    perform public.refresh_expense_status(_pay.expense_id);
    perform public.notify_payment_problem(_pay.id, 'payment_reversed', 'A payment was reversed',
      'Pesapal returned ' || _pay.currency || ' ' || to_char(_pay.amount_cents / 100.0, 'FM999,999,990.00')
      || ' to the guest, so that share is owed again.');
  end if;
  return true;
end;
$$;
revoke all on function public.reverse_pesapal_payment(text, text) from public, anon, authenticated;
grant execute on function public.reverse_pesapal_payment(text, text) to service_role;

-- ---------------------------------------------------------------------------
-- Recording a payment by hand
-- ---------------------------------------------------------------------------
-- Personal bills: unchanged (the creator or the person who owes records it).
-- Restaurant bills: guests can no longer mark themselves paid. Online payments are confirmed by
-- Pesapal; only the restaurant's owner or manager records cash taken at the counter.
create or replace function public.record_payment(
  _participant_id uuid,
  _provider public.payment_provider,
  _amount_cents bigint default null,
  _provider_ref text default null
) returns uuid
language plpgsql security definer set search_path = '' as $$
declare
  _uid uuid := auth.uid();
  _expense_id uuid;
  _p public.expense_participants%rowtype;
  _creator uuid;
  _restaurant_id uuid;
  _outstanding bigint;
  _amount bigint;
  _payment_id uuid;
begin
  select expense_id into _expense_id from public.expense_participants where id = _participant_id;
  if not found then raise exception 'Share not found'; end if;
  -- Keep payment writes in the same expense-before-participant lock order as item claims.
  perform 1 from public.expenses where id = _expense_id for update;
  if not found then raise exception 'Expense not found'; end if;
  select * into _p from public.expense_participants where id = _participant_id for update;
  if not found then raise exception 'Share not found'; end if;
  select creator_id, restaurant_id into _creator, _restaurant_id
  from public.expenses where id = _p.expense_id;

  if _uid is null then raise exception 'Sign in required' using errcode = '42501'; end if;
  if _restaurant_id is null then
    if _uid <> _creator and _uid is distinct from _p.user_id then
      raise exception 'You cannot record a payment for this share' using errcode = '42501';
    end if;
  else
    if _provider <> 'cash' then
      raise exception 'Online payments to a restaurant are confirmed by the payment provider';
    end if;
    if public.restaurant_role_for(_restaurant_id) is null
       or public.restaurant_role_for(_restaurant_id) not in ('owner', 'manager') then
      raise exception 'Only the restaurant''s owner or manager can mark a share as paid in cash'
        using errcode = '42501';
    end if;
  end if;

  _outstanding := _p.amount_due_cents - _p.amount_paid_cents;
  if _outstanding <= 0 then raise exception 'This share is already paid'; end if;
  _amount := coalesce(_amount_cents, _outstanding);
  if _amount <= 0 or _amount > _outstanding then
    raise exception 'Amount must be between 1 and %', _outstanding;
  end if;

  insert into public.payments (
    expense_id, participant_id, payer_id, amount_cents, currency, provider,
    provider_ref, idempotency_key, status
  )
  select _p.expense_id, _p.id, _p.user_id, _amount, e.currency, _provider,
         nullif(trim(_provider_ref), ''), gen_random_uuid()::text, 'success'
  from public.expenses e where e.id = _p.expense_id
  returning id into _payment_id;

  update public.expense_participants set
    amount_paid_cents = amount_paid_cents + _amount,
    status = case when amount_paid_cents + _amount >= amount_due_cents
                  then 'paid'::public.participant_status else status end
  where id = _p.id;

  perform public.refresh_expense_status(_p.expense_id);
  return _payment_id;
end;
$$;
revoke all on function public.record_payment(uuid, public.payment_provider, bigint, text) from public, anon;
grant execute on function public.record_payment(uuid, public.payment_provider, bigint, text) to authenticated;

-- ---------------------------------------------------------------------------
-- Who owes what on a restaurant bill, for the restaurant's own staff
-- ---------------------------------------------------------------------------
create or replace function public.restaurant_bill_shares(_expense_id uuid)
returns table (
  participant_id uuid,
  name text,
  amount_due_cents bigint,
  amount_paid_cents bigint,
  status text
)
language plpgsql stable security definer set search_path = '' as $$
declare _restaurant uuid;
begin
  select e.restaurant_id into _restaurant from public.expenses e where e.id = _expense_id;
  if _restaurant is null or not public.is_restaurant_member(_restaurant) then
    raise exception 'Bill not found' using errcode = '42501';
  end if;
  return query
  select p.id,
    coalesce(nullif(public.display_name(p.user_id), ''), p.guest_name, 'Guest'),
    p.amount_due_cents::bigint, p.amount_paid_cents::bigint, p.status::text
  from public.expense_participants p
  where p.expense_id = _expense_id
  order by p.created_at, p.id;
end;
$$;
revoke all on function public.restaurant_bill_shares(uuid) from public, anon;
grant execute on function public.restaurant_bill_shares(uuid) to authenticated;
