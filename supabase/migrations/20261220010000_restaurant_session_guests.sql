-- Restaurant sessions, as guests see them.
-- * Guests learn which restaurant runs a session (name, currency, staff accounts) so the app can
--   show "pay <restaurant>" and leave restaurant staff out of the member list.
-- * Only the restaurant adds bills to its sessions. Guests cannot add their own expenses there.
-- Needs public.restaurant_sessions (supabase/manual/01_restaurant_session_bills.sql, already in production).

-- Every restaurant session the signed-in user belongs to, as guest or as restaurant staff.
create or replace function public.my_restaurant_sessions()
returns table (
  group_id uuid,
  restaurant_id uuid,
  restaurant_name text,
  currency text,
  staff_user_ids uuid[]
)
language plpgsql stable security definer set search_path = '' as $$
begin
  -- plpgsql so this file also loads where restaurant_sessions comes from a later migration.
  return query
  select s.group_id, r.id, r.name, r.currency,
    coalesce(
      (select array_agg(m.user_id) from public.restaurant_members m where m.restaurant_id = r.id),
      '{}'::uuid[]
    ) || s.created_by
  from public.restaurant_sessions s
  join public.restaurants r on r.id = s.restaurant_id
  where auth.uid() is not null
    and (public.is_group_member(s.group_id) or public.is_restaurant_member(s.restaurant_id));
end;
$$;
revoke all on function public.my_restaurant_sessions() from public, anon;
grant execute on function public.my_restaurant_sessions() to authenticated;

-- Guests cannot put expenses into a restaurant session; restaurant staff (through the bill RPCs)
-- and the service role still can.
create or replace function public.expenses_restaurant_session_guard()
returns trigger language plpgsql security definer set search_path = '' as $$
declare _restaurant uuid;
begin
  if new.group_id is null or auth.uid() is null then
    return new;
  end if;
  if tg_op = 'UPDATE' and old.group_id is not distinct from new.group_id then
    return new;
  end if;
  select s.restaurant_id into _restaurant from public.restaurant_sessions s where s.group_id = new.group_id;
  if _restaurant is not null and not public.is_restaurant_member(_restaurant) then
    raise exception 'Only the restaurant can add bills to this session' using errcode = '42501';
  end if;
  return new;
end;
$$;

drop trigger if exists expenses_restaurant_session_guard on public.expenses;
create trigger expenses_restaurant_session_guard
  before insert or update of group_id on public.expenses
  for each row execute function public.expenses_restaurant_session_guard();
