-- Payro Hospitality, phase 2: guests, sessions, bills, allocations, payments.
-- Rules: a bill is the amount owed; allocations say how it is shared; payments are actual settlement.
-- Creating or changing an allocation never marks anything paid. Money is integer cents.
-- M-Pesa payments can only be confirmed by the service role (callback); staff can record cash/other.

create type public.session_status as enum ('open', 'closed');
create type public.bill_status as enum ('open', 'settled', 'void');
create type public.alloc_basis as enum ('equal', 'items', 'custom');
create type public.bill_payment_method as enum ('cash', 'card', 'mpesa', 'other');
create type public.bill_payment_status as enum ('pending', 'confirmed', 'failed');

-- ---------------------------------------------------------------------------
-- Guests and groups (per organisation)
-- ---------------------------------------------------------------------------
create table public.guests (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organisations (id) on delete cascade,
  full_name text not null check (length(trim(full_name)) > 0),
  phone text,
  email text,
  notes text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index guests_org_phone_idx on public.guests (org_id, phone) where phone is not null;
create index guests_org_name_idx on public.guests (org_id, lower(full_name));
create trigger guests_updated_at before update on public.guests for each row execute function public.set_updated_at();

create table public.guest_groups (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organisations (id) on delete cascade,
  name text not null check (length(trim(name)) > 0),
  created_at timestamptz not null default now()
);
create table public.guest_group_members (
  group_id uuid not null references public.guest_groups (id) on delete cascade,
  guest_id uuid not null references public.guests (id) on delete cascade,
  primary key (group_id, guest_id)
);

-- ---------------------------------------------------------------------------
-- Table sessions (a visit) and the people at them
-- ---------------------------------------------------------------------------
create table public.guest_sessions (
  id uuid primary key default gen_random_uuid(),
  outlet_id uuid not null references public.outlets (id) on delete cascade,
  table_label text,
  guest_group_id uuid references public.guest_groups (id) on delete set null,
  status public.session_status not null default 'open',
  join_token text not null unique default translate(encode(extensions.gen_random_bytes(18), 'base64'), '+/', '-_'),
  opened_by uuid default auth.uid() references auth.users (id) on delete set null,
  opened_at timestamptz not null default now(),
  closed_at timestamptz
);
create index guest_sessions_outlet_idx on public.guest_sessions (outlet_id, opened_at desc);

create table public.session_guests (
  id uuid primary key default gen_random_uuid(),
  session_id uuid not null references public.guest_sessions (id) on delete cascade,
  guest_id uuid references public.guests (id) on delete set null,
  display_name text not null check (length(trim(display_name)) > 0),
  phone text,
  joined_via text not null default 'staff' check (joined_via in ('staff', 'qr')),
  joined_at timestamptz not null default now()
);
create index session_guests_session_idx on public.session_guests (session_id);

-- ---------------------------------------------------------------------------
-- Bills
-- ---------------------------------------------------------------------------
create table public.outlet_bills (
  id uuid primary key default gen_random_uuid(),
  outlet_id uuid not null references public.outlets (id) on delete cascade,
  session_id uuid not null references public.guest_sessions (id) on delete cascade,
  status public.bill_status not null default 'open',
  currency text not null default 'KES',
  subtotal_cents bigint not null default 0 check (subtotal_cents >= 0),
  discount_cents bigint not null default 0 check (discount_cents >= 0),
  service_cents bigint not null default 0 check (service_cents >= 0),
  tax_cents bigint not null default 0 check (tax_cents >= 0),
  tip_cents bigint not null default 0 check (tip_cents >= 0),
  total_cents bigint not null default 0 check (total_cents >= 0),
  created_by uuid default auth.uid() references auth.users (id) on delete set null,
  created_at timestamptz not null default now(),
  check (discount_cents <= subtotal_cents)
);
create index outlet_bills_session_idx on public.outlet_bills (session_id);
create index outlet_bills_outlet_idx on public.outlet_bills (outlet_id, created_at desc);

create table public.bill_lines (
  id uuid primary key default gen_random_uuid(),
  bill_id uuid not null references public.outlet_bills (id) on delete cascade,
  name text not null check (length(trim(name)) > 0),
  qty integer not null default 1 check (qty > 0),
  unit_price_cents bigint not null check (unit_price_cents >= 0),
  line_total_cents bigint generated always as (qty::bigint * unit_price_cents) stored,
  -- Optional link to a menu item (phase 4) so sales can drive theoretical consumption.
  menu_item_id uuid
);
create index bill_lines_bill_idx on public.bill_lines (bill_id);

-- Which guests say they had which line (weight 1 each = shared equally between claimers).
create table public.bill_line_claims (
  line_id uuid not null references public.bill_lines (id) on delete cascade,
  session_guest_id uuid not null references public.session_guests (id) on delete cascade,
  weight integer not null default 1 check (weight > 0),
  primary key (line_id, session_guest_id)
);

-- How the bill is shared. Never implies payment.
create table public.bill_allocations (
  id uuid primary key default gen_random_uuid(),
  bill_id uuid not null references public.outlet_bills (id) on delete cascade,
  session_guest_id uuid not null references public.session_guests (id) on delete cascade,
  basis public.alloc_basis not null,
  amount_cents bigint not null check (amount_cents >= 0),
  created_at timestamptz not null default now(),
  unique (bill_id, session_guest_id)
);

-- Actual settlement.
create table public.bill_payments (
  id uuid primary key default gen_random_uuid(),
  bill_id uuid not null references public.outlet_bills (id) on delete cascade,
  allocation_id uuid references public.bill_allocations (id) on delete set null,
  method public.bill_payment_method not null,
  status public.bill_payment_status not null default 'pending',
  amount_cents bigint not null check (amount_cents > 0),
  provider_ref text,
  idempotency_key text not null check (length(idempotency_key) between 8 and 200),
  recorded_by uuid default auth.uid() references auth.users (id) on delete set null,
  created_at timestamptz not null default now(),
  confirmed_at timestamptz,
  unique (bill_id, idempotency_key)
);
create index bill_payments_bill_idx on public.bill_payments (bill_id);

create table public.bill_refunds (
  id uuid primary key default gen_random_uuid(),
  payment_id uuid not null references public.bill_payments (id) on delete cascade,
  amount_cents bigint not null check (amount_cents > 0),
  reason text,
  created_by uuid default auth.uid() references auth.users (id) on delete set null,
  created_at timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- Split arithmetic: distribute `_total` across `_weights` with no cents lost (largest remainder).
-- ---------------------------------------------------------------------------
create or replace function public.split_cents(_total bigint, _weights numeric[])
returns bigint[] language plpgsql immutable as $$
declare
  _n integer := coalesce(array_length(_weights, 1), 0);
  _sum numeric; _out bigint[]; _rem numeric[]; _left bigint; _i integer; _best integer;
begin
  if _n = 0 then raise exception 'no one to split between'; end if;
  select coalesce(sum(w), 0) into _sum from unnest(_weights) w;
  if _sum <= 0 then raise exception 'weights must be positive'; end if;
  _out := array_fill(0::bigint, array[_n]);
  _rem := array_fill(0::numeric, array[_n]);
  for _i in 1.._n loop
    _out[_i] := floor(_total * _weights[_i] / _sum)::bigint;
    _rem[_i] := (_total * _weights[_i] / _sum) - _out[_i];
  end loop;
  select _total - sum(x) into _left from unnest(_out) x;
  while _left > 0 loop
    _best := 1;
    for _i in 2.._n loop if _rem[_i] > _rem[_best] then _best := _i; end if; end loop;
    _out[_best] := _out[_best] + 1; _rem[_best] := -1; _left := _left - 1;
  end loop;
  return _out;
end;
$$;

-- ---------------------------------------------------------------------------
-- Derived settlement status (never stored, so it cannot be faked)
-- ---------------------------------------------------------------------------
create or replace view public.bill_settlement with (security_invoker = true) as
select
  b.id as bill_id, b.total_cents,
  coalesce(p.paid, 0) - coalesce(r.refunded, 0) as paid_cents,
  b.total_cents - (coalesce(p.paid, 0) - coalesce(r.refunded, 0)) as outstanding_cents
from public.outlet_bills b
left join (select bill_id, sum(amount_cents) paid from public.bill_payments where status = 'confirmed' group by bill_id) p on p.bill_id = b.id
left join (select bp.bill_id, sum(rf.amount_cents) refunded from public.bill_refunds rf
           join public.bill_payments bp on bp.id = rf.payment_id group by bp.bill_id) r on r.bill_id = b.id;

create or replace view public.allocation_settlement with (security_invoker = true) as
select
  a.id as allocation_id, a.bill_id, a.session_guest_id, a.amount_cents,
  coalesce(p.paid, 0) - coalesce(r.refunded, 0) as paid_cents,
  a.amount_cents - (coalesce(p.paid, 0) - coalesce(r.refunded, 0)) as outstanding_cents
from public.bill_allocations a
left join (select allocation_id, sum(amount_cents) paid from public.bill_payments
           where status = 'confirmed' and allocation_id is not null group by allocation_id) p on p.allocation_id = a.id
left join (select bp.allocation_id, sum(rf.amount_cents) refunded from public.bill_refunds rf
           join public.bill_payments bp on bp.id = rf.payment_id where bp.allocation_id is not null group by bp.allocation_id) r on r.allocation_id = a.id;

-- ---------------------------------------------------------------------------
-- Helpers
-- ---------------------------------------------------------------------------
create or replace function public.bill_outlet(_bill uuid)
returns uuid language sql stable security definer set search_path = '' as $$
  select outlet_id from public.outlet_bills where id = _bill;
$$;
revoke all on function public.bill_outlet(uuid) from public, anon;
grant execute on function public.bill_outlet(uuid) to authenticated;

create or replace function public.session_outlet(_session uuid)
returns uuid language sql stable security definer set search_path = '' as $$
  select outlet_id from public.guest_sessions where id = _session;
$$;
revoke all on function public.session_outlet(uuid) from public, anon;
grant execute on function public.session_outlet(uuid) to authenticated;

-- ---------------------------------------------------------------------------
-- RLS (reads by outlet members; writes only through RPCs below)
-- ---------------------------------------------------------------------------
alter table public.guests enable row level security;
alter table public.guest_groups enable row level security;
alter table public.guest_group_members enable row level security;
alter table public.guest_sessions enable row level security;
alter table public.session_guests enable row level security;
alter table public.outlet_bills enable row level security;
alter table public.bill_lines enable row level security;
alter table public.bill_line_claims enable row level security;
alter table public.bill_allocations enable row level security;
alter table public.bill_payments enable row level security;
alter table public.bill_refunds enable row level security;

create policy "members read guests" on public.guests for select to authenticated using (public.is_org_member(org_id));
create policy "staff write guests" on public.guests for all to authenticated
  using (public.has_org_role(org_id, array['owner','manager','staff']::public.org_role[]))
  with check (public.has_org_role(org_id, array['owner','manager','staff']::public.org_role[]));
create policy "members read guest groups" on public.guest_groups for select to authenticated using (public.is_org_member(org_id));
create policy "staff write guest groups" on public.guest_groups for all to authenticated
  using (public.has_org_role(org_id, array['owner','manager','staff']::public.org_role[]))
  with check (public.has_org_role(org_id, array['owner','manager','staff']::public.org_role[]));
create policy "members read group members" on public.guest_group_members for select to authenticated
  using (exists (select 1 from public.guest_groups g where g.id = group_id and public.is_org_member(g.org_id)));
create policy "staff write group members" on public.guest_group_members for all to authenticated
  using (exists (select 1 from public.guest_groups g where g.id = group_id
                 and public.has_org_role(g.org_id, array['owner','manager','staff']::public.org_role[])))
  with check (exists (select 1 from public.guest_groups g join public.guests x on x.org_id = g.org_id
                      where g.id = group_id and x.id = guest_id
                      and public.has_org_role(g.org_id, array['owner','manager','staff']::public.org_role[])));

create policy "members read sessions" on public.guest_sessions for select to authenticated using (public.has_outlet_role(outlet_id));
create policy "members read session guests" on public.session_guests for select to authenticated
  using (public.has_outlet_role(public.session_outlet(session_id)));
create policy "members read bills" on public.outlet_bills for select to authenticated using (public.has_outlet_role(outlet_id));
create policy "members read bill lines" on public.bill_lines for select to authenticated
  using (public.has_outlet_role(public.bill_outlet(bill_id)));
create policy "members read claims" on public.bill_line_claims for select to authenticated
  using (exists (select 1 from public.bill_lines l where l.id = line_id and public.has_outlet_role(public.bill_outlet(l.bill_id))));
create policy "members read allocations" on public.bill_allocations for select to authenticated
  using (public.has_outlet_role(public.bill_outlet(bill_id)));
create policy "finance read payments" on public.bill_payments for select to authenticated
  using (public.has_outlet_role(public.bill_outlet(bill_id), array['owner','manager','finance','staff']::public.org_role[]));
create policy "finance read refunds" on public.bill_refunds for select to authenticated
  using (exists (select 1 from public.bill_payments p where p.id = payment_id
                 and public.has_outlet_role(public.bill_outlet(p.bill_id), array['owner','manager','finance','staff']::public.org_role[])));

grant select on public.guests, public.guest_groups, public.guest_group_members, public.guest_sessions,
  public.session_guests, public.outlet_bills, public.bill_lines, public.bill_line_claims,
  public.bill_allocations, public.bill_payments, public.bill_refunds,
  public.bill_settlement, public.allocation_settlement to authenticated;
grant insert, update, delete on public.guests, public.guest_groups, public.guest_group_members to authenticated;

-- ---------------------------------------------------------------------------
-- RPCs (staff)
-- ---------------------------------------------------------------------------
create or replace function public.open_guest_session(_outlet uuid, _table text default null, _group uuid default null)
returns uuid language plpgsql security definer set search_path = '' as $$
declare _id uuid;
begin
  if not public.has_outlet_role(_outlet, array['owner','manager','staff']::public.org_role[]) then raise exception 'not allowed'; end if;
  insert into public.guest_sessions (outlet_id, table_label, guest_group_id) values (_outlet, nullif(trim(_table), ''), _group)
    returning id into _id;
  perform public.write_audit(public.outlet_org(_outlet), _outlet, 'open', 'guest_session', _id, '{}'::jsonb);
  return _id;
end;
$$;

create or replace function public.add_session_guest(_session uuid, _name text, _phone text default null, _guest uuid default null)
returns uuid language plpgsql security definer set search_path = '' as $$
declare _o uuid := public.session_outlet(_session); _id uuid;
begin
  if _o is null or not public.has_outlet_role(_o, array['owner','manager','staff']::public.org_role[]) then raise exception 'not allowed'; end if;
  insert into public.session_guests (session_id, guest_id, display_name, phone, joined_via)
    values (_session, _guest, trim(_name), nullif(trim(_phone), ''), 'staff') returning id into _id;
  return _id;
end;
$$;

create or replace function public.close_guest_session(_session uuid)
returns void language plpgsql security definer set search_path = '' as $$
declare _o uuid := public.session_outlet(_session);
begin
  if _o is null or not public.has_outlet_role(_o, array['owner','manager','staff']::public.org_role[]) then raise exception 'not allowed'; end if;
  update public.guest_sessions set status = 'closed', closed_at = now() where id = _session and status = 'open';
end;
$$;

-- Create a bill with its lines. `_lines` = [{"name":..., "qty":..., "unit_price_cents":...}].
create or replace function public.create_outlet_bill(
  _session uuid, _lines jsonb, _discount_cents bigint default 0, _service_cents bigint default 0,
  _tax_cents bigint default 0, _tip_cents bigint default 0
) returns uuid language plpgsql security definer set search_path = '' as $$
declare _o uuid := public.session_outlet(_session); _id uuid; _sub bigint;
begin
  if _o is null or not public.has_outlet_role(_o, array['owner','manager','staff']::public.org_role[]) then raise exception 'not allowed'; end if;
  if jsonb_typeof(_lines) <> 'array' or jsonb_array_length(_lines) = 0 then raise exception 'a bill needs at least one line'; end if;
  insert into public.outlet_bills (outlet_id, session_id) values (_o, _session) returning id into _id;
  insert into public.bill_lines (bill_id, name, qty, unit_price_cents)
    select _id, l->>'name', coalesce((l->>'qty')::int, 1), (l->>'unit_price_cents')::bigint from jsonb_array_elements(_lines) l;
  select sum(line_total_cents) into _sub from public.bill_lines where bill_id = _id;
  update public.outlet_bills set subtotal_cents = _sub, discount_cents = _discount_cents, service_cents = _service_cents,
    tax_cents = _tax_cents, tip_cents = _tip_cents,
    total_cents = _sub - _discount_cents + _service_cents + _tax_cents + _tip_cents where id = _id;
  perform public.write_audit(public.outlet_org(_o), _o, 'create', 'outlet_bill', _id, jsonb_build_object('subtotal', _sub));
  return _id;
end;
$$;

-- Allocate a bill. Mode 'equal' | 'items' | 'custom'. `_custom` = [{"session_guest_id":..., "amount_cents":...}] (custom only,
-- must sum to the bill total). Replaces earlier allocations only while no confirmed payment exists. Never marks anything paid.
create or replace function public.allocate_bill(_bill uuid, _mode public.alloc_basis, _custom jsonb default null)
returns void language plpgsql security definer set search_path = '' as $$
declare
  _b public.outlet_bills; _o uuid; _ids uuid[]; _w numeric[]; _amts bigint[]; _i integer; _sum bigint;
begin
  select * into _b from public.outlet_bills where id = _bill;
  if not found then raise exception 'unknown bill'; end if;
  _o := _b.outlet_id;
  if not public.has_outlet_role(_o, array['owner','manager','staff']::public.org_role[]) then raise exception 'not allowed'; end if;
  if _b.status <> 'open' then raise exception 'bill is not open'; end if;
  if exists (select 1 from public.bill_payments where bill_id = _bill and status = 'confirmed') then
    raise exception 'cannot change allocations after a payment was confirmed';
  end if;
  if _mode in ('equal', 'items') and not exists (select 1 from public.session_guests where session_id = _b.session_id) then
    raise exception 'no guests on this session';
  end if;

  if _mode = 'equal' then
    select array_agg(id order by joined_at, id), array_agg(1::numeric order by joined_at, id)
      into _ids, _w from public.session_guests where session_id = _b.session_id;
    _amts := public.split_cents(_b.total_cents, _w);

  elsif _mode = 'items' then
    -- Base share per guest from claimed lines (a line is shared by weight among its claimers),
    -- then the whole bill total (discount, service, tax, tip included) is spread in proportion.
    if exists (select 1 from public.bill_lines l where l.bill_id = _bill
               and not exists (select 1 from public.bill_line_claims c where c.line_id = l.id)) then
      raise exception 'every line must be claimed by at least one guest';
    end if;
    select array_agg(g.id order by g.joined_at, g.id),
           array_agg(coalesce(base.v, 0)::numeric order by g.joined_at, g.id)
      into _ids, _w
      from public.session_guests g
      left join (
        select c.session_guest_id, sum(l.line_total_cents::numeric * c.weight / t.tw) v
        from public.bill_line_claims c
        join public.bill_lines l on l.id = c.line_id and l.bill_id = _bill
        join (select line_id, sum(weight) tw from public.bill_line_claims group by line_id) t on t.line_id = c.line_id
        group by c.session_guest_id
      ) base on base.session_guest_id = g.id
      where g.session_id = _b.session_id;
    -- Only guests who claimed something take part.
    select array_agg(i), array_agg(w) into _ids, _w
      from (select unnest(_ids) i, unnest(_w) w) s where w > 0;
    _amts := public.split_cents(_b.total_cents, _w);

  else
    if _custom is null or jsonb_typeof(_custom) <> 'array' or jsonb_array_length(_custom) = 0 then
      raise exception 'custom allocation needs amounts';
    end if;
    select array_agg((x->>'session_guest_id')::uuid), array_agg((x->>'amount_cents')::bigint)
      into _ids, _amts from jsonb_array_elements(_custom) x;
    select sum(a) into _sum from unnest(_amts) a;
    if _sum <> _b.total_cents then
      raise exception 'custom amounts (%) must add up to the bill total (%)', _sum, _b.total_cents;
    end if;
    if exists (select 1 from unnest(_ids) i where not exists
               (select 1 from public.session_guests g where g.id = i and g.session_id = _b.session_id)) then
      raise exception 'allocation includes someone who is not on this session';
    end if;
  end if;

  delete from public.bill_allocations where bill_id = _bill;
  for _i in 1..array_length(_ids, 1) loop
    insert into public.bill_allocations (bill_id, session_guest_id, basis, amount_cents)
      values (_bill, _ids[_i], _mode, _amts[_i]);
  end loop;
  perform public.write_audit(public.outlet_org(_o), _o, 'allocate', 'outlet_bill', _bill, jsonb_build_object('mode', _mode));
end;
$$;

-- Record a payment taken by staff. Cash/card/other are confirmed on entry (staff attest they received it).
-- M-Pesa cannot be confirmed here: it is stored as 'pending' until the payment callback (service role) confirms it.
create or replace function public.record_bill_payment(
  _bill uuid, _method public.bill_payment_method, _amount_cents bigint, _key text,
  _allocation uuid default null, _ref text default null
) returns uuid language plpgsql security definer set search_path = '' as $$
declare _b public.outlet_bills; _id uuid; _status public.bill_payment_status; _out bigint;
begin
  select * into _b from public.outlet_bills where id = _bill;
  if not found then raise exception 'unknown bill'; end if;
  if not public.has_outlet_role(_b.outlet_id, array['owner','manager','finance','staff']::public.org_role[]) then raise exception 'not allowed'; end if;
  if _b.status <> 'open' then raise exception 'bill is not open'; end if;
  if _allocation is not null and not exists (select 1 from public.bill_allocations where id = _allocation and bill_id = _bill) then
    raise exception 'allocation does not belong to this bill';
  end if;
  select id into _id from public.bill_payments where bill_id = _bill and idempotency_key = _key;
  if found then return _id; end if;   -- replay: same request, same result
  _status := case when _method = 'mpesa' then 'pending' else 'confirmed' end;
  if _status = 'confirmed' then
    select outstanding_cents into _out from public.bill_settlement where bill_id = _bill;
    if _amount_cents > _out then raise exception 'payment exceeds the outstanding amount (%)', _out; end if;
  end if;
  insert into public.bill_payments (bill_id, allocation_id, method, status, amount_cents, provider_ref, idempotency_key, confirmed_at)
    values (_bill, _allocation, _method, _status, _amount_cents, _ref, _key, case when _status = 'confirmed' then now() end)
    returning id into _id;
  perform public.write_audit(public.outlet_org(_b.outlet_id), _b.outlet_id, 'payment_' || _status::text, 'bill_payment', _id,
    jsonb_build_object('method', _method, 'amount_cents', _amount_cents));
  perform public.refresh_bill_status(_bill);
  return _id;
end;
$$;

-- Service-role only: the M-Pesa/PayHero callback confirms or fails a pending payment.
create or replace function public.confirm_bill_payment(_payment uuid, _ok boolean, _ref text default null)
returns void language plpgsql security definer set search_path = '' as $$
declare _p public.bill_payments;
begin
  if auth.role() is distinct from 'service_role' then raise exception 'not allowed'; end if;
  select * into _p from public.bill_payments where id = _payment and status = 'pending';
  if not found then return; end if;
  update public.bill_payments set status = case when _ok then 'confirmed' else 'failed' end::public.bill_payment_status,
    confirmed_at = case when _ok then now() end, provider_ref = coalesce(_ref, provider_ref) where id = _payment;
  perform public.refresh_bill_status(_p.bill_id);
end;
$$;

create or replace function public.refund_bill_payment(_payment uuid, _amount_cents bigint, _reason text default null)
returns uuid language plpgsql security definer set search_path = '' as $$
declare _p public.bill_payments; _o uuid; _id uuid; _already bigint;
begin
  select * into _p from public.bill_payments where id = _payment and status = 'confirmed';
  if not found then raise exception 'only a confirmed payment can be refunded'; end if;
  _o := public.bill_outlet(_p.bill_id);
  if not public.has_outlet_role(_o, array['owner','manager','finance']::public.org_role[]) then raise exception 'not allowed'; end if;
  select coalesce(sum(amount_cents), 0) into _already from public.bill_refunds where payment_id = _payment;
  if _already + _amount_cents > _p.amount_cents then raise exception 'refund exceeds the payment'; end if;
  insert into public.bill_refunds (payment_id, amount_cents, reason) values (_payment, _amount_cents, _reason) returning id into _id;
  perform public.write_audit(public.outlet_org(_o), _o, 'refund', 'bill_payment', _payment, jsonb_build_object('amount_cents', _amount_cents));
  perform public.refresh_bill_status(_p.bill_id);
  return _id;
end;
$$;

-- Settled only when confirmed payments (net of refunds) cover the total. Reopens if a refund breaks that.
create or replace function public.refresh_bill_status(_bill uuid)
returns void language plpgsql security definer set search_path = '' as $$
declare _s record;
begin
  select * into _s from public.bill_settlement where bill_id = _bill;
  update public.outlet_bills set status = case when _s.outstanding_cents <= 0 and total_cents > 0 then 'settled' else 'open' end::public.bill_status
    where id = _bill and status <> 'void';
end;
$$;
revoke all on function public.refresh_bill_status(uuid) from public, anon, authenticated;

create or replace function public.void_bill(_bill uuid)
returns void language plpgsql security definer set search_path = '' as $$
declare _o uuid := public.bill_outlet(_bill);
begin
  if _o is null or not public.has_outlet_role(_o, array['owner','manager']::public.org_role[]) then raise exception 'not allowed'; end if;
  if exists (select 1 from public.bill_settlement where bill_id = _bill and paid_cents > 0) then
    raise exception 'refund payments before voiding';
  end if;
  update public.outlet_bills set status = 'void' where id = _bill;
  perform public.write_audit(public.outlet_org(_o), _o, 'void', 'outlet_bill', _bill, '{}'::jsonb);
end;
$$;

-- ---------------------------------------------------------------------------
-- RPCs (guest QR page, no account needed). The join token is the credential.
-- ---------------------------------------------------------------------------
create or replace function public.guest_session_view(_token text)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare _s public.guest_sessions; _b public.outlet_bills; _out jsonb;
begin
  select * into _s from public.guest_sessions where join_token = _token;
  if not found then return null; end if;
  select * into _b from public.outlet_bills where session_id = _s.id and status <> 'void' order by created_at desc limit 1;
  select jsonb_build_object(
    'session_id', _s.id, 'status', _s.status, 'table', _s.table_label,
    'outlet', (select name from public.outlets where id = _s.outlet_id),
    'guests', coalesce((select jsonb_agg(jsonb_build_object('id', g.id, 'name', g.display_name) order by g.joined_at) from public.session_guests g where g.session_id = _s.id), '[]'::jsonb),
    'bill', case when _b.id is null then null else jsonb_build_object(
      'id', _b.id, 'status', _b.status, 'currency', _b.currency, 'subtotal_cents', _b.subtotal_cents, 'discount_cents', _b.discount_cents,
      'service_cents', _b.service_cents, 'tax_cents', _b.tax_cents, 'tip_cents', _b.tip_cents, 'total_cents', _b.total_cents,
      'paid_cents', (select paid_cents from public.bill_settlement where bill_id = _b.id),
      'lines', coalesce((select jsonb_agg(jsonb_build_object('id', l.id, 'name', l.name, 'qty', l.qty, 'line_total_cents', l.line_total_cents,
          'claimed_by', coalesce((select jsonb_agg(c.session_guest_id) from public.bill_line_claims c where c.line_id = l.id), '[]'::jsonb)) order by l.name)
          from public.bill_lines l where l.bill_id = _b.id), '[]'::jsonb),
      'allocations', coalesce((select jsonb_agg(jsonb_build_object('session_guest_id', a.session_guest_id, 'amount_cents', a.amount_cents,
          'paid_cents', s.paid_cents, 'outstanding_cents', s.outstanding_cents))
          from public.bill_allocations a join public.allocation_settlement s on s.allocation_id = a.id where a.bill_id = _b.id), '[]'::jsonb)
    ) end
  ) into _out;
  return _out;
end;
$$;

create or replace function public.guest_join(_token text, _name text, _phone text default null)
returns uuid language plpgsql security definer set search_path = '' as $$
declare _s public.guest_sessions; _id uuid;
begin
  select * into _s from public.guest_sessions where join_token = _token and status = 'open';
  if not found then raise exception 'this table session is closed or does not exist'; end if;
  if length(trim(coalesce(_name, ''))) = 0 or length(_name) > 80 then raise exception 'please enter your name'; end if;
  if (select count(*) from public.session_guests where session_id = _s.id) >= 60 then raise exception 'session is full'; end if;
  insert into public.session_guests (session_id, display_name, phone, joined_via)
    values (_s.id, trim(_name), nullif(trim(_phone), ''), 'qr') returning id into _id;
  return _id;
end;
$$;

-- A guest says which lines they had (replaces their earlier claims on that bill). Only while the bill is open
-- and not yet allocated/paid; the guest id itself is the credential, together with the session token.
create or replace function public.guest_claim_lines(_token text, _guest uuid, _line_ids uuid[])
returns void language plpgsql security definer set search_path = '' as $$
declare _s public.guest_sessions; _b public.outlet_bills;
begin
  select * into _s from public.guest_sessions where join_token = _token and status = 'open';
  if not found then raise exception 'this table session is closed or does not exist'; end if;
  if not exists (select 1 from public.session_guests where id = _guest and session_id = _s.id) then raise exception 'unknown guest'; end if;
  select * into _b from public.outlet_bills where session_id = _s.id and status = 'open' order by created_at desc limit 1;
  if not found then raise exception 'there is no open bill'; end if;
  if exists (select 1 from public.bill_payments where bill_id = _b.id and status = 'confirmed') then
    raise exception 'payments have started; ask staff to change this';
  end if;
  if exists (select 1 from unnest(_line_ids) x where not exists (select 1 from public.bill_lines l where l.id = x and l.bill_id = _b.id)) then
    raise exception 'unknown line';
  end if;
  delete from public.bill_line_claims c using public.bill_lines l where c.line_id = l.id and l.bill_id = _b.id and c.session_guest_id = _guest;
  insert into public.bill_line_claims (line_id, session_guest_id) select distinct x, _guest from unnest(_line_ids) x;
end;
$$;

revoke all on function public.open_guest_session(uuid, text, uuid), public.add_session_guest(uuid, text, text, uuid),
  public.close_guest_session(uuid), public.create_outlet_bill(uuid, jsonb, bigint, bigint, bigint, bigint),
  public.allocate_bill(uuid, public.alloc_basis, jsonb),
  public.record_bill_payment(uuid, public.bill_payment_method, bigint, text, uuid, text),
  public.confirm_bill_payment(uuid, boolean, text), public.refund_bill_payment(uuid, bigint, text), public.void_bill(uuid),
  public.guest_session_view(text), public.guest_join(text, text, text), public.guest_claim_lines(text, uuid, uuid[]) from public, anon;
grant execute on function public.open_guest_session(uuid, text, uuid), public.add_session_guest(uuid, text, text, uuid),
  public.close_guest_session(uuid), public.create_outlet_bill(uuid, jsonb, bigint, bigint, bigint, bigint),
  public.allocate_bill(uuid, public.alloc_basis, jsonb),
  public.record_bill_payment(uuid, public.bill_payment_method, bigint, text, uuid, text),
  public.refund_bill_payment(uuid, bigint, text), public.void_bill(uuid) to authenticated;
-- The callback runs as the service role and may call confirm_bill_payment.
grant execute on function public.confirm_bill_payment(uuid, boolean, text) to service_role;
-- Guest QR page works without an account.
grant execute on function public.guest_session_view(text), public.guest_join(text, text, text),
  public.guest_claim_lines(text, uuid, uuid[]) to anon, authenticated;
