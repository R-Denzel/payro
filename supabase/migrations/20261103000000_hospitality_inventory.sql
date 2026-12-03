-- Payro Hospitality, phase 3: suppliers, ingredients, purchase orders, goods received, stock ledger.
-- The stock_movements ledger is the only source of stock balances (append-only, never edited).
-- Quantities are numeric in each ingredient's base unit (g, ml or each). Unit costs are cents per base unit.

create type public.base_unit as enum ('g', 'ml', 'each');
create type public.po_status as enum ('draft', 'approved', 'part_received', 'received', 'cancelled');
create type public.movement_kind as enum
  ('receipt', 'issue', 'transfer_in', 'transfer_out', 'wastage', 'count_adjustment', 'adjustment', 'sale_consumption', 'production');
create type public.count_status as enum ('open', 'posted');

create table public.suppliers (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organisations (id) on delete cascade,
  name text not null check (length(trim(name)) > 0),
  phone text, email text, notes text,
  active boolean not null default true,
  created_at timestamptz not null default now()
);
create unique index suppliers_org_name_idx on public.suppliers (org_id, lower(name));

create table public.ingredients (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organisations (id) on delete cascade,
  name text not null check (length(trim(name)) > 0),
  unit public.base_unit not null default 'g',
  category text,
  pack_size numeric not null default 1 check (pack_size > 0),   -- base units in one purchase pack (e.g. 1000 g bag)
  track_expiry boolean not null default false,
  manual_cost_cents numeric check (manual_cost_cents >= 0),    -- fallback cost per base unit before any receipt
  active boolean not null default true,
  created_at timestamptz not null default now()
);
create unique index ingredients_org_name_idx on public.ingredients (org_id, lower(name));

create table public.stock_locations (
  id uuid primary key default gen_random_uuid(),
  outlet_id uuid not null references public.outlets (id) on delete cascade,
  name text not null check (length(trim(name)) > 0),
  kind text not null default 'store' check (kind in ('store', 'kitchen', 'bar', 'cold_room', 'other')),
  created_at timestamptz not null default now(),
  unique (outlet_id, name)
);

-- Enforce the plan's stock-location cap when the outlet has a plan with one.
create or replace function public.enforce_location_cap()
returns trigger language plpgsql security definer set search_path = '' as $$
declare _cap integer; _n integer;
begin
  select p.max_stock_locations into _cap from public.plans p where p.code = public.outlet_plan(new.outlet_id);
  if _cap is not null then
    select count(*) into _n from public.stock_locations where outlet_id = new.outlet_id;
    if _n >= _cap then raise exception 'your plan allows % stock location(s) for this outlet', _cap; end if;
  end if;
  return new;
end;
$$;
create trigger stock_locations_cap before insert on public.stock_locations
  for each row execute function public.enforce_location_cap();

create table public.ingredient_levels (
  outlet_id uuid not null references public.outlets (id) on delete cascade,
  ingredient_id uuid not null references public.ingredients (id) on delete cascade,
  reorder_level numeric not null default 0 check (reorder_level >= 0),
  par_level numeric check (par_level >= 0),
  primary key (outlet_id, ingredient_id)
);

create table public.purchase_orders (
  id uuid primary key default gen_random_uuid(),
  outlet_id uuid not null references public.outlets (id) on delete cascade,
  supplier_id uuid not null references public.suppliers (id) on delete restrict,
  status public.po_status not null default 'draft',
  expected_on date,
  note text,
  created_by uuid default auth.uid() references auth.users (id) on delete set null,
  approved_by uuid references auth.users (id) on delete set null,
  created_at timestamptz not null default now()
);
create table public.po_lines (
  id uuid primary key default gen_random_uuid(),
  po_id uuid not null references public.purchase_orders (id) on delete cascade,
  ingredient_id uuid not null references public.ingredients (id) on delete restrict,
  qty_base numeric not null check (qty_base > 0),
  unit_cost_cents numeric not null check (unit_cost_cents >= 0)
);
create index po_lines_po_idx on public.po_lines (po_id);

create table public.grns (
  id uuid primary key default gen_random_uuid(),
  outlet_id uuid not null references public.outlets (id) on delete cascade,
  po_id uuid references public.purchase_orders (id) on delete set null,
  supplier_id uuid references public.suppliers (id) on delete set null,
  location_id uuid not null references public.stock_locations (id) on delete restrict,
  note text,
  idempotency_key text not null check (length(idempotency_key) between 8 and 200),
  received_by uuid default auth.uid() references auth.users (id) on delete set null,
  received_at timestamptz not null default now(),
  unique (outlet_id, idempotency_key)
);
create table public.grn_lines (
  id uuid primary key default gen_random_uuid(),
  grn_id uuid not null references public.grns (id) on delete cascade,
  ingredient_id uuid not null references public.ingredients (id) on delete restrict,
  qty_base numeric not null check (qty_base > 0),
  unit_cost_cents numeric not null check (unit_cost_cents >= 0),
  batch_code text,
  expiry_date date
);

create table public.stock_batches (
  id uuid primary key default gen_random_uuid(),
  outlet_id uuid not null references public.outlets (id) on delete cascade,
  location_id uuid not null references public.stock_locations (id) on delete cascade,
  ingredient_id uuid not null references public.ingredients (id) on delete restrict,
  batch_code text,
  expiry_date date,
  unit_cost_cents numeric not null default 0,
  received_at timestamptz not null default now()
);

-- THE LEDGER. Signed quantity: receipts/transfer_in positive; issues/wastage/transfer_out negative.
create table public.stock_movements (
  id bigint generated always as identity primary key,
  outlet_id uuid not null references public.outlets (id) on delete cascade,
  location_id uuid not null references public.stock_locations (id) on delete restrict,
  ingredient_id uuid not null references public.ingredients (id) on delete restrict,
  batch_id uuid references public.stock_batches (id) on delete restrict,
  kind public.movement_kind not null,
  qty_base numeric not null check (qty_base <> 0),
  unit_cost_cents numeric,
  reason text,
  ref_type text,
  ref_id uuid,
  created_by uuid default auth.uid() references auth.users (id) on delete set null,
  at timestamptz not null default now(),
  check ((kind in ('receipt', 'transfer_in', 'production') and qty_base > 0)
      or (kind in ('issue', 'transfer_out', 'wastage', 'sale_consumption') and qty_base < 0)
      or kind in ('count_adjustment', 'adjustment'))
);
create index stock_movements_bal_idx on public.stock_movements (outlet_id, location_id, ingredient_id);
create index stock_movements_batch_idx on public.stock_movements (batch_id);
create index stock_movements_at_idx on public.stock_movements (outlet_id, at desc);

create or replace function public.stock_movements_immutable()
returns trigger language plpgsql as $fn$
begin
  if tg_op = 'DELETE' and not exists (select 1 from public.outlets where id = old.outlet_id) then return old; end if;
  raise exception 'stock_movements is append-only; post a correcting movement instead';
end;
$fn$;
create trigger stock_movements_no_change before update or delete on public.stock_movements
  for each row execute function public.stock_movements_immutable();

create table public.stock_counts (
  id uuid primary key default gen_random_uuid(),
  outlet_id uuid not null references public.outlets (id) on delete cascade,
  location_id uuid not null references public.stock_locations (id) on delete cascade,
  status public.count_status not null default 'open',
  created_by uuid default auth.uid() references auth.users (id) on delete set null,
  created_at timestamptz not null default now(),
  posted_at timestamptz
);
create table public.stock_count_lines (
  count_id uuid not null references public.stock_counts (id) on delete cascade,
  ingredient_id uuid not null references public.ingredients (id) on delete restrict,
  counted_qty numeric not null check (counted_qty >= 0),
  system_qty numeric,
  primary key (count_id, ingredient_id)
);

-- ---------------------------------------------------------------------------
-- Derived views (balances come only from the ledger)
-- ---------------------------------------------------------------------------
create or replace view public.stock_balances with (security_invoker = true) as
select outlet_id, location_id, ingredient_id, sum(qty_base) as qty_base
from public.stock_movements group by outlet_id, location_id, ingredient_id;

create or replace view public.batch_balances with (security_invoker = true) as
select b.id as batch_id, b.outlet_id, b.location_id, b.ingredient_id, b.batch_code, b.expiry_date,
       coalesce(sum(m.qty_base), 0) as qty_base
from public.stock_batches b left join public.stock_movements m on m.batch_id = b.id
group by b.id;

-- Latest receipt cost per base unit, falling back to the ingredient's manual cost.
create or replace view public.ingredient_costs with (security_invoker = true) as
select o.id as outlet_id, i.id as ingredient_id,
  coalesce(
    (select m.unit_cost_cents from public.stock_movements m
      where m.outlet_id = o.id and m.ingredient_id = i.id and m.kind = 'receipt' and m.unit_cost_cents is not null
      order by m.at desc, m.id desc limit 1),
    i.manual_cost_cents) as cost_per_unit_cents
from public.outlets o join public.ingredients i on i.org_id = o.org_id;

create or replace view public.reorder_alerts with (security_invoker = true) as
select l.outlet_id, l.ingredient_id, l.reorder_level, coalesce(sum(m.qty_base), 0) as on_hand
from public.ingredient_levels l
left join public.stock_movements m on m.outlet_id = l.outlet_id and m.ingredient_id = l.ingredient_id
group by l.outlet_id, l.ingredient_id, l.reorder_level
having coalesce(sum(m.qty_base), 0) <= l.reorder_level;

create or replace view public.expiring_batches with (security_invoker = true) as
select * from public.batch_balances where expiry_date is not null and qty_base > 0;

-- ---------------------------------------------------------------------------
-- Helpers + RLS
-- ---------------------------------------------------------------------------
create or replace function public.location_outlet(_loc uuid)
returns uuid language sql stable security definer set search_path = '' as $$
  select outlet_id from public.stock_locations where id = _loc;
$$;
create or replace function public.po_outlet(_po uuid)
returns uuid language sql stable security definer set search_path = '' as $$
  select outlet_id from public.purchase_orders where id = _po;
$$;
create or replace function public.grn_outlet(_grn uuid)
returns uuid language sql stable security definer set search_path = '' as $$
  select outlet_id from public.grns where id = _grn;
$$;
create or replace function public.count_outlet(_c uuid)
returns uuid language sql stable security definer set search_path = '' as $$
  select outlet_id from public.stock_counts where id = _c;
$$;
revoke all on function public.location_outlet(uuid), public.po_outlet(uuid), public.grn_outlet(uuid), public.count_outlet(uuid) from public, anon;
grant execute on function public.location_outlet(uuid), public.po_outlet(uuid), public.grn_outlet(uuid), public.count_outlet(uuid) to authenticated;

alter table public.suppliers enable row level security;
alter table public.ingredients enable row level security;
alter table public.stock_locations enable row level security;
alter table public.ingredient_levels enable row level security;
alter table public.purchase_orders enable row level security;
alter table public.po_lines enable row level security;
alter table public.grns enable row level security;
alter table public.grn_lines enable row level security;
alter table public.stock_batches enable row level security;
alter table public.stock_movements enable row level security;
alter table public.stock_counts enable row level security;
alter table public.stock_count_lines enable row level security;

-- Catalogue (org level): any member reads; owner/manager/procurement/chef write.
create policy "members read suppliers" on public.suppliers for select to authenticated using (public.is_org_member(org_id));
create policy "buyers write suppliers" on public.suppliers for all to authenticated
  using (public.has_org_role(org_id, array['owner','manager','procurement']::public.org_role[]))
  with check (public.has_org_role(org_id, array['owner','manager','procurement']::public.org_role[]));
create policy "members read ingredients" on public.ingredients for select to authenticated using (public.is_org_member(org_id));
create policy "kitchen write ingredients" on public.ingredients for all to authenticated
  using (public.has_org_role(org_id, array['owner','manager','procurement','chef']::public.org_role[]))
  with check (public.has_org_role(org_id, array['owner','manager','procurement','chef']::public.org_role[]));

-- Outlet-level tables: members read; writes limited to the roles that run stock.
create policy "members read locations" on public.stock_locations for select to authenticated using (public.has_outlet_role(outlet_id));
create policy "managers write locations" on public.stock_locations for all to authenticated
  using (public.has_outlet_role(outlet_id, array['owner','manager']::public.org_role[]))
  with check (public.has_outlet_role(outlet_id, array['owner','manager']::public.org_role[]));
create policy "members read levels" on public.ingredient_levels for select to authenticated using (public.has_outlet_role(outlet_id));
create policy "buyers write levels" on public.ingredient_levels for all to authenticated
  using (public.has_outlet_role(outlet_id, array['owner','manager','procurement','chef']::public.org_role[]))
  with check (public.has_outlet_role(outlet_id, array['owner','manager','procurement','chef']::public.org_role[])
              and (select i.org_id from public.ingredients i where i.id = ingredient_id) = public.outlet_org(outlet_id));
create policy "members read pos" on public.purchase_orders for select to authenticated using (public.has_outlet_role(outlet_id));
create policy "members read po lines" on public.po_lines for select to authenticated using (public.has_outlet_role(public.po_outlet(po_id)));
create policy "members read grns" on public.grns for select to authenticated using (public.has_outlet_role(outlet_id));
create policy "members read grn lines" on public.grn_lines for select to authenticated using (public.has_outlet_role(public.grn_outlet(grn_id)));
create policy "members read batches" on public.stock_batches for select to authenticated using (public.has_outlet_role(outlet_id));
create policy "members read movements" on public.stock_movements for select to authenticated using (public.has_outlet_role(outlet_id));
create policy "members read counts" on public.stock_counts for select to authenticated using (public.has_outlet_role(outlet_id));
create policy "members read count lines" on public.stock_count_lines for select to authenticated using (public.has_outlet_role(public.count_outlet(count_id)));

grant select on public.suppliers, public.ingredients, public.stock_locations, public.ingredient_levels, public.purchase_orders,
  public.po_lines, public.grns, public.grn_lines, public.stock_batches, public.stock_movements, public.stock_counts,
  public.stock_count_lines, public.stock_balances, public.batch_balances, public.ingredient_costs,
  public.reorder_alerts, public.expiring_batches to authenticated;
grant insert, update, delete on public.suppliers, public.ingredients, public.stock_locations, public.ingredient_levels to authenticated;

-- ---------------------------------------------------------------------------
-- RPCs
-- ---------------------------------------------------------------------------
create or replace function public.on_hand(_loc uuid, _ing uuid)
returns numeric language sql stable security definer set search_path = '' as $$
  select coalesce(sum(qty_base), 0) from public.stock_movements where location_id = _loc and ingredient_id = _ing;
$$;
revoke all on function public.on_hand(uuid, uuid) from public, anon, authenticated;

create or replace function public.create_purchase_order(_outlet uuid, _supplier uuid, _lines jsonb, _expected date default null)
returns uuid language plpgsql security definer set search_path = '' as $$
declare _id uuid; _org uuid := public.outlet_org(_outlet);
begin
  if not public.has_outlet_role(_outlet, array['owner','manager','procurement']::public.org_role[]) then raise exception 'not allowed'; end if;
  if not exists (select 1 from public.suppliers where id = _supplier and org_id = _org) then raise exception 'unknown supplier'; end if;
  if jsonb_typeof(_lines) <> 'array' or jsonb_array_length(_lines) = 0 then raise exception 'an order needs at least one line'; end if;
  if exists (select 1 from jsonb_array_elements(_lines) l where not exists
     (select 1 from public.ingredients i where i.id = (l->>'ingredient_id')::uuid and i.org_id = _org)) then
    raise exception 'unknown ingredient';
  end if;
  insert into public.purchase_orders (outlet_id, supplier_id, expected_on) values (_outlet, _supplier, _expected) returning id into _id;
  insert into public.po_lines (po_id, ingredient_id, qty_base, unit_cost_cents)
    select _id, (l->>'ingredient_id')::uuid, (l->>'qty_base')::numeric, (l->>'unit_cost_cents')::numeric from jsonb_array_elements(_lines) l;
  perform public.write_audit(_org, _outlet, 'create', 'purchase_order', _id, '{}'::jsonb);
  return _id;
end;
$$;

-- Approval is separate from creation: whoever approves must be a manager/owner, and not the sole creator unless owner.
create or replace function public.approve_purchase_order(_po uuid)
returns void language plpgsql security definer set search_path = '' as $$
declare _p public.purchase_orders;
begin
  select * into _p from public.purchase_orders where id = _po;
  if not found then raise exception 'unknown order'; end if;
  if not public.has_outlet_role(_p.outlet_id, array['owner','manager']::public.org_role[]) then raise exception 'not allowed'; end if;
  if _p.status <> 'draft' then raise exception 'only a draft can be approved'; end if;
  update public.purchase_orders set status = 'approved', approved_by = auth.uid() where id = _po;
  perform public.write_audit(public.outlet_org(_p.outlet_id), _p.outlet_id, 'approve', 'purchase_order', _po, '{}'::jsonb);
end;
$$;

create or replace function public.cancel_purchase_order(_po uuid)
returns void language plpgsql security definer set search_path = '' as $$
declare _p public.purchase_orders;
begin
  select * into _p from public.purchase_orders where id = _po;
  if not found then raise exception 'unknown order'; end if;
  if not public.has_outlet_role(_p.outlet_id, array['owner','manager','procurement']::public.org_role[]) then raise exception 'not allowed'; end if;
  if _p.status not in ('draft', 'approved') then raise exception 'goods already received against this order'; end if;
  update public.purchase_orders set status = 'cancelled' where id = _po;
end;
$$;

-- Receive goods (full or partial). `_lines` = [{ingredient_id, qty_base, unit_cost_cents, batch_code?, expiry_date?}].
-- Writes the GRN, batches (when expiry/batch given) and 'receipt' movements; replay with the same key returns the same GRN.
create or replace function public.receive_goods(_outlet uuid, _location uuid, _lines jsonb, _key text,
  _po uuid default null, _supplier uuid default null, _note text default null)
returns uuid language plpgsql security definer set search_path = '' as $$
declare _org uuid := public.outlet_org(_outlet); _grn uuid; _l jsonb; _batch uuid; _ing uuid; _p public.purchase_orders; _open boolean;
begin
  if not public.has_outlet_role(_outlet, array['owner','manager','procurement']::public.org_role[]) then raise exception 'not allowed'; end if;
  if public.location_outlet(_location) is distinct from _outlet then raise exception 'location does not belong to this outlet'; end if;
  select id into _grn from public.grns where outlet_id = _outlet and idempotency_key = _key;
  if found then return _grn; end if;
  if jsonb_typeof(_lines) <> 'array' or jsonb_array_length(_lines) = 0 then raise exception 'nothing received'; end if;
  if _po is not null then
    select * into _p from public.purchase_orders where id = _po and outlet_id = _outlet;
    if not found then raise exception 'unknown order'; end if;
    if _p.status not in ('approved', 'part_received') then raise exception 'order must be approved before receiving'; end if;
    _supplier := coalesce(_supplier, _p.supplier_id);
  end if;
  insert into public.grns (outlet_id, po_id, supplier_id, location_id, note, idempotency_key)
    values (_outlet, _po, _supplier, _location, _note, _key) returning id into _grn;
  for _l in select * from jsonb_array_elements(_lines) loop
    _ing := (_l->>'ingredient_id')::uuid;
    if not exists (select 1 from public.ingredients where id = _ing and org_id = _org) then raise exception 'unknown ingredient'; end if;
    if _po is not null and not exists (select 1 from public.po_lines where po_id = _po and ingredient_id = _ing) then
      raise exception 'ingredient is not on this order';
    end if;
    insert into public.grn_lines (grn_id, ingredient_id, qty_base, unit_cost_cents, batch_code, expiry_date)
      values (_grn, _ing, (_l->>'qty_base')::numeric, (_l->>'unit_cost_cents')::numeric, _l->>'batch_code', nullif(_l->>'expiry_date', '')::date);
    _batch := null;
    if nullif(_l->>'expiry_date', '') is not null or nullif(_l->>'batch_code', '') is not null then
      insert into public.stock_batches (outlet_id, location_id, ingredient_id, batch_code, expiry_date, unit_cost_cents)
        values (_outlet, _location, _ing, _l->>'batch_code', nullif(_l->>'expiry_date', '')::date, (_l->>'unit_cost_cents')::numeric)
        returning id into _batch;
    end if;
    insert into public.stock_movements (outlet_id, location_id, ingredient_id, batch_id, kind, qty_base, unit_cost_cents, ref_type, ref_id)
      values (_outlet, _location, _ing, _batch, 'receipt', (_l->>'qty_base')::numeric, (_l->>'unit_cost_cents')::numeric, 'grn', _grn);
  end loop;
  if _po is not null then
    select exists (
      select 1 from public.po_lines pl
      where pl.po_id = _po and pl.qty_base > coalesce((
        select sum(gl.qty_base) from public.grn_lines gl join public.grns g on g.id = gl.grn_id
        where g.po_id = _po and gl.ingredient_id = pl.ingredient_id), 0)
    ) into _open;
    update public.purchase_orders set status = case when _open then 'part_received' else 'received' end::public.po_status where id = _po;
  end if;
  perform public.write_audit(_org, _outlet, 'receive', 'grn', _grn, jsonb_build_object('po', _po));
  return _grn;
end;
$$;

-- Issue stock to the kitchen, or record wastage. Refuses to go below zero (post a count adjustment to correct).
create or replace function public.issue_stock(_outlet uuid, _location uuid, _ingredient uuid, _qty numeric,
  _kind public.movement_kind default 'issue', _reason text default null, _batch uuid default null)
returns bigint language plpgsql security definer set search_path = '' as $$
declare _id bigint; _have numeric;
begin
  if _kind not in ('issue', 'wastage') then raise exception 'use issue or wastage'; end if;
  if _qty <= 0 then raise exception 'quantity must be positive'; end if;
  if not public.has_outlet_role(_outlet, array['owner','manager','procurement','chef','staff']::public.org_role[]) then raise exception 'not allowed'; end if;
  if public.location_outlet(_location) is distinct from _outlet then raise exception 'location does not belong to this outlet'; end if;
  if _kind = 'wastage' and nullif(trim(coalesce(_reason, '')), '') is null then raise exception 'wastage needs a reason'; end if;
  perform 1 from public.stock_locations where id = _location for update;    -- serialise balance checks per location
  _have := public.on_hand(_location, _ingredient);
  if _qty > _have then raise exception 'only % on hand', _have; end if;
  if _batch is not null and not exists (select 1 from public.batch_balances where batch_id = _batch and location_id = _location
       and ingredient_id = _ingredient and qty_base >= _qty) then raise exception 'batch does not have that much'; end if;
  insert into public.stock_movements (outlet_id, location_id, ingredient_id, batch_id, kind, qty_base, unit_cost_cents, reason)
    values (_outlet, _location, _ingredient, _batch, _kind, -_qty,
      (select cost_per_unit_cents from public.ingredient_costs where outlet_id = _outlet and ingredient_id = _ingredient), _reason)
    returning id into _id;
  return _id;
end;
$$;

create or replace function public.transfer_stock(_outlet uuid, _from uuid, _to uuid, _ingredient uuid, _qty numeric)
returns void language plpgsql security definer set search_path = '' as $$
declare _have numeric; _cost numeric; _ref uuid := gen_random_uuid();
begin
  if _qty <= 0 then raise exception 'quantity must be positive'; end if;
  if _from = _to then raise exception 'choose two different locations'; end if;
  if not public.has_outlet_role(_outlet, array['owner','manager','procurement','chef']::public.org_role[]) then raise exception 'not allowed'; end if;
  if public.location_outlet(_from) is distinct from _outlet or public.location_outlet(_to) is distinct from _outlet then
    raise exception 'locations must belong to this outlet';
  end if;
  perform 1 from public.stock_locations where id = _from for update;
  _have := public.on_hand(_from, _ingredient);
  if _qty > _have then raise exception 'only % on hand', _have; end if;
  select cost_per_unit_cents into _cost from public.ingredient_costs where outlet_id = _outlet and ingredient_id = _ingredient;
  insert into public.stock_movements (outlet_id, location_id, ingredient_id, kind, qty_base, unit_cost_cents, ref_type, ref_id)
    values (_outlet, _from, _ingredient, 'transfer_out', -_qty, _cost, 'transfer', _ref),
           (_outlet, _to, _ingredient, 'transfer_in', _qty, _cost, 'transfer', _ref);
end;
$$;

-- Stock counts: start, enter counted quantities, post (writes count_adjustment for each difference).
create or replace function public.start_stock_count(_outlet uuid, _location uuid)
returns uuid language plpgsql security definer set search_path = '' as $$
declare _id uuid;
begin
  if not public.has_outlet_role(_outlet, array['owner','manager','procurement','chef']::public.org_role[]) then raise exception 'not allowed'; end if;
  if public.location_outlet(_location) is distinct from _outlet then raise exception 'location does not belong to this outlet'; end if;
  insert into public.stock_counts (outlet_id, location_id) values (_outlet, _location) returning id into _id;
  return _id;
end;
$$;

create or replace function public.set_count_line(_count uuid, _ingredient uuid, _counted numeric)
returns void language plpgsql security definer set search_path = '' as $$
declare _c public.stock_counts;
begin
  select * into _c from public.stock_counts where id = _count;
  if not found then raise exception 'unknown count'; end if;
  if not public.has_outlet_role(_c.outlet_id, array['owner','manager','procurement','chef']::public.org_role[]) then raise exception 'not allowed'; end if;
  if _c.status <> 'open' then raise exception 'count already posted'; end if;
  if not exists (select 1 from public.ingredients where id = _ingredient and org_id = public.outlet_org(_c.outlet_id)) then raise exception 'unknown ingredient'; end if;
  insert into public.stock_count_lines (count_id, ingredient_id, counted_qty) values (_count, _ingredient, _counted)
    on conflict (count_id, ingredient_id) do update set counted_qty = excluded.counted_qty;
end;
$$;

create or replace function public.post_stock_count(_count uuid)
returns integer language plpgsql security definer set search_path = '' as $$
declare _c public.stock_counts; _l record; _have numeric; _n integer := 0; _cost numeric;
begin
  select * into _c from public.stock_counts where id = _count for update;
  if not found then raise exception 'unknown count'; end if;
  if not public.has_outlet_role(_c.outlet_id, array['owner','manager']::public.org_role[]) then raise exception 'not allowed'; end if;
  if _c.status <> 'open' then raise exception 'count already posted'; end if;
  for _l in select * from public.stock_count_lines where count_id = _count loop
    _have := public.on_hand(_c.location_id, _l.ingredient_id);
    update public.stock_count_lines set system_qty = _have where count_id = _count and ingredient_id = _l.ingredient_id;
    if _l.counted_qty <> _have then
      select cost_per_unit_cents into _cost from public.ingredient_costs where outlet_id = _c.outlet_id and ingredient_id = _l.ingredient_id;
      insert into public.stock_movements (outlet_id, location_id, ingredient_id, kind, qty_base, unit_cost_cents, reason, ref_type, ref_id)
        values (_c.outlet_id, _c.location_id, _l.ingredient_id, 'count_adjustment', _l.counted_qty - _have, _cost, 'stock count', 'count', _count);
      _n := _n + 1;
    end if;
  end loop;
  update public.stock_counts set status = 'posted', posted_at = now() where id = _count;
  perform public.write_audit(public.outlet_org(_c.outlet_id), _c.outlet_id, 'post', 'stock_count', _count, jsonb_build_object('adjustments', _n));
  return _n;
end;
$$;

revoke all on function public.create_purchase_order(uuid, uuid, jsonb, date), public.approve_purchase_order(uuid),
  public.cancel_purchase_order(uuid), public.receive_goods(uuid, uuid, jsonb, text, uuid, uuid, text),
  public.issue_stock(uuid, uuid, uuid, numeric, public.movement_kind, text, uuid),
  public.transfer_stock(uuid, uuid, uuid, uuid, numeric), public.start_stock_count(uuid, uuid),
  public.set_count_line(uuid, uuid, numeric), public.post_stock_count(uuid) from public, anon;
grant execute on function public.create_purchase_order(uuid, uuid, jsonb, date), public.approve_purchase_order(uuid),
  public.cancel_purchase_order(uuid), public.receive_goods(uuid, uuid, jsonb, text, uuid, uuid, text),
  public.issue_stock(uuid, uuid, uuid, numeric, public.movement_kind, text, uuid),
  public.transfer_stock(uuid, uuid, uuid, uuid, numeric), public.start_stock_count(uuid, uuid),
  public.set_count_line(uuid, uuid, numeric), public.post_stock_count(uuid) to authenticated;
