-- Restaurants choose the currency their bills are in: Kenyan shillings (KES) or Ugandan shillings (UGX).
-- Money stays integer minor units (cents) whatever the currency.
-- Existing restaurants keep KES. Bills keep the currency they were created in.

alter table public.restaurants
  add column if not exists currency text not null default 'KES';

do $$ begin
  alter table public.restaurants
    add constraint restaurants_currency_check check (currency in ('KES', 'UGX'));
exception when duplicate_object then null;
end $$;

-- Owners and managers change it. Staff cannot.
create or replace function public.set_restaurant_currency(_restaurant_id uuid, _currency text)
returns text language plpgsql security definer set search_path = '' as $$
begin
  if public.restaurant_role_for(_restaurant_id) is null
     or public.restaurant_role_for(_restaurant_id) not in ('owner', 'manager') then
    raise exception 'Only a restaurant owner or manager can change the currency' using errcode = '42501';
  end if;
  if _currency is null or _currency not in ('KES', 'UGX') then
    raise exception 'Currency must be KES or UGX';
  end if;
  update public.restaurants set currency = _currency, updated_at = now() where id = _restaurant_id;
  return _currency;
end;
$$;
revoke all on function public.set_restaurant_currency(uuid, text) from public, anon;
grant execute on function public.set_restaurant_currency(uuid, text) to authenticated;

-- A restaurant bill takes its restaurant's currency. Bill-creation RPCs create the expense
-- first and then set restaurant_id, so this runs on that update as well as on insert.
create or replace function public.expenses_restaurant_currency()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if new.restaurant_id is not null
     and (tg_op = 'INSERT' or old.restaurant_id is distinct from new.restaurant_id) then
    select r.currency into new.currency from public.restaurants r where r.id = new.restaurant_id;
    -- Only while nothing has been paid: a bill's currency never changes under existing payments.
    if tg_op = 'UPDATE' and new.currency is distinct from old.currency and exists (
      select 1 from public.payments p where p.expense_id = new.id
    ) then
      new.currency := old.currency;
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists expenses_restaurant_currency on public.expenses;
create trigger expenses_restaurant_currency
  before insert or update of restaurant_id on public.expenses
  for each row execute function public.expenses_restaurant_currency();
