-- Features Payro was missing next to other bill-splitting apps:
--   reminders, editing/deleting a bill before anyone pays, group details and leaving/removing,
--   friends, a note on a payment, and deleting your own account.
-- Additive: new tables, columns and functions; shares_context_with is redefined to include friends.

-- ---------------------------------------------------------------------------
-- Shared helpers
-- ---------------------------------------------------------------------------

-- Phone in the stored form (2547..., 2567...). Bare local numbers are taken as Kenyan.
create or replace function public.normalize_phone(_phone text)
returns text language plpgsql immutable set search_path = '' as $$
declare _d text := regexp_replace(coalesce(_phone, ''), '[^0-9]', '', 'g');
begin
  if _d ~ '^0[0-9]{9}$' then return '254' || substr(_d, 2); end if;
  if _d ~ '^[0-9]{9}$' then return '254' || _d; end if;
  return _d;
end;
$$;

-- What a user still owes, or is still owed, on open bills (optionally only in one group).
create or replace function public.user_open_balance_cents(_user uuid, _group_id uuid default null)
returns bigint language sql stable security definer set search_path = '' as $$
  select coalesce(sum(p.amount_due_cents - p.amount_paid_cents), 0)
  from public.expense_participants p
  join public.expenses e on e.id = p.expense_id
  where e.status = 'open'
    and (_group_id is null or e.group_id = _group_id)
    and p.amount_due_cents > p.amount_paid_cents
    and (p.user_id = _user or e.creator_id = _user);
$$;
revoke all on function public.user_open_balance_cents(uuid, uuid) from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- Reminders
-- ---------------------------------------------------------------------------
create table if not exists public.payment_reminders (
  id uuid primary key default gen_random_uuid(),
  participant_id uuid not null references public.expense_participants(id) on delete cascade,
  expense_id uuid not null references public.expenses(id) on delete cascade,
  from_user uuid not null references public.profiles(id) on delete cascade,
  to_user uuid not null references public.profiles(id) on delete cascade,
  amount_cents bigint not null check (amount_cents > 0),
  created_at timestamptz not null default now()
);
create index if not exists payment_reminders_to_idx on public.payment_reminders (to_user, created_at desc);
create index if not exists payment_reminders_from_idx on public.payment_reminders (from_user, created_at desc);
alter table public.payment_reminders enable row level security;
revoke all on public.payment_reminders from anon, authenticated;
grant select on public.payment_reminders to authenticated;
drop policy if exists "reminders visible to sender and recipient" on public.payment_reminders;
create policy "reminders visible to sender and recipient" on public.payment_reminders
  for select to authenticated using (from_user = auth.uid() or to_user = auth.uid());

-- The bill's creator (or the restaurant, for a restaurant bill) reminds someone who still owes.
-- At most one reminder per share every 12 hours.
create or replace function public.send_payment_reminder(_participant_id uuid)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
  _p public.expense_participants;
  _e public.expenses;
  _left bigint;
  _id uuid;
  _from_name text;
begin
  if auth.uid() is null then raise exception 'Sign in required' using errcode = '42501'; end if;
  select * into _p from public.expense_participants where id = _participant_id;
  if not found then raise exception 'Share not found'; end if;
  select * into _e from public.expenses where id = _p.expense_id;
  if _e.creator_id <> auth.uid()
     and not (_e.restaurant_id is not null and public.is_restaurant_member(_e.restaurant_id)) then
    raise exception 'Only the person who added this bill can send reminders' using errcode = '42501';
  end if;
  if _p.user_id is null then
    raise exception 'This person has no Payro account. Send them the payment link instead.';
  end if;
  if _p.user_id = auth.uid() then raise exception 'You cannot remind yourself'; end if;
  _left := _p.amount_due_cents - _p.amount_paid_cents;
  if _left <= 0 then raise exception 'This share is already paid'; end if;
  if exists (
    select 1 from public.payment_reminders r
    where r.participant_id = _participant_id and r.created_at > now() - interval '12 hours'
  ) then
    raise exception 'A reminder was already sent in the last 12 hours';
  end if;

  insert into public.payment_reminders (participant_id, expense_id, from_user, to_user, amount_cents)
  values (_p.id, _e.id, auth.uid(), _p.user_id, _left) returning id into _id;
  update public.expense_participants set status = 'reminded'
  where id = _p.id and status = 'pending';

  select coalesce(nullif(r.name, ''), nullif(pr.full_name, ''), 'Someone') into _from_name
  from public.profiles pr left join public.restaurants r on r.id = _e.restaurant_id
  where pr.id = auth.uid();
  insert into public.notifications (user_id, kind, title, body, data)
  values (
    _p.user_id, 'reminder', 'Payment reminder',
    _from_name || ' reminded you to pay ' || _e.currency || ' ' ||
      to_char(_left / 100.0, 'FM999,999,999,990.00') || ' for ' || _e.merchant,
    jsonb_build_object('expense_id', _e.id, 'participant_id', _p.id, 'reminder_id', _id)
  );
  return _id;
end;
$$;
revoke all on function public.send_payment_reminder(uuid) from public, anon;
grant execute on function public.send_payment_reminder(uuid) to authenticated;

-- ---------------------------------------------------------------------------
-- Edit or delete a bill, only while nobody else has paid anything on it
-- ---------------------------------------------------------------------------
create or replace function public.assert_expense_editable(_expense_id uuid)
returns public.expenses language plpgsql security definer set search_path = '' as $$
declare _e public.expenses;
begin
  select * into _e from public.expenses where id = _expense_id for update;
  if not found then raise exception 'Bill not found'; end if;
  if _e.creator_id <> auth.uid() then
    raise exception 'Only the person who added this bill can change it' using errcode = '42501';
  end if;
  if _e.restaurant_id is not null then
    raise exception 'Restaurant bills are changed from the restaurant portal';
  end if;
  if exists (select 1 from public.payments pay where pay.expense_id = _expense_id)
     or exists (
       select 1 from public.expense_participants p
       where p.expense_id = _expense_id and p.amount_paid_cents > 0
         and (p.user_id is null or p.user_id <> _e.creator_id)
     ) then
    raise exception 'Someone has already paid towards this bill, so it can no longer be changed';
  end if;
  return _e;
end;
$$;
revoke all on function public.assert_expense_editable(uuid) from public, anon, authenticated;

create or replace function public.update_expense(
  _expense_id uuid, _expense jsonb, _items jsonb, _participants jsonb
) returns uuid language plpgsql security definer set search_path = '' as $$
declare
  _uid uuid := auth.uid();
  _e public.expenses;
  _subtotal bigint := coalesce((_expense ->> 'subtotal_cents')::bigint, 0);
  _service bigint := coalesce((_expense ->> 'service_cents')::bigint, 0);
  _tax bigint := coalesce((_expense ->> 'tax_cents')::bigint, 0);
  _total bigint := coalesce((_expense ->> 'total_cents')::bigint, 0);
  _item_ids uuid[] := '{}';
  _item jsonb;
  _p jsonb;
  _p_user uuid;
  _p_due bigint;
  _row_id uuid;
  _idx int;
  _due_sum bigint;
begin
  if _uid is null then raise exception 'Not signed in' using errcode = '42501'; end if;
  _e := public.assert_expense_editable(_expense_id);
  if _total <= 0 then raise exception 'Total must be greater than zero'; end if;
  if _subtotal + _service + _tax <> _total then
    raise exception 'Subtotal + service + tax must equal total';
  end if;
  if jsonb_array_length(coalesce(_participants, '[]'::jsonb)) = 0 then
    raise exception 'Add at least one person to split with';
  end if;
  select coalesce(sum((p ->> 'amount_due_cents')::bigint), 0) into _due_sum
  from jsonb_array_elements(_participants) p;
  if _due_sum <> _total then
    raise exception 'Shares (%) must add up to the total (%)', _due_sum, _total;
  end if;

  update public.expenses set
    merchant = coalesce(nullif(trim(_expense ->> 'merchant'), ''), merchant),
    category = coalesce(nullif(_expense ->> 'category', ''), category),
    subtotal_cents = _subtotal, service_cents = _service, tax_cents = _tax, total_cents = _total,
    split_mode = coalesce(nullif(_expense ->> 'split_mode', ''), split_mode::text)::public.split_mode,
    status = 'open'
  where id = _expense_id;

  delete from public.expense_items where expense_id = _expense_id;
  delete from public.expense_participants where expense_id = _expense_id;

  for _item in select * from jsonb_array_elements(coalesce(_items, '[]'::jsonb)) loop
    insert into public.expense_items (expense_id, name, price_cents, qty)
    values (
      _expense_id, coalesce(nullif(trim(_item ->> 'name'), ''), 'Item'),
      (_item ->> 'price_cents')::bigint, greatest(coalesce((_item ->> 'qty')::int, 1), 1)
    ) returning id into _row_id;
    _item_ids := _item_ids || _row_id;
  end loop;

  for _p in select * from jsonb_array_elements(_participants) loop
    _p_user := nullif(_p ->> 'user_id', '')::uuid;
    _p_due := (_p ->> 'amount_due_cents')::bigint;
    if _p_user is not null and _p_user <> _uid then
      if _e.group_id is not null then
        if not exists (select 1 from public.group_members where group_id = _e.group_id and user_id = _p_user) then
          raise exception 'Everyone in the split must be a member of the group';
        end if;
      elsif not public.shares_context_with(_p_user) then
        raise exception 'You can only split with people you share a group with';
      end if;
    end if;
    insert into public.expense_participants (
      expense_id, user_id, guest_name, guest_phone, share_weight,
      amount_due_cents, amount_paid_cents, status
    ) values (
      _expense_id, _p_user,
      case when _p_user is null then nullif(trim(_p ->> 'guest_name'), '') end,
      case when _p_user is null then nullif(trim(_p ->> 'guest_phone'), '') end,
      coalesce((_p ->> 'share_weight')::numeric, 1),
      _p_due,
      case when _p_user = _uid then _p_due else 0 end,
      case when _p_user = _uid or _p_due = 0 then 'paid' else 'pending' end::public.participant_status
    ) returning id into _row_id;
    for _idx in select (value)::int from jsonb_array_elements_text(coalesce(_p -> 'item_indexes', '[]'::jsonb)) loop
      if _idx < 0 or _idx >= coalesce(array_length(_item_ids, 1), 0) then
        raise exception 'Invalid item index %', _idx;
      end if;
      insert into public.item_claims (item_id, participant_id)
      values (_item_ids[_idx + 1], _row_id) on conflict do nothing;
    end loop;
  end loop;

  perform public.refresh_expense_status(_expense_id);
  return _expense_id;
end;
$$;
revoke all on function public.update_expense(uuid, jsonb, jsonb, jsonb) from public, anon;
grant execute on function public.update_expense(uuid, jsonb, jsonb, jsonb) to authenticated;

create or replace function public.delete_expense(_expense_id uuid)
returns void language plpgsql security definer set search_path = '' as $$
begin
  perform public.assert_expense_editable(_expense_id);
  delete from public.payment_reminders where expense_id = _expense_id;
  delete from public.expenses where id = _expense_id;
end;
$$;
revoke all on function public.delete_expense(uuid) from public, anon;
grant execute on function public.delete_expense(uuid) to authenticated;

-- ---------------------------------------------------------------------------
-- Groups: description, edit, leave, remove a member, delete
-- ---------------------------------------------------------------------------
alter table public.groups add column if not exists description text;

create or replace function public.update_group(
  _group_id uuid, _name text, _emoji text default null, _description text default null
) returns void language plpgsql security definer set search_path = '' as $$
begin
  if not public.is_group_admin(_group_id) then
    raise exception 'Only group admins can edit the group' using errcode = '42501';
  end if;
  if nullif(trim(_name), '') is null then raise exception 'Enter a group name'; end if;
  update public.groups set
    name = left(trim(_name), 80),
    emoji = coalesce(nullif(trim(_emoji), ''), emoji),
    description = nullif(left(trim(coalesce(_description, '')), 500), '')
  where id = _group_id;
end;
$$;
revoke all on function public.update_group(uuid, text, text, text) from public, anon;
grant execute on function public.update_group(uuid, text, text, text) to authenticated;

-- Removes a member who has nothing left to pay or collect in the group.
-- If the last admin leaves, the longest-standing member becomes admin; an empty group is deleted.
create or replace function public.remove_member_internal(_group_id uuid, _user uuid)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if public.user_open_balance_cents(_user, _group_id) > 0 then
    raise exception 'Settle all open bills in this group first';
  end if;
  delete from public.group_members where group_id = _group_id and user_id = _user;
  if not exists (select 1 from public.group_members where group_id = _group_id) then
    delete from public.groups where id = _group_id;
  elsif not exists (select 1 from public.group_members where group_id = _group_id and role = 'admin') then
    update public.group_members set role = 'admin'
    where group_id = _group_id and user_id = (
      select user_id from public.group_members where group_id = _group_id order by joined_at limit 1
    );
  end if;
end;
$$;
revoke all on function public.remove_member_internal(uuid, uuid) from public, anon, authenticated;

create or replace function public.leave_group(_group_id uuid)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if not public.is_group_member(_group_id) then
    raise exception 'You are not in this group' using errcode = '42501';
  end if;
  perform public.remove_member_internal(_group_id, auth.uid());
end;
$$;
revoke all on function public.leave_group(uuid) from public, anon;
grant execute on function public.leave_group(uuid) to authenticated;

create or replace function public.remove_group_member(_group_id uuid, _user_id uuid)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if not public.is_group_admin(_group_id) then
    raise exception 'Only group admins can remove members' using errcode = '42501';
  end if;
  if _user_id = auth.uid() then raise exception 'Use Leave group to remove yourself'; end if;
  perform public.remove_member_internal(_group_id, _user_id);
end;
$$;
revoke all on function public.remove_group_member(uuid, uuid) from public, anon;
grant execute on function public.remove_group_member(uuid, uuid) to authenticated;

-- Deletes a group with no open bills. Settled bills stay visible to the people on them.
create or replace function public.delete_group(_group_id uuid)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if not public.is_group_admin(_group_id) then
    raise exception 'Only group admins can delete the group' using errcode = '42501';
  end if;
  if exists (select 1 from public.expenses e where e.group_id = _group_id and e.status = 'open') then
    raise exception 'This group still has open bills. Settle or delete them first.';
  end if;
  delete from public.groups where id = _group_id;
end;
$$;
revoke all on function public.delete_group(uuid) from public, anon;
grant execute on function public.delete_group(uuid) to authenticated;

-- ---------------------------------------------------------------------------
-- Friends
-- ---------------------------------------------------------------------------
create table if not exists public.friendships (
  user_id uuid not null references public.profiles(id) on delete cascade,
  friend_id uuid not null references public.profiles(id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (user_id, friend_id),
  check (user_id <> friend_id)
);
create index if not exists friendships_friend_idx on public.friendships (friend_id);
alter table public.friendships enable row level security;
revoke all on public.friendships from anon, authenticated;
grant select on public.friendships to authenticated;
drop policy if exists "own friendships" on public.friendships;
create policy "own friendships" on public.friendships
  for select to authenticated using (user_id = auth.uid() or friend_id = auth.uid());

create or replace function public.add_friend_by_phone(_phone text)
returns uuid language plpgsql security definer set search_path = '' as $$
declare _friend uuid;
begin
  if auth.uid() is null then raise exception 'Sign in required' using errcode = '42501'; end if;
  select id into _friend from public.profiles where phone = public.normalize_phone(_phone);
  if _friend is null then
    raise exception 'No Payro account uses % yet. Ask them to sign up first.', _phone using errcode = 'P0002';
  end if;
  if _friend = auth.uid() then raise exception 'That is your own number'; end if;
  insert into public.friendships (user_id, friend_id) values (auth.uid(), _friend) on conflict do nothing;
  return _friend;
end;
$$;
revoke all on function public.add_friend_by_phone(text) from public, anon;
grant execute on function public.add_friend_by_phone(text) to authenticated;

create or replace function public.remove_friend(_friend_id uuid)
returns void language sql security definer set search_path = '' as $$
  delete from public.friendships where user_id = auth.uid() and friend_id = _friend_id;
$$;
revoke all on function public.remove_friend(uuid) from public, anon;
grant execute on function public.remove_friend(uuid) to authenticated;

-- Friends (either direction) now count as people you can see and split with.
create or replace function public.shares_context_with(_other uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select _other = auth.uid()
    or exists (
      select 1 from public.group_members a
      join public.group_members b on a.group_id = b.group_id
      where a.user_id = auth.uid() and b.user_id = _other
    )
    or exists (
      select 1 from public.expense_participants p
      join public.expenses e on e.id = p.expense_id
      where (e.creator_id = auth.uid() and p.user_id = _other)
         or (e.creator_id = _other and p.user_id = auth.uid())
    )
    or exists (
      select 1 from public.friendships f
      where (f.user_id = auth.uid() and f.friend_id = _other)
         or (f.user_id = _other and f.friend_id = auth.uid())
    );
$$;

-- ---------------------------------------------------------------------------
-- A note on a payment (the payer's own words, e.g. "sent from my wife's phone")
-- ---------------------------------------------------------------------------
alter table public.payments add column if not exists note text;

create or replace function public.set_payment_note(_payment_id uuid, _note text)
returns void language plpgsql security definer set search_path = '' as $$
begin
  update public.payments set note = nullif(left(trim(coalesce(_note, '')), 280), '')
  where id = _payment_id and payer_id = auth.uid();
  if not found then raise exception 'Payment not found' using errcode = '42501'; end if;
end;
$$;
revoke all on function public.set_payment_note(uuid, text) from public, anon;
grant execute on function public.set_payment_note(uuid, text) to authenticated;

-- ---------------------------------------------------------------------------
-- Delete my account
-- ---------------------------------------------------------------------------
alter table public.profiles add column if not exists deleted_at timestamptz;

-- Refused while money is still open, or while the user is the only owner of a restaurant.
-- Personal details are wiped; bills other people rely on keep a "Deleted user" entry.
-- Sign-in is removed: the auth user is deleted, or banned and stripped where other rows still need it.
create or replace function public.delete_my_account()
returns void language plpgsql security definer set search_path = '' as $$
declare _uid uuid := auth.uid(); _g uuid;
begin
  if _uid is null then raise exception 'Sign in required' using errcode = '42501'; end if;
  if public.user_open_balance_cents(_uid) > 0 then
    raise exception 'Settle all open bills (what you owe and what you are owed) before deleting your account';
  end if;
  if exists (
    select 1 from public.restaurant_members m
    where m.user_id = _uid and m.role = 'owner'
      and not exists (
        select 1 from public.restaurant_members o
        where o.restaurant_id = m.restaurant_id and o.role = 'owner' and o.user_id <> _uid
      )
  ) then
    raise exception 'You are the only owner of a restaurant. Add another owner or contact Payro support first.';
  end if;

  delete from public.friendships where user_id = _uid or friend_id = _uid;
  delete from public.notifications where user_id = _uid;
  delete from public.restaurant_members where user_id = _uid;
  -- Leave every group (an emptied group is removed; a new admin is picked where needed).
  for _g in select gm.group_id from public.group_members gm where gm.user_id = _uid loop
    perform public.remove_member_internal(_g, _uid);
  end loop;

  update public.profiles set
    full_name = 'Deleted user', phone = null, mpesa_number = null, avatar_url = null,
    deleted_at = now()
  where id = _uid;

  -- Shares on other people's bills keep a name once the profile link goes.
  update public.expense_participants set guest_name = coalesce(guest_name, 'Deleted user')
  where user_id = _uid;

  begin
    delete from auth.users where id = _uid;
  exception when foreign_key_violation or restrict_violation then
    -- Bills or payments still point at this profile: keep the row, remove everything personal.
    update auth.users set email = null, phone = null, raw_user_meta_data = '{}'::jsonb where id = _uid;
    begin
      execute 'update auth.users set banned_until = ''infinity'' where id = $1' using _uid;
      execute 'delete from auth.identities where user_id = $1' using _uid;
      execute 'delete from auth.sessions where user_id = $1' using _uid;
    exception when undefined_column or undefined_table then
      null; -- Not a full Supabase auth schema (tests).
    end;
  when insufficient_privilege then
    -- The database role can't touch auth here; the app signs out any profile marked deleted.
    null;
  end;
end;
$$;
revoke all on function public.delete_my_account() from public, anon;
grant execute on function public.delete_my_account() to authenticated;
