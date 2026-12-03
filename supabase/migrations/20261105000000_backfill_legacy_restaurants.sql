-- Backfill: give every approved legacy restaurant a Hospitality organisation, outlet and members.
-- Additive. `restaurants`, `restaurant_members`, restaurant sessions, bills and PayHero keep
-- working exactly as before; the outlet only links to the restaurant via legacy_restaurant_id.
--
-- Rules
--   * Only restaurants with status 'approved' that are not linked yet (pending/rejected are skipped).
--   * The organisation is created by the restaurant's earliest owner (or, failing that, earliest
--     manager). A restaurant with neither is skipped and reported with a NOTICE.
--   * Members are copied with the same mapping as adopt_legacy_restaurant:
--     owner -> owner, manager -> manager, staff -> staff. No subscription/plan is created.
--   * Each new organisation gets an audit_log row with action 'backfill_adopt'.
--   * Safe to run again: already-linked restaurants are skipped.
--
-- Undo (service role): select public.undo_legacy_restaurant_backfill();
--   Removes only backfilled organisations nobody has used yet (their audit log holds nothing but
--   the backfill row). Anything already in use is kept and counted as skipped. A single owner can
--   still unlink their own restaurant with public.unlink_legacy_restaurant(<restaurant_id>).
-- Restaurants approved later are not adopted automatically; their owners use adopt_legacy_restaurant.

begin;

create or replace function public.backfill_legacy_restaurants()
returns integer language plpgsql security definer set search_path = '' as $$
declare
  _r public.restaurants;
  _creator uuid;
  _org uuid;
  _outlet uuid;
  _n integer := 0;
begin
  for _r in
    select r.* from public.restaurants r
    where r.status = 'approved'
      and not exists (select 1 from public.outlets o where o.legacy_restaurant_id = r.id)
    order by r.created_at, r.id
    for update of r
  loop
    select m.user_id into _creator
    from public.restaurant_members m
    where m.restaurant_id = _r.id and m.role in ('owner', 'manager')
    order by (m.role = 'owner') desc, m.created_at, m.user_id
    limit 1;

    if _creator is null then
      raise notice 'backfill_legacy_restaurants: skipped restaurant % (%): no owner or manager', _r.id, _r.name;
      continue;
    end if;

    insert into public.organisations (name, created_by) values (_r.name, _creator) returning id into _org;
    insert into public.outlets (org_id, name, legacy_restaurant_id)
      values (_org, _r.name, _r.id) returning id into _outlet;
    insert into public.org_members (org_id, user_id, role)
      select _org, m.user_id,
        case m.role when 'owner' then 'owner'::public.org_role
                    when 'manager' then 'manager'::public.org_role
                    else 'staff'::public.org_role end
      from public.restaurant_members m where m.restaurant_id = _r.id;
    insert into public.audit_log (org_id, outlet_id, actor, action, entity, entity_id, detail)
      values (_org, _outlet, auth.uid(), 'backfill_adopt', 'outlet', _outlet,
              jsonb_build_object('restaurant', _r.id, 'created_by', _creator));
    _n := _n + 1;
  end loop;
  return _n;
end;
$$;

create or replace function public.undo_legacy_restaurant_backfill()
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  _org uuid;
  _outlet uuid;
  _fk record;
  _used boolean;
  _removed integer := 0;
  _kept integer := 0;
begin
  for _org, _outlet in
    select a.org_id, a.outlet_id from public.audit_log a where a.action = 'backfill_adopt'
  loop
    -- Keep any organisation that has been used since: more audit rows, more outlets, or any row
    -- in any other table that references the organisation or its outlet (bills, stock, plans...).
    _used := exists (select 1 from public.audit_log a where a.org_id = _org and a.action <> 'backfill_adopt')
       or (select count(*) from public.outlets o where o.org_id = _org) <> 1;
    if not _used then
      for _fk in
        select c.conrelid::regclass as tbl, a.attname as col, c.confrelid::regclass as target
        from pg_constraint c
        join pg_attribute a on a.attrelid = c.conrelid and a.attnum = c.conkey[1]
        where c.contype = 'f' and array_length(c.conkey, 1) = 1
          and c.confrelid in ('public.organisations'::regclass, 'public.outlets'::regclass)
          and c.conrelid not in ('public.outlets'::regclass, 'public.org_members'::regclass,
                                 'public.audit_log'::regclass)
      loop
        execute format('select exists (select 1 from %s where %I = $1)', _fk.tbl, _fk.col)
          into _used
          using case when _fk.target = 'public.organisations'::regclass then _org else _outlet end;
        exit when _used;
      end loop;
    end if;
    if _used then
      _kept := _kept + 1;
    else
      delete from public.organisations where id = _org;
      _removed := _removed + 1;
    end if;
  end loop;
  return jsonb_build_object('removed', _removed, 'kept', _kept);
end;
$$;

revoke all on function public.backfill_legacy_restaurants(), public.undo_legacy_restaurant_backfill()
  from public, anon, authenticated;
grant execute on function public.backfill_legacy_restaurants(), public.undo_legacy_restaurant_backfill()
  to service_role;

select public.backfill_legacy_restaurants();

commit;
