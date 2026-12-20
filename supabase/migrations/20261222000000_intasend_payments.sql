-- Online payments for restaurant bills through IntaSend:
--   KES bills: M-Pesa (STK push) and card (IntaSend checkout).
--   UGX bills: MTN MoMo and Airtel Money (IntaSend mobile money push).
--   Any currency: cash at the counter, which the restaurant marks as paid.
-- Money goes to the restaurant's own IntaSend wallet, which only Payro links (intasend_wallet_id).
-- A payment counts only once IntaSend confirms it: the Edge Functions re-check every webhook with
-- IntaSend's status API before calling complete_intasend_payment (service role only).
-- IntaSend keys live in Edge Function secrets, never in the database.

-- ---------------------------------------------------------------------------
-- Restaurants: linked wallet and the methods they accept
-- ---------------------------------------------------------------------------
alter table public.restaurants add column if not exists intasend_wallet_id text;
comment on column public.restaurants.intasend_wallet_id is
  'IntaSend wallet that receives this restaurant''s online payments. Set by Payro only.';

-- Owners and managers edit their profile, but never the wallet, status or currency directly
-- (currency goes through set_restaurant_currency; status through Payro's approval).
revoke update on public.restaurants from authenticated;
grant update (name, category, location, phone, logo_url, address, accepted_payment_methods)
  on public.restaurants to authenticated;

do $$ begin
  alter table public.restaurants
    add constraint restaurants_accepted_payment_methods_check
    check (accepted_payment_methods <@ array['mpesa', 'card', 'mtn', 'airtel', 'cash']::text[]);
exception when duplicate_object then null;
end $$;

-- ---------------------------------------------------------------------------
-- Payments: IntaSend references
-- ---------------------------------------------------------------------------
alter table public.payments
  add column if not exists intasend_api_ref text,
  add column if not exists intasend_invoice_id text,
  add column if not exists intasend_checkout_id text,
  add column if not exists intasend_checkout_signature text;

create unique index if not exists payments_intasend_api_ref_uidx
  on public.payments (intasend_api_ref) where intasend_api_ref is not null;
create unique index if not exists payments_intasend_invoice_id_uidx
  on public.payments (intasend_invoice_id) where intasend_invoice_id is not null;
create unique index if not exists payments_one_pending_intasend_per_participant_uidx
  on public.payments (participant_id) where status = 'pending' and intasend_api_ref is not null;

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
-- Methods are those the restaurant accepts (all, if it chose none for this currency) that fit
-- the bill's currency.
-- Online methods also need a linked wallet; cash is always possible.
create or replace function public.restaurant_payment_options(_participant_id uuid)
returns table (restaurant_name text, currency text, methods text[], online boolean)
language plpgsql stable security definer set search_path = '' as $$
declare
  _p public.expense_participants;
  _e public.expenses;
  _r public.restaurants;
  _fits text[];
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

  _fits := case _e.currency
    when 'KES' then array['mpesa', 'card']
    when 'UGX' then array['mtn', 'airtel']
    else array[]::text[]
  end;
  if _r.status <> 'approved' or nullif(trim(_r.intasend_wallet_id), '') is null then
    _fits := array[]::text[];
  end if;
  _accepted := coalesce(_r.accepted_payment_methods, '{}');

  restaurant_name := _r.name;
  currency := _e.currency;
  methods := array(
    select m from unnest(_fits || array['cash']) m
    -- A restaurant that hasn't chosen methods for this currency yet gets them all.
    where not (_accepted && (_fits || array['cash'])) or m = any(_accepted)
  );
  -- A restaurant that ticked only online methods still takes cash at the counter.
  if cardinality(methods) = 0 then methods := array['cash']; end if;
  online := methods && array['mpesa', 'card', 'mtn', 'airtel'];
  return next;
end;
$$;
revoke all on function public.restaurant_payment_options(uuid) from public, anon;
grant execute on function public.restaurant_payment_options(uuid) to authenticated;

-- ---------------------------------------------------------------------------
-- IntaSend confirmation (service role only)
-- ---------------------------------------------------------------------------
-- Called after the Edge Function has fetched the invoice from IntaSend's status API.
-- Amount and currency must match the request exactly. Safe to call again for the same payment.
create or replace function public.complete_intasend_payment(
  _api_ref text,
  _invoice_id text,
  _value_cents bigint,
  _currency text,
  _provider_ref text default null,
  _provider public.payment_provider default null
) returns boolean
language plpgsql security definer set search_path = '' as $$
declare
  _pay public.payments;
  _p public.expense_participants;
begin
  select * into _pay from public.payments where intasend_api_ref = _api_ref;
  if not found then return false; end if;
  -- Same lock order as record_payment: expense, then share, then payment.
  perform 1 from public.expenses where id = _pay.expense_id for update;
  select * into _p from public.expense_participants where id = _pay.participant_id for update;
  select * into _pay from public.payments where id = _pay.id for update;

  if _pay.status = 'success' then return true; end if;
  if _pay.status <> 'pending'
     or _value_cents is distinct from _pay.amount_cents
     or upper(_currency) is distinct from _pay.currency
     or nullif(trim(_invoice_id), '') is null then
    return false;
  end if;
  if _p.id is null or _p.amount_due_cents - _p.amount_paid_cents < _pay.amount_cents then
    return false;
  end if;

  update public.payments set
    status = 'success',
    intasend_invoice_id = trim(_invoice_id),
    provider_ref = coalesce(nullif(trim(_provider_ref), ''), trim(_invoice_id)),
    provider = coalesce(_provider, provider)
  where id = _pay.id;

  update public.expense_participants set
    amount_paid_cents = amount_paid_cents + _pay.amount_cents,
    status = case when amount_paid_cents + _pay.amount_cents >= amount_due_cents
                  then 'paid'::public.participant_status else status end
  where id = _p.id;

  perform public.refresh_expense_status(_pay.expense_id);
  return true;
end;
$$;
revoke all on function public.complete_intasend_payment(text, text, bigint, text, text, public.payment_provider)
  from public, anon, authenticated;
grant execute on function public.complete_intasend_payment(text, text, bigint, text, text, public.payment_provider)
  to service_role;

-- ---------------------------------------------------------------------------
-- Recording a payment by hand
-- ---------------------------------------------------------------------------
-- Personal bills: unchanged (the creator or the person who owes records it).
-- Restaurant bills: guests can no longer mark themselves paid. Online payments are confirmed by
-- IntaSend; only the restaurant's owner or manager records cash taken at the counter.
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
