import { newUser, as } from "./harness.mjs";

export default async ({ db, t, assert }) => {
  const owner = await newUser(db, "rc-owner");
  const staff = await newUser(db, "rc-staff");
  const stranger = await newUser(db, "rc-stranger");
  for (const u of [owner, staff, stranger])
    await db.query("insert into public.profiles(id) values ($1) on conflict do nothing", [u]);
  const rid = (
    await db.query(
      "insert into public.restaurants(name,category,location,phone,status) values ('Kampala Grill','Restaurant','Kampala','256700000000','approved') returning id",
    )
  ).rows[0].id;
  await db.query(
    "insert into public.restaurant_members(restaurant_id,user_id,role) values ($1,$2,'owner'),($1,$3,'staff')",
    [rid, owner, staff],
  );

  await t("restaurants default to KES", async () => {
    const r = await db.query("select currency from public.restaurants where id=$1", [rid]);
    assert.equal(r.rows[0].currency, "KES");
  });

  await t("only owners and managers can change the currency", async () => {
    await assert.rejects(as(db, staff, () => db.query("select public.set_restaurant_currency($1,'UGX')", [rid])), /owner or manager/);
    await assert.rejects(as(db, stranger, () => db.query("select public.set_restaurant_currency($1,'UGX')", [rid])), /owner or manager/);
    await assert.rejects(as(db, owner, () => db.query("select public.set_restaurant_currency($1,'USD')", [rid])), /KES or UGX/);
    await as(db, owner, () => db.query("select public.set_restaurant_currency($1,'UGX')", [rid]));
    const r = await db.query("select currency from public.restaurants where id=$1", [rid]);
    assert.equal(r.rows[0].currency, "UGX");
  });

  await t("a new restaurant bill takes the restaurant's currency", async () => {
    // Bill RPCs create the expense in KES, then attach it to the restaurant.
    const e = (await db.query("insert into public.expenses(creator_id,merchant,currency,total_cents) values ($1,'Bill','KES',500000) returning id", [owner])).rows[0].id;
    await db.query("update public.expenses set restaurant_id=$1 where id=$2", [rid, e]);
    assert.equal((await db.query("select currency from public.expenses where id=$1", [e])).rows[0].currency, "UGX");
    const e2 = (await db.query("insert into public.expenses(creator_id,merchant,restaurant_id,total_cents) values ($1,'Bill 2',$2,100) returning currency", [owner, rid])).rows[0];
    assert.equal(e2.currency, "UGX");
  });

  await t("bills that are not restaurant bills are untouched", async () => {
    const r = (await db.query("insert into public.expenses(creator_id,merchant,currency) values ($1,'Lunch','KES') returning currency", [owner])).rows[0];
    assert.equal(r.currency, "KES");
  });
};
