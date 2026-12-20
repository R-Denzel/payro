import { newUser, as } from "./harness.mjs";

export default async ({ db, t, assert }) => {
  // On main this table comes from supabase/manual/01 (applied by hand in production).
  await db.exec(`
    create table if not exists public.restaurant_sessions (
      restaurant_id uuid not null references public.restaurants(id) on delete cascade,
      group_id uuid not null unique references public.groups(id) on delete cascade,
      created_by uuid not null references auth.users(id) on delete restrict,
      created_at timestamptz not null default now(),
      primary key (restaurant_id, group_id)
    );
  `);
  const staff = await newUser(db, "rs-staff");
  const guest = await newUser(db, "rs-guest");
  const outsider = await newUser(db, "rs-outsider");
  for (const u of [staff, guest, outsider])
    await db.query("insert into public.profiles(id, full_name) values ($1, 'Guest') on conflict do nothing", [u]);
  const rid = (await db.query(
    "insert into public.restaurants(name,category,location,phone,status,currency) values ('Java House','Restaurant','Nairobi','254700000001','approved','KES') returning id",
  )).rows[0].id;
  await db.query("insert into public.restaurant_members(restaurant_id,user_id,role) values ($1,$2,'owner')", [rid, staff]);
  const gid = (await db.query("insert into public.groups(name, created_by) values ('Table 7', $1) returning id", [staff])).rows[0].id;
  await db.query("insert into public.restaurant_sessions(restaurant_id, group_id, created_by) values ($1,$2,$3)", [rid, gid, staff]);
  await db.query("insert into public.group_members(group_id, user_id, role) values ($1,$2,'member')", [gid, guest]);
  const plain = (await db.query("insert into public.groups(name, created_by) values ('Friends', $1) returning id", [guest])).rows[0].id;

  const expense = (groupId) => ({
    group_id: groupId, merchant: "Snacks", currency: "KES",
    subtotal_cents: 1000, service_cents: 0, tax_cents: 0, total_cents: 1000, split_mode: "equal",
  });

  await t("guests see which restaurant runs their session, and its staff", async () => {
    const r = await as(db, guest, () => db.query("select * from public.my_restaurant_sessions()"));
    assert.equal(r.rows.length, 1);
    assert.equal(r.rows[0].group_id, gid);
    assert.equal(r.rows[0].restaurant_name, "Java House");
    assert.ok(r.rows[0].staff_user_ids.includes(staff));
    assert.ok(!r.rows[0].staff_user_ids.includes(guest));
  });

  await t("people outside the session see nothing", async () => {
    const r = await as(db, outsider, () => db.query("select * from public.my_restaurant_sessions()"));
    assert.equal(r.rows.length, 0);
  });

  await t("a guest cannot add an expense to a restaurant session", async () => {
    await assert.rejects(
      as(db, guest, () => db.query("select public.create_expense($1::jsonb, '[]'::jsonb, $2::jsonb)", [
        JSON.stringify(expense(gid)),
        JSON.stringify([{ user_id: guest, amount_due_cents: 1000 }]),
      ])),
      /Only the restaurant/,
    );
  });

  await t("a guest cannot move an expense into a restaurant session", async () => {
    const e = (await db.query("insert into public.expenses(creator_id, merchant, group_id) values ($1,'Mine',$2) returning id", [guest, plain])).rows[0].id;
    await assert.rejects(
      as(db, guest, () => db.query("update public.expenses set group_id=$1 where id=$2", [gid, e])),
      /Only the restaurant|permission|row-level/,
    );
  });

  await t("guests still add expenses to their ordinary groups", async () => {
    const r = await as(db, guest, () => db.query("select public.create_expense($1::jsonb, '[]'::jsonb, $2::jsonb) id", [
      JSON.stringify(expense(plain)),
      JSON.stringify([{ user_id: guest, amount_due_cents: 1000 }]),
    ]));
    assert.ok(r.rows[0].id);
  });

  await t("restaurant staff can still add bills to the session", async () => {
    const r = await as(db, staff, () => db.query("select public.create_expense($1::jsonb, '[]'::jsonb, $2::jsonb) id", [
      JSON.stringify(expense(gid)),
      JSON.stringify([{ user_id: guest, amount_due_cents: 1000 }]),
    ]));
    assert.ok(r.rows[0].id);
  });
};
