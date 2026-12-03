-- Payro Hospitality: M-Pesa (PayHero STK Push) for outlet bills.
-- Staff send an M-Pesa prompt to a guest's phone. The payment is stored as 'pending' and only the
-- PayHero callback (service role) can confirm or fail it. Nothing here marks money as received.
-- Additive: one column on outlets, three on bill_payments, new functions, and replacements of
-- record_bill_payment (refuses hand-entered M-Pesa) and void_bill (waits for live prompts).

-- PayHero channel (Till/Paybill registered to Payro's PayHero account) per outlet. Set by Payro
-- server-side after verifying the merchant. Members can read it; the authenticated update grant on
-- outlets does not include it, so staff cannot point collections at another merchant.
alter table public.outlets
  add column payhero_channel_id bigint check (payhero_channel_id is null or payhero_channel_id > 0);
comment on column public.outlets.payhero_channel_id is
  'PayHero payment channel ID. Set by Payro (service role) only after verifying the outlet''s Till/Paybill.';

alter table public.bill_payments
  add column payhero_external_reference text,
  add column payhero_checkout_request_id text,
  add column payer_phone text;
create unique index bill_payments_payhero_ref_uidx on public.bill_payments (payhero_external_reference)
  where payhero_external_reference is not null;
create unique index bill_payments_payhero_checkout_uidx on public.bill_payments (payhero_checkout_request_id)
  where payhero_checkout_request_id is not null;

-- A prompt counts as "live" for this long. After that a callback can still confirm it, but it no
-- longer blocks a new prompt or voiding the bill (guests sometimes ignore or miss the prompt).
create or replace function public.mpesa_prompt_window()
returns interval language sql immutable as $$ select interval '3 minutes' $$;

-- Staff ask for an M-Pesa prompt. Returns what the Edge Function needs to send the STK Push.
-- Replaying the same key returns the same payment (and `replay: true`) so a retry never double-sends.
create or replace function public.request_bill_mpesa(
  _bill uuid, _amount_cents bigint, _key text, _allocation uuid default null, _phone text default null
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  _b public.outlet_bills; _channel bigint; _p public.bill_payments; _out bigint; _live bigint; _ref text;
begin
  select * into _b from public.outlet_bills where id = _bill for update;
  if not found then raise exception 'unknown bill'; end if;
  if not public.has_outlet_role(_b.outlet_id, array['owner','manager','finance','staff']::public.org_role[]) then
    raise exception 'not allowed';
  end if;

  select * into _p from public.bill_payments where bill_id = _bill and idempotency_key = _key;
  if found then
    return jsonb_build_object('payment_id', _p.id, 'status', _p.status, 'amount_cents', _p.amount_cents,
      'external_reference', _p.payhero_external_reference, 'channel_id',
      (select payhero_channel_id from public.outlets where id = _b.outlet_id), 'replay', true);
  end if;

  if _b.status <> 'open' then raise exception 'bill is not open'; end if;
  select payhero_channel_id into _channel from public.outlets where id = _b.outlet_id;
  if _channel is null then raise exception 'M-Pesa is not set up for this outlet yet'; end if;
  if _b.currency <> 'KES' then raise exception 'M-Pesa prompts are only available for KES bills'; end if;
  if _amount_cents is null or _amount_cents <= 0 then raise exception 'enter an amount'; end if;
  if _amount_cents % 100 <> 0 then raise exception 'M-Pesa prompts take whole shillings'; end if;
  if _allocation is not null and not exists (select 1 from public.bill_allocations where id = _allocation and bill_id = _bill) then
    raise exception 'allocation does not belong to this bill';
  end if;
  if exists (select 1 from public.bill_payments where bill_id = _bill and method = 'mpesa' and status = 'pending'
             and allocation_id is not distinct from _allocation
             and created_at > now() - public.mpesa_prompt_window()) then
    raise exception 'an M-Pesa prompt is already waiting for this; wait for it to be confirmed or to expire';
  end if;

  -- Never ask for more than is still owed, counting prompts that are still live.
  select coalesce(sum(amount_cents), 0) into _live from public.bill_payments
    where bill_id = _bill and method = 'mpesa' and status = 'pending' and created_at > now() - public.mpesa_prompt_window();
  select outstanding_cents into _out from public.bill_settlement where bill_id = _bill;
  if _amount_cents > _out - _live then raise exception 'amount exceeds what is still owed (%)', greatest(_out - _live, 0); end if;
  if _allocation is not null then
    select s.outstanding_cents - coalesce((select sum(amount_cents) from public.bill_payments
             where allocation_id = _allocation and method = 'mpesa' and status = 'pending'
             and created_at > now() - public.mpesa_prompt_window()), 0)
      into _out from public.allocation_settlement s where s.allocation_id = _allocation;
    if _amount_cents > _out then raise exception 'amount exceeds what this person still owes (%)', greatest(_out, 0); end if;
  end if;

  _ref := 'PAYRO-HB-' || gen_random_uuid()::text;
  insert into public.bill_payments (bill_id, allocation_id, method, status, amount_cents, idempotency_key,
                                    payhero_external_reference, payer_phone)
    values (_bill, _allocation, 'mpesa', 'pending', _amount_cents, _key, _ref, nullif(trim(_phone), ''))
    returning * into _p;
  perform public.write_audit(public.outlet_org(_b.outlet_id), _b.outlet_id, 'mpesa_requested', 'bill_payment', _p.id,
    jsonb_build_object('amount_cents', _amount_cents));
  return jsonb_build_object('payment_id', _p.id, 'status', _p.status, 'amount_cents', _p.amount_cents,
    'external_reference', _ref, 'channel_id', _channel, 'replay', false);
end;
$$;

-- Service role only (PayHero callback). Returns true when the callback was applied or was already
-- applied (PayHero retries), false when the reference is unknown or the amount/receipt do not match.
-- A verified success can also confirm a prompt that was marked failed because PayHero's reply to the
-- request was lost: the money moved, so the record must say so.
create or replace function public.complete_bill_mpesa_payment(
  _external_reference text, _ok boolean, _amount_cents bigint default null, _receipt text default null,
  _checkout_request_id text default null
) returns boolean language plpgsql security definer set search_path = '' as $$
declare _p public.bill_payments; _o uuid;
begin
  select * into _p from public.bill_payments where payhero_external_reference = _external_reference for update;
  if not found then return false; end if;
  _o := public.bill_outlet(_p.bill_id);

  if not _ok then
    if _p.status = 'pending' then
      update public.bill_payments set status = 'failed',
        payhero_checkout_request_id = coalesce(nullif(trim(_checkout_request_id), ''), payhero_checkout_request_id)
        where id = _p.id;
      perform public.write_audit(public.outlet_org(_o), _o, 'mpesa_failed', 'bill_payment', _p.id, '{}'::jsonb);
    end if;
    return true;
  end if;

  if _p.status = 'confirmed' then return true; end if;
  if _amount_cents is distinct from _p.amount_cents or nullif(trim(_receipt), '') is null then return false; end if;

  update public.bill_payments set status = 'confirmed', confirmed_at = now(), provider_ref = trim(_receipt),
    payhero_checkout_request_id = coalesce(nullif(trim(_checkout_request_id), ''), payhero_checkout_request_id)
    where id = _p.id;
  perform public.write_audit(public.outlet_org(_o), _o, 'payment_confirmed', 'bill_payment', _p.id,
    jsonb_build_object('method', 'mpesa', 'amount_cents', _p.amount_cents, 'receipt', trim(_receipt)));
  perform public.refresh_bill_status(_p.bill_id);
  return true;
end;
$$;

-- Staff can no longer type in an M-Pesa payment: it could never be confirmed. They send a prompt instead.
create or replace function public.record_bill_payment(
  _bill uuid, _method public.bill_payment_method, _amount_cents bigint, _key text,
  _allocation uuid default null, _ref text default null
) returns uuid language plpgsql security definer set search_path = '' as $$
declare _b public.outlet_bills; _id uuid; _out bigint;
begin
  select * into _b from public.outlet_bills where id = _bill;
  if not found then raise exception 'unknown bill'; end if;
  if not public.has_outlet_role(_b.outlet_id, array['owner','manager','finance','staff']::public.org_role[]) then raise exception 'not allowed'; end if;
  select id into _id from public.bill_payments where bill_id = _bill and idempotency_key = _key;
  if found then return _id; end if;   -- replay: same request, same result
  if _method = 'mpesa' then raise exception 'M-Pesa payments are confirmed by M-Pesa; send an M-Pesa prompt instead'; end if;
  if _b.status <> 'open' then raise exception 'bill is not open'; end if;
  if _allocation is not null and not exists (select 1 from public.bill_allocations where id = _allocation and bill_id = _bill) then
    raise exception 'allocation does not belong to this bill';
  end if;
  select outstanding_cents into _out from public.bill_settlement where bill_id = _bill;
  if _amount_cents > _out then raise exception 'payment exceeds the outstanding amount (%)', _out; end if;
  insert into public.bill_payments (bill_id, allocation_id, method, status, amount_cents, provider_ref, idempotency_key, confirmed_at)
    values (_bill, _allocation, _method, 'confirmed', _amount_cents, _ref, _key, now())
    returning id into _id;
  perform public.write_audit(public.outlet_org(_b.outlet_id), _b.outlet_id, 'payment_confirmed', 'bill_payment', _id,
    jsonb_build_object('method', _method, 'amount_cents', _amount_cents));
  perform public.refresh_bill_status(_bill);
  return _id;
end;
$$;

-- Do not void a bill while a guest may be approving an M-Pesa prompt for it.
create or replace function public.void_bill(_bill uuid)
returns void language plpgsql security definer set search_path = '' as $$
declare _o uuid := public.bill_outlet(_bill);
begin
  if _o is null or not public.has_outlet_role(_o, array['owner','manager']::public.org_role[]) then raise exception 'not allowed'; end if;
  if exists (select 1 from public.bill_settlement where bill_id = _bill and paid_cents > 0) then
    raise exception 'refund payments before voiding';
  end if;
  if exists (select 1 from public.bill_payments where bill_id = _bill and method = 'mpesa' and status = 'pending'
             and created_at > now() - public.mpesa_prompt_window()) then
    raise exception 'an M-Pesa prompt is still waiting; try again in a few minutes';
  end if;
  update public.outlet_bills set status = 'void' where id = _bill;
  perform public.write_audit(public.outlet_org(_o), _o, 'void', 'outlet_bill', _bill, '{}'::jsonb);
end;
$$;

revoke all on function public.request_bill_mpesa(uuid, bigint, text, uuid, text) from public, anon;
grant execute on function public.request_bill_mpesa(uuid, bigint, text, uuid, text) to authenticated;
revoke all on function public.complete_bill_mpesa_payment(text, boolean, bigint, text, text) from public, anon, authenticated;
grant execute on function public.complete_bill_mpesa_payment(text, boolean, bigint, text, text) to service_role;
revoke all on function public.record_bill_payment(uuid, public.bill_payment_method, bigint, text, uuid, text) from public, anon;
grant execute on function public.record_bill_payment(uuid, public.bill_payment_method, bigint, text, uuid, text) to authenticated;
revoke all on function public.void_bill(uuid) from public, anon;
grant execute on function public.void_bill(uuid) to authenticated;
