-- Payro Hospitality, phase 4: menu items, versioned recipes, sub-recipes, costing, theoretical consumption,
-- variance, menu profitability and the Morning Briefing.
-- Everything here is DERIVED from recorded data. Nothing is estimated or invented:
--   * cost is null (and flagged) when an ingredient has no known cost;
--   * "contribution" is selling price (ex tax) minus ingredient cost only. It is NOT net profit
--     (labour, rent, utilities, waste and overheads are not included);
--   * theoretical consumption comes from sold bill lines x the recipe version recorded at the time of sale.

create type public.recipe_kind as enum ('dish', 'sub_recipe');

create table public.menu_items (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organisations (id) on delete cascade,
  name text not null check (length(trim(name)) > 0),
  category text,
  price_cents bigint not null check (price_cents >= 0),
  price_includes_tax boolean not null default true,
  tax_rate_bp integer not null default 1600 check (tax_rate_bp between 0 and 10000),   -- 1600 = 16.00%
  active boolean not null default true,
  created_at timestamptz not null default now()
);
create unique index menu_items_org_name_idx on public.menu_items (org_id, lower(name));

create table public.recipes (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organisations (id) on delete cascade,
  name text not null check (length(trim(name)) > 0),
  kind public.recipe_kind not null default 'dish',
  menu_item_id uuid unique references public.menu_items (id) on delete set null,     -- dish only
  output_ingredient_id uuid unique references public.ingredients (id) on delete restrict, -- sub_recipe only
  current_version_id uuid,
  created_at timestamptz not null default now(),
  check ((kind = 'dish' and output_ingredient_id is null) or (kind = 'sub_recipe' and output_ingredient_id is not null and menu_item_id is null))
);
create unique index recipes_org_name_idx on public.recipes (org_id, lower(name));

-- A version is never edited. Saving a recipe creates a new version; sold bill lines keep pointing at the old one.
create table public.recipe_versions (
  id uuid primary key default gen_random_uuid(),
  recipe_id uuid not null references public.recipes (id) on delete cascade,
  version integer not null,
  yield_qty numeric not null check (yield_qty > 0),   -- dish: portions per batch. sub-recipe: base units of output per batch (net of trim loss)
  note text,
  created_by uuid default auth.uid() references auth.users (id) on delete set null,
  created_at timestamptz not null default now(),
  unique (recipe_id, version)
);
create table public.recipe_version_lines (
  id uuid primary key default gen_random_uuid(),
  version_id uuid not null references public.recipe_versions (id) on delete cascade,
  ingredient_id uuid not null references public.ingredients (id) on delete restrict,
  qty_base numeric not null check (qty_base > 0),                      -- usable quantity needed in the finished dish/batch
  trim_loss_pct numeric not null default 0 check (trim_loss_pct >= 0 and trim_loss_pct < 100)  -- extra to buy to cover peeling/trim
);
create index recipe_version_lines_idx on public.recipe_version_lines (version_id);

alter table public.recipes add constraint recipes_current_fk
  foreign key (current_version_id) references public.recipe_versions (id) on delete set null;

-- Sales link: bill lines may reference a menu item, and capture the recipe version in force at the time.
alter table public.bill_lines add column recipe_version_id uuid references public.recipe_versions (id) on delete set null;
alter table public.bill_lines add constraint bill_lines_menu_item_fk
  foreign key (menu_item_id) references public.menu_items (id) on delete set null;

-- ---------------------------------------------------------------------------
-- RLS
-- ---------------------------------------------------------------------------
alter table public.menu_items enable row level security;
alter table public.recipes enable row level security;
alter table public.recipe_versions enable row level security;
alter table public.recipe_version_lines enable row level security;

create policy "members read menu" on public.menu_items for select to authenticated using (public.is_org_member(org_id));
create policy "kitchen write menu" on public.menu_items for all to authenticated
  using (public.has_org_role(org_id, array['owner','manager','chef']::public.org_role[]))
  with check (public.has_org_role(org_id, array['owner','manager','chef']::public.org_role[]));
create policy "members read recipes" on public.recipes for select to authenticated using (public.is_org_member(org_id));
create policy "members read recipe versions" on public.recipe_versions for select to authenticated
  using (exists (select 1 from public.recipes r where r.id = recipe_id and public.is_org_member(r.org_id)));
create policy "members read recipe lines" on public.recipe_version_lines for select to authenticated
  using (exists (select 1 from public.recipe_versions v join public.recipes r on r.id = v.recipe_id
                 where v.id = version_id and public.is_org_member(r.org_id)));
grant select on public.menu_items, public.recipes, public.recipe_versions, public.recipe_version_lines to authenticated;
grant insert, update, delete on public.menu_items to authenticated;
-- recipes and versions are written only by save_recipe (no direct insert/update/delete).

-- ---------------------------------------------------------------------------
-- Saving a recipe = adding a version
-- ---------------------------------------------------------------------------
-- Would adding `_ingredient` to the sub-recipe whose output is `_own_output` create a loop?
create or replace function public.recipe_would_loop(_own_output uuid, _ingredient uuid, _depth integer default 0)
returns boolean language plpgsql stable security definer set search_path = '' as $$
declare _r record;
begin
  if _own_output is null then return false; end if;
  if _ingredient = _own_output then return true; end if;
  if _depth > 10 then return true; end if;
  for _r in
    select l.ingredient_id from public.recipes r
    join public.recipe_version_lines l on l.version_id = r.current_version_id
    where r.output_ingredient_id = _ingredient
  loop
    if public.recipe_would_loop(_own_output, _r.ingredient_id, _depth + 1) then return true; end if;
  end loop;
  return false;
end;
$$;
revoke all on function public.recipe_would_loop(uuid, uuid, integer) from public, anon, authenticated;

-- Create (when _recipe is null) or add a version to a recipe.
-- `_lines` = [{ingredient_id, qty_base, trim_loss_pct?}]. For a new dish, give _menu_item; for a new sub-recipe, give _output_ingredient.
create or replace function public.save_recipe(
  _org uuid, _recipe uuid, _name text, _kind public.recipe_kind, _yield numeric, _lines jsonb,
  _menu_item uuid default null, _output_ingredient uuid default null, _note text default null
) returns uuid language plpgsql security definer set search_path = '' as $$
declare _r public.recipes; _v uuid; _n integer; _l jsonb; _own uuid;
begin
  if not public.has_org_role(_org, array['owner','manager','chef']::public.org_role[]) then raise exception 'not allowed'; end if;
  if jsonb_typeof(_lines) <> 'array' or jsonb_array_length(_lines) = 0 then raise exception 'a recipe needs at least one ingredient'; end if;
  if _recipe is null then
    if _kind = 'dish' and (_menu_item is null or not exists (select 1 from public.menu_items where id = _menu_item and org_id = _org)) then
      raise exception 'a dish recipe must be linked to a menu item';
    end if;
    if _kind = 'sub_recipe' and (_output_ingredient is null or not exists (select 1 from public.ingredients where id = _output_ingredient and org_id = _org)) then
      raise exception 'a sub-recipe needs an output ingredient';
    end if;
    insert into public.recipes (org_id, name, kind, menu_item_id, output_ingredient_id)
      values (_org, trim(_name), _kind, case when _kind = 'dish' then _menu_item end, case when _kind = 'sub_recipe' then _output_ingredient end)
      returning * into _r;
  else
    select * into _r from public.recipes where id = _recipe and org_id = _org;
    if not found then raise exception 'unknown recipe'; end if;
  end if;
  _own := _r.output_ingredient_id;
  for _l in select * from jsonb_array_elements(_lines) loop
    if not exists (select 1 from public.ingredients where id = (_l->>'ingredient_id')::uuid and org_id = _org) then raise exception 'unknown ingredient'; end if;
    if _own is not null and public.recipe_would_loop(_own, (_l->>'ingredient_id')::uuid) then
      raise exception 'a sub-recipe cannot contain itself';
    end if;
  end loop;
  select coalesce(max(version), 0) + 1 into _n from public.recipe_versions where recipe_id = _r.id;
  insert into public.recipe_versions (recipe_id, version, yield_qty, note) values (_r.id, _n, _yield, _note) returning id into _v;
  insert into public.recipe_version_lines (version_id, ingredient_id, qty_base, trim_loss_pct)
    select _v, (l->>'ingredient_id')::uuid, (l->>'qty_base')::numeric, coalesce((l->>'trim_loss_pct')::numeric, 0) from jsonb_array_elements(_lines) l;
  update public.recipes set current_version_id = _v where id = _r.id;
  perform public.write_audit(_org, null, 'save', 'recipe', _r.id, jsonb_build_object('version', _n));
  return _r.id;
end;
$$;
revoke all on function public.save_recipe(uuid, uuid, text, public.recipe_kind, numeric, jsonb, uuid, uuid, text) from public, anon;
grant execute on function public.save_recipe(uuid, uuid, text, public.recipe_kind, numeric, jsonb, uuid, uuid, text) to authenticated;

-- ---------------------------------------------------------------------------
-- Costing (security invoker: RLS applies to the caller)
-- ---------------------------------------------------------------------------
-- Cost of one base unit of an ingredient at an outlet: a sub-recipe output costs (batch cost / batch yield); otherwise the stock cost.
-- Returns null when it cannot be known. `_missing` collects names that could not be costed.
create or replace function public.unit_cost(_outlet uuid, _ingredient uuid, _depth integer default 0)
returns numeric language plpgsql stable set search_path = '' as $$
declare _sub public.recipes; _c jsonb;
begin
  if _depth > 8 then return null; end if;
  select * into _sub from public.recipes where output_ingredient_id = _ingredient and current_version_id is not null;
  if found then
    _c := public.version_cost(_sub.current_version_id, _outlet, _depth + 1);
    return (_c->>'per_portion_cents')::numeric;   -- per base unit of output for sub-recipes
  end if;
  return (select cost_per_unit_cents from public.ingredient_costs where outlet_id = _outlet and ingredient_id = _ingredient);
end;
$$;

-- jsonb {total_cents, per_portion_cents, complete, missing[]}; money values are numeric cents (not rounded) or null.
create or replace function public.version_cost(_version uuid, _outlet uuid, _depth integer default 0)
returns jsonb language plpgsql stable set search_path = '' as $$
declare _y numeric; _l record; _total numeric := 0; _u numeric; _missing text[] := '{}';
begin
  select yield_qty into _y from public.recipe_versions where id = _version;
  if _y is null then return null; end if;
  for _l in select l.*, i.name from public.recipe_version_lines l join public.ingredients i on i.id = l.ingredient_id where l.version_id = _version loop
    _u := public.unit_cost(_outlet, _l.ingredient_id, _depth);
    if _u is null then _missing := _missing || _l.name;
    else _total := _total + _u * _l.qty_base / (1 - _l.trim_loss_pct / 100);
    end if;
  end loop;
  return jsonb_build_object(
    'total_cents', case when cardinality(_missing) = 0 then _total end,
    'per_portion_cents', case when cardinality(_missing) = 0 then _total / _y end,
    'complete', cardinality(_missing) = 0, 'missing', to_jsonb(_missing));
end;
$$;
grant execute on function public.unit_cost(uuid, uuid, integer), public.version_cost(uuid, uuid, integer) to authenticated;
revoke execute on function public.unit_cost(uuid, uuid, integer), public.version_cost(uuid, uuid, integer) from anon, public;

-- Menu profitability for an outlet. contribution = price excluding tax - ingredient cost per portion.
create or replace function public.menu_profitability(_outlet uuid)
returns table (menu_item_id uuid, name text, category text, price_cents bigint, net_price_cents numeric,
               cost_per_portion_cents numeric, contribution_cents numeric, contribution_pct numeric, cost_complete boolean, missing text[])
language plpgsql stable set search_path = '' as $$
begin
  if not public.has_outlet_role(_outlet) then raise exception 'not allowed'; end if;
  return query
  select m.id, m.name, m.category, m.price_cents,
         n.net, (c.j->>'per_portion_cents')::numeric,
         n.net - (c.j->>'per_portion_cents')::numeric,
         case when n.net > 0 then round((n.net - (c.j->>'per_portion_cents')::numeric) / n.net * 100, 1) end,
         coalesce((c.j->>'complete')::boolean, false),
         coalesce(array(select jsonb_array_elements_text(c.j->'missing')), '{}')
  from public.menu_items m
  cross join lateral (select case when m.price_includes_tax then m.price_cents / (1 + m.tax_rate_bp / 10000.0) else m.price_cents::numeric end as net) n
  left join public.recipes r on r.menu_item_id = m.id and r.current_version_id is not null
  left join lateral (select public.version_cost(r.current_version_id, _outlet) as j) c on r.id is not null
  where m.org_id = public.outlet_org(_outlet) and m.active
  order by m.name;
end;
$$;
grant execute on function public.menu_profitability(uuid) to authenticated;
revoke execute on function public.menu_profitability(uuid) from anon, public;

-- ---------------------------------------------------------------------------
-- Selling a menu item: capture the recipe version on the bill line (replaces the phase-2 function, same signature).
-- ---------------------------------------------------------------------------
create or replace function public.create_outlet_bill(
  _session uuid, _lines jsonb, _discount_cents bigint default 0, _service_cents bigint default 0,
  _tax_cents bigint default 0, _tip_cents bigint default 0
) returns uuid language plpgsql security definer set search_path = '' as $$
declare _o uuid := public.session_outlet(_session); _id uuid; _sub bigint; _org uuid;
begin
  if _o is null or not public.has_outlet_role(_o, array['owner','manager','staff']::public.org_role[]) then raise exception 'not allowed'; end if;
  _org := public.outlet_org(_o);
  if jsonb_typeof(_lines) <> 'array' or jsonb_array_length(_lines) = 0 then raise exception 'a bill needs at least one line'; end if;
  if exists (select 1 from jsonb_array_elements(_lines) l where nullif(l->>'menu_item_id', '') is not null
             and not exists (select 1 from public.menu_items m where m.id = (l->>'menu_item_id')::uuid and m.org_id = _org)) then
    raise exception 'unknown menu item';
  end if;
  insert into public.outlet_bills (outlet_id, session_id) values (_o, _session) returning id into _id;
  insert into public.bill_lines (bill_id, name, qty, unit_price_cents, menu_item_id, recipe_version_id)
    select _id, l->>'name', coalesce((l->>'qty')::int, 1), (l->>'unit_price_cents')::bigint,
           nullif(l->>'menu_item_id', '')::uuid,
           (select r.current_version_id from public.recipes r where r.menu_item_id = nullif(l->>'menu_item_id', '')::uuid)
    from jsonb_array_elements(_lines) l;
  select sum(line_total_cents) into _sub from public.bill_lines where bill_id = _id;
  update public.outlet_bills set subtotal_cents = _sub, discount_cents = _discount_cents, service_cents = _service_cents,
    tax_cents = _tax_cents, tip_cents = _tip_cents,
    total_cents = _sub - _discount_cents + _service_cents + _tax_cents + _tip_cents where id = _id;
  perform public.write_audit(_org, _o, 'create', 'outlet_bill', _id, jsonb_build_object('subtotal', _sub));
  return _id;
end;
$$;

-- ---------------------------------------------------------------------------
-- Theoretical consumption and variance
-- ---------------------------------------------------------------------------
-- Raw ingredients needed for `_qty` portions/units of a recipe version, expanded through sub-recipes.
create or replace function public.expand_version(_version uuid, _mult numeric, _depth integer default 0)
returns table (ingredient_id uuid, qty_base numeric) language plpgsql stable set search_path = '' as $$
declare _y numeric; _l record; _sub public.recipes; _need numeric;
begin
  if _depth > 8 then return; end if;
  select yield_qty into _y from public.recipe_versions where id = _version;
  if _y is null then return; end if;
  for _l in select * from public.recipe_version_lines where version_id = _version loop
    _need := _mult * _l.qty_base / (1 - _l.trim_loss_pct / 100) / _y;
    select * into _sub from public.recipes where output_ingredient_id = _l.ingredient_id and current_version_id is not null;
    if found then
      return query select * from public.expand_version(_sub.current_version_id, _need, _depth + 1);
    else
      ingredient_id := _l.ingredient_id; qty_base := _need; return next;
    end if;
  end loop;
end;
$$;

-- What recipes say should have been used, from sold (non-void) bill lines between _from and _to.
create or replace function public.theoretical_consumption(_outlet uuid, _from timestamptz, _to timestamptz)
returns table (ingredient_id uuid, qty_base numeric) language plpgsql stable set search_path = '' as $$
begin
  if not public.has_outlet_role(_outlet) then raise exception 'not allowed'; end if;
  return query
  select e.ingredient_id, sum(e.qty_base)
  from public.bill_lines l
  join public.outlet_bills b on b.id = l.bill_id
  cross join lateral public.expand_version(l.recipe_version_id, l.qty::numeric) e
  where b.outlet_id = _outlet and b.status <> 'void' and b.created_at >= _from and b.created_at < _to and l.recipe_version_id is not null
  group by e.ingredient_id;
end;
$$;

-- Actual vs theoretical per ingredient. Actual usage = what left stock (issues, wastage, count adjustments, adjustments)
-- in the period. A positive variance means more left stock than the recipes explain. Only meaningful when a stock count
-- was posted in the period (counts_posted) - otherwise unrecorded usage simply isn't visible.
create or replace function public.consumption_variance(_outlet uuid, _from timestamptz, _to timestamptz)
returns table (ingredient_id uuid, name text, unit public.base_unit, theoretical_qty numeric, actual_qty numeric, wastage_qty numeric,
               variance_qty numeric, variance_cost_cents numeric, counts_posted boolean)
language plpgsql stable set search_path = '' as $$
begin
  if not public.has_outlet_role(_outlet) then raise exception 'not allowed'; end if;
  return query
  with th as (select * from public.theoretical_consumption(_outlet, _from, _to)),
  ac as (
    select m.ingredient_id,
           -sum(m.qty_base) filter (where m.kind in ('issue', 'wastage', 'count_adjustment', 'adjustment', 'sale_consumption')) as actual,
           -sum(m.qty_base) filter (where m.kind = 'wastage') as waste
    from public.stock_movements m where m.outlet_id = _outlet and m.at >= _from and m.at < _to group by m.ingredient_id
  ),
  posted as (select exists (select 1 from public.stock_counts c where c.outlet_id = _outlet and c.status = 'posted' and c.posted_at >= _from and c.posted_at < _to) as p)
  select i.id, i.name, i.unit, coalesce(th.qty_base, 0), coalesce(ac.actual, 0), coalesce(ac.waste, 0),
         coalesce(ac.actual, 0) - coalesce(th.qty_base, 0),
         (coalesce(ac.actual, 0) - coalesce(th.qty_base, 0)) * (select cost_per_unit_cents from public.ingredient_costs x where x.outlet_id = _outlet and x.ingredient_id = i.id),
         (select p from posted)
  from public.ingredients i left join th on th.ingredient_id = i.id left join ac on ac.ingredient_id = i.id
  where i.org_id = public.outlet_org(_outlet) and (th.qty_base is not null or ac.actual is not null)
  order by i.name;
end;
$$;

-- ---------------------------------------------------------------------------
-- Morning Briefing (all figures counted from records; nothing is predicted)
-- ---------------------------------------------------------------------------
create or replace function public.morning_briefing(_outlet uuid, _day date default (current_date - 1))
returns jsonb language plpgsql stable set search_path = '' as $$
declare _from timestamptz := _day::timestamptz; _to timestamptz := (_day + 1)::timestamptz; _out jsonb;
begin
  if not public.has_outlet_role(_outlet) then raise exception 'not allowed'; end if;
  select jsonb_build_object(
    'day', _day,
    'bills', (select count(*) from public.outlet_bills b where b.outlet_id = _outlet and b.status <> 'void' and b.created_at >= _from and b.created_at < _to),
    'billed_cents', (select coalesce(sum(total_cents), 0) from public.outlet_bills b where b.outlet_id = _outlet and b.status <> 'void' and b.created_at >= _from and b.created_at < _to),
    'collected_cents', (select coalesce(sum(s.paid_cents), 0) from public.bill_settlement s join public.outlet_bills b on b.id = s.bill_id
                         where b.outlet_id = _outlet and b.status <> 'void' and b.created_at >= _from and b.created_at < _to),
    'open_bills_total', (select count(*) from public.outlet_bills b where b.outlet_id = _outlet and b.status = 'open'),
    'top_items', coalesce((select jsonb_agg(t) from (
        select l.name, sum(l.qty) as qty from public.bill_lines l join public.outlet_bills b on b.id = l.bill_id
        where b.outlet_id = _outlet and b.status <> 'void' and b.created_at >= _from and b.created_at < _to
        group by l.name order by sum(l.qty) desc, l.name limit 5) t), '[]'::jsonb),
    'low_stock', coalesce((select jsonb_agg(jsonb_build_object('ingredient', i.name, 'on_hand', a.on_hand, 'reorder_level', a.reorder_level))
        from public.reorder_alerts a join public.ingredients i on i.id = a.ingredient_id where a.outlet_id = _outlet), '[]'::jsonb),
    'expiring_soon', coalesce((select jsonb_agg(jsonb_build_object('ingredient', i.name, 'batch', e.batch_code, 'expiry_date', e.expiry_date, 'qty', e.qty_base))
        from public.expiring_batches e join public.ingredients i on i.id = e.ingredient_id
        where e.outlet_id = _outlet and e.expiry_date <= current_date + 3), '[]'::jsonb),
    'open_purchase_orders', (select count(*) from public.purchase_orders p where p.outlet_id = _outlet and p.status in ('draft', 'approved', 'part_received')),
    'wastage_cents', (select coalesce(sum(-m.qty_base * coalesce(m.unit_cost_cents, 0)), 0) from public.stock_movements m
                      where m.outlet_id = _outlet and m.kind = 'wastage' and m.at >= _from and m.at < _to),
    'menu_items_without_cost', (select count(*) from public.menu_profitability(_outlet) p where not p.cost_complete)
  ) into _out;
  return _out;
end;
$$;
grant execute on function public.expand_version(uuid, numeric, integer), public.theoretical_consumption(uuid, timestamptz, timestamptz),
  public.consumption_variance(uuid, timestamptz, timestamptz), public.morning_briefing(uuid, date) to authenticated;
revoke execute on function public.expand_version(uuid, numeric, integer), public.theoretical_consumption(uuid, timestamptz, timestamptz),
  public.consumption_variance(uuid, timestamptz, timestamptz), public.morning_briefing(uuid, date) from anon, public;
