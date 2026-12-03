-- Restaurant sessions, session bills and session invites.
-- Folded from supabase/manual/01_restaurant_session_bills.sql,
-- 02_restaurant_session_invites.sql, 03_allow_pending_restaurant_sessions.sql and the
-- invite parts of 04_restaurant_receipt_items_and_guest_lookup.sql. Each function is
-- in its final (last applied) form: pending restaurants may create sessions and share
-- invites; publishing a bill still requires an approved restaurant.
-- Idempotent, so it is safe on a database where the manual SQL already ran.

begin;

create table if not exists public.restaurant_sessions (
  restaurant_id uuid not null references public.restaurants(id) on delete cascade,
  group_id uuid not null unique references public.groups(id) on delete cascade,
  created_by uuid not null references auth.users(id) on delete restrict,
  created_at timestamptz not null default now(),
  primary key (restaurant_id, group_id)
);

alter table public.restaurant_sessions enable row level security;
grant select on public.restaurant_sessions to authenticated;
drop policy if exists "restaurant members read their sessions" on public.restaurant_sessions;
create policy "restaurant members read their sessions"
  on public.restaurant_sessions for select to authenticated
  using (public.is_restaurant_member(restaurant_id));

create or replace function public.create_restaurant_session(_restaurant_id uuid, _name text)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  _group_id uuid;
begin
  if auth.uid() is null then
    raise exception 'Sign in required' using errcode = '42501';
  end if;

  if not public.is_restaurant_member(_restaurant_id) then
    raise exception 'You are not a member of this restaurant' using errcode = '42501';
  end if;

  if not exists (
    select 1
    from public.restaurants r
    where r.id = _restaurant_id
      and r.status in ('pending', 'approved')
  ) then
    raise exception 'This restaurant account is not eligible to create sessions' using errcode = '42501';
  end if;

  if nullif(trim(_name), '') is null then
    raise exception 'Enter a name for this session';
  end if;

  insert into public.groups (name, created_by)
  values (trim(_name), auth.uid())
  returning id into _group_id;

  insert into public.restaurant_sessions (restaurant_id, group_id, created_by)
  values (_restaurant_id, _group_id, auth.uid());

  return _group_id;
end;
$$;

revoke all on function public.create_restaurant_session(uuid, text) from public, anon;
grant execute on function public.create_restaurant_session(uuid, text) to authenticated;

create or replace function public.create_restaurant_bill(
  _restaurant_id uuid,
  _group_id uuid,
  _merchant text,
  _total_cents bigint,
  _participants jsonb
) returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  _expense_id uuid;
begin
  if auth.uid() is null then
    raise exception 'Sign in required' using errcode = '42501';
  end if;

  if not public.is_restaurant_member(_restaurant_id)
     or public.restaurant_role_for(_restaurant_id) not in ('owner', 'manager') then
    raise exception 'Only a restaurant owner or manager can publish a bill' using errcode = '42501';
  end if;

  if not exists (
    select 1 from public.restaurants r
    where r.id = _restaurant_id and r.status = 'approved'
  ) then
    raise exception 'Restaurant approval is required before publishing bills' using errcode = '42501';
  end if;

  if not public.is_group_member(_group_id) then
    raise exception 'You are not a member of this session' using errcode = '42501';
  end if;
  if not exists (select 1 from public.restaurant_sessions s
                 where s.restaurant_id = _restaurant_id and s.group_id = _group_id) then
    raise exception 'This session does not belong to this restaurant' using errcode = '42501';
  end if;

  if nullif(trim(_merchant), '') is null or _total_cents is null or _total_cents <= 0 then
    raise exception 'Enter a bill description and a valid total';
  end if;
  if _total_cents % 100 <> 0 then
    raise exception 'Restaurant bill totals must be in whole Kenyan shillings for M-Pesa';
  end if;
  if jsonb_typeof(coalesce(_participants, '[]'::jsonb)) is distinct from 'array' then
    raise exception 'Guest shares must be sent as a list';
  end if;
  if jsonb_array_length(coalesce(_participants, '[]'::jsonb)) = 0 then
    raise exception 'Add at least one guest share';
  end if;
  if exists (
    select 1 from jsonb_array_elements(_participants) as participant(value)
    where coalesce(participant.value ->> 'amount_due_cents', '') !~ '^[0-9]+$'
  ) then
    raise exception 'Each guest share needs a valid amount';
  end if;
  if exists (
    select 1 from jsonb_array_elements(_participants) as participant(value)
    where (participant.value ->> 'amount_due_cents')::bigint <= 0
       or (participant.value ->> 'amount_due_cents')::bigint % 100 <> 0
  ) then
    raise exception 'Each restaurant share must be a positive whole-shilling amount';
  end if;
  if (select sum((participant.value ->> 'amount_due_cents')::bigint)
      from jsonb_array_elements(_participants) as participant(value)) <> _total_cents then
    raise exception 'Guest shares must add up to the restaurant bill total';
  end if;
  if exists (
    select 1 from jsonb_array_elements(coalesce(_participants, '[]'::jsonb)) as participant(value)
    where nullif(participant.value ->> 'user_id', '')::uuid = auth.uid()
  ) then
    raise exception 'The restaurant account cannot be included as a guest share';
  end if;

  _expense_id := public.create_expense(
    jsonb_build_object(
      'group_id', _group_id,
      'merchant', trim(_merchant),
      'category', 'Dining',
      'currency', 'KES',
      'subtotal_cents', _total_cents,
      'service_cents', 0,
      'tax_cents', 0,
      'total_cents', _total_cents,
      'split_mode', 'equal'
    ),
    '[]'::jsonb,
    coalesce(_participants, '[]'::jsonb)
  );

  update public.expenses
  set restaurant_id = _restaurant_id
  where id = _expense_id;

  return _expense_id;
end;
$$;

revoke all on function public.create_restaurant_bill(uuid, uuid, text, bigint, jsonb)
  from public, anon;
grant execute on function public.create_restaurant_bill(uuid, uuid, text, bigint, jsonb)
  to authenticated;

create table if not exists public.restaurant_session_invites (
  id uuid primary key default gen_random_uuid(),
  restaurant_id uuid not null,
  group_id uuid not null,
  token_hash text not null unique,
  created_by uuid not null references auth.users(id) on delete cascade,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default now() + interval '14 days',
  revoked_at timestamptz,
  use_count integer not null default 0 check (use_count >= 0),
  max_uses integer not null default 100 check (max_uses > 0),
  foreign key (restaurant_id, group_id)
    references public.restaurant_sessions(restaurant_id, group_id) on delete cascade
);

alter table public.restaurant_session_invites enable row level security;
revoke all on public.restaurant_session_invites from anon, authenticated;
revoke all on public.restaurant_session_invites from public;

-- A new token replaces earlier active links for the same session.
create or replace function public.create_restaurant_session_invite(_group_id uuid)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  _restaurant_id uuid;
  _token text;
begin
  if auth.uid() is null then
    raise exception 'Sign in required' using errcode = '42501';
  end if;

  select s.restaurant_id into _restaurant_id
  from public.restaurant_sessions s
  where s.group_id = _group_id
  for update;

  if _restaurant_id is null
     or not public.is_restaurant_member(_restaurant_id)
     or not public.is_group_admin(_group_id) then
    raise exception 'Only a session administrator can create its invite' using errcode = '42501';
  end if;

  update public.restaurant_session_invites
  set revoked_at = now()
  where group_id = _group_id and revoked_at is null;

  _token := translate(
    rtrim(encode(extensions.gen_random_bytes(32), 'base64'), '='),
    '+/', '-_'
  );

  insert into public.restaurant_session_invites (
    restaurant_id, group_id, token_hash, created_by
  ) values (
    _restaurant_id, _group_id,
    encode(extensions.digest(convert_to(_token, 'UTF8'), 'sha256'), 'hex'),
    auth.uid()
  );

  return _token;
end;
$$;

revoke all on function public.create_restaurant_session_invite(uuid) from public, anon;
grant execute on function public.create_restaurant_session_invite(uuid) to authenticated;

-- Public preview exposes only the session and restaurant names, never member data.
create or replace function public.get_restaurant_session_invite(_token text)
returns table (session_name text, restaurant_name text, expires_at timestamptz)
language sql
stable
security definer
set search_path = ''
as $$
  select g.name, r.name, i.expires_at
  from public.restaurant_session_invites i
  join public.groups g on g.id = i.group_id
  join public.restaurants r on r.id = i.restaurant_id
  where i.token_hash = encode(extensions.digest(convert_to(_token, 'UTF8'), 'sha256'), 'hex')
    and i.revoked_at is null
    and i.expires_at > now()
    and i.use_count < i.max_uses
    and r.status in ('pending', 'approved')
  limit 1;
$$;
revoke all on function public.get_restaurant_session_invite(text) from public;
grant execute on function public.get_restaurant_session_invite(text) to anon, authenticated;

-- Joining is authenticated and serialized per invite so its usage cap cannot be raced.
create or replace function public.join_restaurant_session(_token text)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  _invite public.restaurant_session_invites%rowtype;
  _rows integer;
begin
  if auth.uid() is null then
    raise exception 'Sign in to join this session' using errcode = '42501';
  end if;
  if _token is null or length(_token) > 100 then
    raise exception 'This session invite is invalid or expired';
  end if;

  select * into _invite
  from public.restaurant_session_invites i
  where i.token_hash = encode(extensions.digest(convert_to(_token, 'UTF8'), 'sha256'), 'hex')
  for update;

  if not found or _invite.revoked_at is not null or _invite.expires_at <= now()
     or _invite.use_count >= _invite.max_uses
     or not exists (
       select 1 from public.restaurants r
       where r.id = _invite.restaurant_id and r.status in ('pending', 'approved')
     ) then
    raise exception 'This session invite is invalid or expired';
  end if;

  insert into public.group_members (group_id, user_id, role)
  values (_invite.group_id, auth.uid(), 'member')
  on conflict (group_id, user_id) do nothing;
  get diagnostics _rows = row_count;

  if _rows > 0 then
    update public.restaurant_session_invites
    set use_count = use_count + 1
    where id = _invite.id;
  end if;
  return _invite.group_id;
end;
$$;
revoke all on function public.join_restaurant_session(text) from public, anon;
grant execute on function public.join_restaurant_session(text) to authenticated;

commit;
