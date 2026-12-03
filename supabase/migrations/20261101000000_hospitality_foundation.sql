-- Payro Hospitality, phase 1: foundation.
-- Organisation -> property (optional) -> outlet, memberships/roles, per-outlet subscriptions,
-- audit log, idempotency keys. Purely additive: no existing table is altered or dropped.
-- Money is integer minor units (cents), as elsewhere in Payro.

-- ---------------------------------------------------------------------------
-- Enums
-- ---------------------------------------------------------------------------
create type public.org_role as enum ('owner', 'manager', 'finance', 'procurement', 'chef', 'staff', 'viewer');
create type public.outlet_kind as enum ('restaurant', 'bar', 'cafe', 'kitchen', 'room_service', 'other');
create type public.property_kind as enum ('standalone', 'hotel');
create type public.subscription_status as enum ('trialing', 'active', 'past_due', 'expired', 'cancelled');

-- ---------------------------------------------------------------------------
-- Organisation / property / outlet
-- ---------------------------------------------------------------------------
create table public.organisations (
  id uuid primary key default gen_random_uuid(),
  name text not null check (length(trim(name)) > 0),
  country text not null default 'KE',
  currency text not null default 'KES',
  created_by uuid not null default auth.uid() references auth.users (id) on delete restrict,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table public.properties (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organisations (id) on delete cascade,
  name text not null check (length(trim(name)) > 0),
  kind public.property_kind not null default 'standalone',
  address text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index properties_org_idx on public.properties (org_id);

create table public.outlets (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organisations (id) on delete cascade,
  property_id uuid references public.properties (id) on delete set null,
  name text not null check (length(trim(name)) > 0),
  kind public.outlet_kind not null default 'restaurant',
  currency text not null default 'KES',
  timezone text not null default 'Africa/Nairobi',
  -- Optional, additive link to a legacy restaurant-portal record. Nothing in `restaurants` is changed.
  legacy_restaurant_id uuid unique references public.restaurants (id) on delete set null,
  active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index outlets_org_idx on public.outlets (org_id);
create index outlets_property_idx on public.outlets (property_id);

create trigger organisations_updated_at before update on public.organisations
  for each row execute function public.set_updated_at();
create trigger properties_updated_at before update on public.properties
  for each row execute function public.set_updated_at();
create trigger outlets_updated_at before update on public.outlets
  for each row execute function public.set_updated_at();

-- Membership. outlet_id null = access to every outlet of the organisation.
create table public.org_members (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organisations (id) on delete cascade,
  user_id uuid not null references auth.users (id) on delete cascade,
  role public.org_role not null default 'staff',
  outlet_id uuid references public.outlets (id) on delete cascade,
  created_at timestamptz not null default now()
);
create unique index org_members_unique_idx
  on public.org_members (org_id, user_id, coalesce(outlet_id, '00000000-0000-0000-0000-000000000000'::uuid));
create index org_members_user_idx on public.org_members (user_id);

-- ---------------------------------------------------------------------------
-- Access helpers (security definer, so RLS policies do not recurse)
-- ---------------------------------------------------------------------------
create or replace function public.is_org_member(_org uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.org_members m where m.org_id = _org and m.user_id = auth.uid());
$$;

-- True when the caller holds one of `_roles` for the organisation (org-wide row, i.e. outlet_id null).
create or replace function public.has_org_role(_org uuid, _roles public.org_role[])
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.org_members m
    where m.org_id = _org and m.user_id = auth.uid() and m.outlet_id is null and m.role = any (_roles)
  );
$$;

-- True when the caller may act on `_outlet` with one of `_roles`: either an org-wide role,
-- or a role scoped to that outlet. `_roles` null means any membership.
create or replace function public.has_outlet_role(_outlet uuid, _roles public.org_role[] default null)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (
    select 1
    from public.outlets o
    join public.org_members m on m.org_id = o.org_id
    where o.id = _outlet and m.user_id = auth.uid()
      and (m.outlet_id is null or m.outlet_id = o.id)
      and (_roles is null or m.role = any (_roles))
  );
$$;

create or replace function public.outlet_org(_outlet uuid)
returns uuid language sql stable security definer set search_path = '' as $$
  select org_id from public.outlets where id = _outlet;
$$;

revoke all on function public.is_org_member(uuid), public.has_org_role(uuid, public.org_role[]),
  public.has_outlet_role(uuid, public.org_role[]), public.outlet_org(uuid) from public, anon;
grant execute on function public.is_org_member(uuid), public.has_org_role(uuid, public.org_role[]),
  public.has_outlet_role(uuid, public.org_role[]), public.outlet_org(uuid) to authenticated;

-- ---------------------------------------------------------------------------
-- Plans and per-outlet subscriptions
-- ---------------------------------------------------------------------------
create table public.plans (
  code text primary key,
  segment text not null check (segment in ('restaurant', 'hotel')),
  name text not null,
  monthly_price_cents bigint not null check (monthly_price_cents >= 0),
  price_is_minimum boolean not null default false,
  max_outlets integer,          -- null = not capped here (negotiated)
  max_stock_locations integer,
  max_users integer,
  max_pos_terminals integer,
  features text[] not null default '{}'
);

-- Prices are in KES cents (KES 3,999 = 399900). Source: Payro Hospitality addendum, section 6.
insert into public.plans (code, segment, name, monthly_price_cents, price_is_minimum, max_outlets, max_stock_locations, max_users, max_pos_terminals, features) values
  ('restaurant_starter', 'restaurant', 'Restaurant Starter', 399900, false, 1, 1, 5, 3,
    array['guest_profiles','table_sessions','equal_item_split','basic_procurement','basic_inventory','recipes_costing','basic_wastage','basic_menu_performance']),
  ('restaurant_growth', 'restaurant', 'Restaurant Growth', 799900, false, 3, 8, 20, 10,
    array['guest_profiles','table_sessions','equal_item_split','custom_allocations','guest_groups_advanced','advanced_inventory','batch_recipes','sub_recipes','theoretical_consumption','variance','supplier_price_comparison','expiry_reorder_alerts','menu_engineering','approval_workflows','recipes_costing']),
  ('restaurant_enterprise', 'restaurant', 'Restaurant Enterprise', 1499900, false, null, null, 60, 30,
    array['guest_profiles','table_sessions','equal_item_split','custom_allocations','guest_groups_advanced','advanced_inventory','batch_recipes','sub_recipes','theoretical_consumption','variance','supplier_price_comparison','expiry_reorder_alerts','menu_engineering','approval_workflows','recipes_costing','central_procurement','stock_transfers','consolidated_reporting','advanced_permissions']),
  ('hotel_essential', 'hotel', 'Hotel Essential', 799900, false, 3, null, 20, 10,
    array['guest_profiles','guest_groups','shared_bills','procurement','inventory','recipes_costing','theoretical_consumption']),
  ('hotel_professional', 'hotel', 'Hotel Professional', 1499900, false, 8, null, 60, 25,
    array['guest_profiles','guest_groups','shared_bills','custom_allocations','procurement','advanced_inventory','recipes_costing','theoretical_consumption','variance','menu_engineering','stock_transfers','consolidated_reporting']),
  ('hotel_enterprise', 'hotel', 'Hotel Enterprise', 2999900, true, null, null, null, null,
    array['guest_profiles','guest_groups','shared_bills','custom_allocations','procurement','advanced_inventory','recipes_costing','theoretical_consumption','variance','menu_engineering','stock_transfers','consolidated_reporting','central_procurement','advanced_permissions']);

alter table public.plans enable row level security;
create policy "plans readable by signed-in users" on public.plans for select to authenticated using (true);
grant select on public.plans to authenticated;

-- One live subscription per outlet. Billing is per subscribed outlet; collecting payment is NOT
-- implemented yet, so a row here records the plan an outlet has selected, not a paid invoice.
create table public.outlet_subscriptions (
  id uuid primary key default gen_random_uuid(),
  outlet_id uuid not null references public.outlets (id) on delete cascade,
  plan_code text not null references public.plans (code),
  status public.subscription_status not null default 'trialing',
  period_start date not null default current_date,
  period_end date,
  created_by uuid default auth.uid() references auth.users (id) on delete set null,
  created_at timestamptz not null default now()
);
create unique index outlet_subscriptions_one_live_idx
  on public.outlet_subscriptions (outlet_id) where status in ('trialing', 'active', 'past_due');
create index outlet_subscriptions_outlet_idx on public.outlet_subscriptions (outlet_id);

-- Plan code of the outlet's live subscription, or null. Historical records stay readable regardless.
create or replace function public.outlet_plan(_outlet uuid)
returns text language sql stable security definer set search_path = '' as $$
  select plan_code from public.outlet_subscriptions
  where outlet_id = _outlet and status in ('trialing', 'active', 'past_due')
    and (period_end is null or period_end >= current_date)
  limit 1;
$$;

create or replace function public.outlet_has_feature(_outlet uuid, _feature text)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.plans p where p.code = public.outlet_plan(_outlet) and _feature = any (p.features)
  );
$$;
revoke all on function public.outlet_plan(uuid), public.outlet_has_feature(uuid, text) from public, anon;
grant execute on function public.outlet_plan(uuid), public.outlet_has_feature(uuid, text) to authenticated;

-- ---------------------------------------------------------------------------
-- Audit log (append-only) and idempotency keys
-- ---------------------------------------------------------------------------
create table public.audit_log (
  id bigint generated always as identity primary key,
  org_id uuid not null references public.organisations (id) on delete cascade,
  outlet_id uuid references public.outlets (id) on delete set null,
  actor uuid default auth.uid(),
  action text not null,
  entity text not null,
  entity_id uuid,
  detail jsonb not null default '{}'::jsonb,
  at timestamptz not null default now()
);
create index audit_log_org_at_idx on public.audit_log (org_id, at desc);
create index audit_log_entity_idx on public.audit_log (entity, entity_id);

-- Single write path. Callers are other security-definer functions; clients cannot call it directly.
create or replace function public.write_audit(
  _org uuid, _outlet uuid, _action text, _entity text, _entity_id uuid, _detail jsonb default '{}'::jsonb
) returns void language sql security definer set search_path = '' as $$
  insert into public.audit_log (org_id, outlet_id, actor, action, entity, entity_id, detail)
  values (_org, _outlet, auth.uid(), _action, _entity, _entity_id, coalesce(_detail, '{}'::jsonb));
$$;
revoke all on function public.write_audit(uuid, uuid, text, text, uuid, jsonb) from public, anon, authenticated;

-- Append-only. The only permitted changes are the cascades from deleting the owning organisation
-- (row removed once the organisation is gone) or an outlet (outlet_id set to null).
create or replace function public.audit_log_immutable()
returns trigger language plpgsql as $fn$
begin
  if tg_op = 'DELETE' then
    if exists (select 1 from public.organisations where id = old.org_id) then
      raise exception 'audit_log is append-only';
    end if;
    return old;
  end if;
  if new.outlet_id is null and old.outlet_id is not null
     and (new.id, new.org_id, new.actor, new.action, new.entity, new.entity_id, new.detail, new.at)
         is not distinct from (old.id, old.org_id, old.actor, old.action, old.entity, old.entity_id, old.detail, old.at) then
    return new;
  end if;
  raise exception 'audit_log is append-only';
end;
$fn$;
create trigger audit_log_no_update before update or delete on public.audit_log
  for each row execute function public.audit_log_immutable();

create table public.idempotency_keys (
  org_id uuid not null references public.organisations (id) on delete cascade,
  scope text not null,
  key text not null check (length(key) between 8 and 200),
  request_hash text,
  response jsonb,
  created_at timestamptz not null default now(),
  primary key (org_id, scope, key)
);

-- Claim a key. Returns true if the caller is first (proceed), false if already used (replay: skip the work).
create or replace function public.claim_idempotency_key(_org uuid, _scope text, _key text, _hash text default null)
returns boolean language plpgsql security definer set search_path = '' as $$
declare _n integer;
begin
  insert into public.idempotency_keys (org_id, scope, key, request_hash)
  values (_org, _scope, _key, _hash) on conflict do nothing;
  get diagnostics _n = row_count;
  return _n = 1;
end;
$$;
revoke all on function public.claim_idempotency_key(uuid, text, text, text) from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- RLS
-- ---------------------------------------------------------------------------
alter table public.organisations enable row level security;
alter table public.properties enable row level security;
alter table public.outlets enable row level security;
alter table public.org_members enable row level security;
alter table public.outlet_subscriptions enable row level security;
alter table public.audit_log enable row level security;
alter table public.idempotency_keys enable row level security;

create policy "members read organisation" on public.organisations for select to authenticated
  using (public.is_org_member(id));
create policy "owners manage organisation" on public.organisations for update to authenticated
  using (public.has_org_role(id, array['owner']::public.org_role[]))
  with check (public.has_org_role(id, array['owner']::public.org_role[]));

create policy "members read properties" on public.properties for select to authenticated
  using (public.is_org_member(org_id));
create policy "managers write properties" on public.properties for all to authenticated
  using (public.has_org_role(org_id, array['owner','manager']::public.org_role[]))
  with check (public.has_org_role(org_id, array['owner','manager']::public.org_role[]));

create policy "members read outlets" on public.outlets for select to authenticated
  using (public.has_outlet_role(id));
create policy "managers update outlets" on public.outlets for update to authenticated
  using (public.has_org_role(org_id, array['owner','manager']::public.org_role[]))
  with check (public.has_org_role(org_id, array['owner','manager']::public.org_role[]));

create policy "members read memberships" on public.org_members for select to authenticated
  using (user_id = auth.uid() or public.has_org_role(org_id, array['owner','manager']::public.org_role[]));

create policy "members read subscriptions" on public.outlet_subscriptions for select to authenticated
  using (public.has_outlet_role(outlet_id, array['owner','manager','finance']::public.org_role[]));

create policy "finance read audit" on public.audit_log for select to authenticated
  using (public.has_org_role(org_id, array['owner','manager','finance']::public.org_role[]));
-- idempotency_keys: no policies, so clients cannot read or write it.

grant select on public.organisations, public.properties, public.outlets, public.org_members,
  public.outlet_subscriptions, public.audit_log to authenticated;
grant update (name, country, currency) on public.organisations to authenticated;
grant insert, update, delete on public.properties to authenticated;
grant update (name, kind, property_id, timezone, active) on public.outlets to authenticated;

-- ---------------------------------------------------------------------------
-- RPCs
-- ---------------------------------------------------------------------------
-- Create an organisation with a first outlet; the caller becomes the owner.
create or replace function public.create_organisation(
  _name text, _outlet_name text default null, _outlet_kind public.outlet_kind default 'restaurant'
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare _org uuid; _outlet uuid;
begin
  if auth.uid() is null then raise exception 'not signed in'; end if;
  insert into public.organisations (name, created_by) values (trim(_name), auth.uid()) returning id into _org;
  insert into public.outlets (org_id, name, kind)
    values (_org, coalesce(nullif(trim(_outlet_name), ''), trim(_name)), _outlet_kind) returning id into _outlet;
  insert into public.org_members (org_id, user_id, role) values (_org, auth.uid(), 'owner');
  perform public.write_audit(_org, _outlet, 'create', 'organisation', _org, jsonb_build_object('name', _name));
  return jsonb_build_object('org_id', _org, 'outlet_id', _outlet);
end;
$$;

create or replace function public.add_outlet(
  _org uuid, _name text, _kind public.outlet_kind default 'restaurant', _property uuid default null
) returns uuid language plpgsql security definer set search_path = '' as $$
declare _outlet uuid;
begin
  if not public.has_org_role(_org, array['owner','manager']::public.org_role[]) then
    raise exception 'not allowed';
  end if;
  if _property is not null and not exists (select 1 from public.properties where id = _property and org_id = _org) then
    raise exception 'property does not belong to this organisation';
  end if;
  insert into public.outlets (org_id, property_id, name, kind) values (_org, _property, trim(_name), _kind)
    returning id into _outlet;
  perform public.write_audit(_org, _outlet, 'create', 'outlet', _outlet, jsonb_build_object('name', _name));
  return _outlet;
end;
$$;

-- Grant a role to an existing user (looked up by their Payro profile id).
create or replace function public.add_org_member(
  _org uuid, _user uuid, _role public.org_role, _outlet uuid default null
) returns uuid language plpgsql security definer set search_path = '' as $$
declare _id uuid;
begin
  if not public.has_org_role(_org, array['owner','manager']::public.org_role[]) then
    raise exception 'not allowed';
  end if;
  if _role = 'owner' and not public.has_org_role(_org, array['owner']::public.org_role[]) then
    raise exception 'only an owner can grant owner';
  end if;
  if _outlet is not null and public.outlet_org(_outlet) is distinct from _org then
    raise exception 'outlet does not belong to this organisation';
  end if;
  insert into public.org_members (org_id, user_id, role, outlet_id) values (_org, _user, _role, _outlet)
    on conflict do nothing returning id into _id;
  perform public.write_audit(_org, _outlet, 'grant', 'org_member', _id,
    jsonb_build_object('user', _user, 'role', _role));
  return _id;
end;
$$;

create or replace function public.remove_org_member(_member uuid)
returns void language plpgsql security definer set search_path = '' as $$
declare _m public.org_members;
begin
  select * into _m from public.org_members where id = _member;
  if not found then return; end if;
  if not public.has_org_role(_m.org_id, array['owner','manager']::public.org_role[]) then
    raise exception 'not allowed';
  end if;
  if _m.role = 'owner' and (
    select count(*) from public.org_members where org_id = _m.org_id and role = 'owner' and outlet_id is null
  ) <= 1 then
    raise exception 'an organisation must keep at least one owner';
  end if;
  delete from public.org_members where id = _member;
  perform public.write_audit(_m.org_id, _m.outlet_id, 'revoke', 'org_member', _member,
    jsonb_build_object('user', _m.user_id, 'role', _m.role));
end;
$$;

-- Choose a plan for one outlet. Records the selection only; no payment is taken.
create or replace function public.set_outlet_plan(_outlet uuid, _plan text)
returns uuid language plpgsql security definer set search_path = '' as $$
declare _org uuid := public.outlet_org(_outlet); _id uuid; _p public.plans;
begin
  if _org is null or not public.has_org_role(_org, array['owner']::public.org_role[]) then
    raise exception 'not allowed';
  end if;
  select * into _p from public.plans where code = _plan;
  if not found then raise exception 'unknown plan'; end if;
  update public.outlet_subscriptions set status = 'cancelled', period_end = current_date
    where outlet_id = _outlet and status in ('trialing', 'active', 'past_due');
  insert into public.outlet_subscriptions (outlet_id, plan_code, status) values (_outlet, _plan, 'trialing')
    returning id into _id;
  perform public.write_audit(_org, _outlet, 'set_plan', 'outlet_subscription', _id, jsonb_build_object('plan', _plan));
  return _id;
end;
$$;

-- Additive, reversible link of a legacy restaurant to a new organisation + outlet.
-- Only the caller (an owner/manager of the restaurant) can do it. `restaurants` rows are untouched.
-- To reverse: select public.unlink_legacy_restaurant(<restaurant_id>) (deletes the new outlet/org rows only).
create or replace function public.adopt_legacy_restaurant(_restaurant uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare _r public.restaurants; _org uuid; _outlet uuid;
begin
  if public.restaurant_role_for(_restaurant) not in ('owner', 'manager') then raise exception 'not allowed'; end if;
  if exists (select 1 from public.outlets where legacy_restaurant_id = _restaurant) then
    raise exception 'already linked';
  end if;
  select * into _r from public.restaurants where id = _restaurant;
  insert into public.organisations (name, created_by) values (_r.name, auth.uid()) returning id into _org;
  insert into public.outlets (org_id, name, legacy_restaurant_id) values (_org, _r.name, _restaurant) returning id into _outlet;
  insert into public.org_members (org_id, user_id, role)
    select _org, m.user_id,
      case m.role when 'owner' then 'owner'::public.org_role when 'manager' then 'manager'::public.org_role else 'staff'::public.org_role end
    from public.restaurant_members m where m.restaurant_id = _restaurant;
  perform public.write_audit(_org, _outlet, 'adopt', 'outlet', _outlet, jsonb_build_object('restaurant', _restaurant));
  return jsonb_build_object('org_id', _org, 'outlet_id', _outlet);
end;
$$;

create or replace function public.unlink_legacy_restaurant(_restaurant uuid)
returns void language plpgsql security definer set search_path = '' as $$
declare _o public.outlets;
begin
  select * into _o from public.outlets where legacy_restaurant_id = _restaurant;
  if not found then return; end if;
  if not public.has_org_role(_o.org_id, array['owner']::public.org_role[]) then raise exception 'not allowed'; end if;
  if exists (select 1 from public.outlets where org_id = _o.org_id and id <> _o.id) then
    delete from public.outlets where id = _o.id;
  else
    delete from public.organisations where id = _o.org_id;
  end if;
end;
$$;

revoke all on function public.create_organisation(text, text, public.outlet_kind),
  public.add_outlet(uuid, text, public.outlet_kind, uuid),
  public.add_org_member(uuid, uuid, public.org_role, uuid), public.remove_org_member(uuid),
  public.set_outlet_plan(uuid, text), public.adopt_legacy_restaurant(uuid),
  public.unlink_legacy_restaurant(uuid) from public, anon;
grant execute on function public.create_organisation(text, text, public.outlet_kind),
  public.add_outlet(uuid, text, public.outlet_kind, uuid),
  public.add_org_member(uuid, uuid, public.org_role, uuid), public.remove_org_member(uuid),
  public.set_outlet_plan(uuid, text), public.adopt_legacy_restaurant(uuid),
  public.unlink_legacy_restaurant(uuid) to authenticated;

-- Same as add_org_member, but finds the person by the phone number on their Payro profile.
create or replace function public.add_org_member_by_phone(
  _org uuid, _phone text, _role public.org_role, _outlet uuid default null
) returns uuid language plpgsql security definer set search_path = '' as $$
declare _digits text := regexp_replace(coalesce(_phone, ''), '\D', '', 'g'); _user uuid;
begin
  if not public.has_org_role(_org, array['owner','manager']::public.org_role[]) then raise exception 'not allowed'; end if;
  if _digits ~ '^0\d{9}$' then _digits := '254' || substr(_digits, 2);
  elsif _digits ~ '^\d{9}$' then _digits := '254' || _digits; end if;
  select id into _user from public.profiles where phone = _digits;
  if _user is null then raise exception 'No Payro account uses that phone number yet. Ask them to sign up first.'; end if;
  return public.add_org_member(_org, _user, _role, _outlet);
end;
$$;

-- Members of an organisation with their names, for owners and managers.
create or replace function public.list_org_members(_org uuid)
returns table (member_id uuid, user_id uuid, full_name text, phone text, role public.org_role, outlet_id uuid)
language sql stable security definer set search_path = '' as $$
  select m.id, m.user_id, p.full_name, p.phone, m.role, m.outlet_id
  from public.org_members m left join public.profiles p on p.id = m.user_id
  where m.org_id = _org and public.has_org_role(_org, array['owner','manager']::public.org_role[])
  order by m.created_at;
$$;

revoke all on function public.add_org_member_by_phone(uuid, text, public.org_role, uuid), public.list_org_members(uuid) from public, anon;
grant execute on function public.add_org_member_by_phone(uuid, text, public.org_role, uuid), public.list_org_members(uuid) to authenticated;
