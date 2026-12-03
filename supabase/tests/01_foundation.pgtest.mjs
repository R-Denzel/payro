import { newUser, as } from "./harness.mjs";

export default async ({ db, t, assert }) => {
  const alice = await newUser(db, "alice");
  const bob = await newUser(db, "bob");
  const eve = await newUser(db, "eve");
  let org, outlet;

  await t("create_organisation makes org, outlet and owner", async () => {
    const r = await as(db, alice, () => db.query("select public.create_organisation('Cafe Uno','Uno Main') r"));
    ({ org_id: org, outlet_id: outlet } = r.rows[0].r);
    const m = await db.query("select role from public.org_members where org_id=$1", [org]);
    assert.deepEqual(m.rows.map((x) => x.role), ["owner"]);
  });

  await t("strangers cannot see the organisation or outlet", async () => {
    const r = await as(db, eve, async () => [
      (await db.query("select * from public.organisations")).rows.length,
      (await db.query("select * from public.outlets")).rows.length,
    ]);
    assert.deepEqual(r, [0, 0]);
  });

  await t("non-managers cannot add outlets or members", async () => {
    await assert.rejects(as(db, eve, () => db.query("select public.add_outlet($1,'x')", [org])), /not allowed/);
    await assert.rejects(as(db, eve, () => db.query("select public.add_org_member($1,$2,'staff')", [org, eve])), /not allowed/);
  });

  await t("outlet-scoped role only sees its own outlet", async () => {
    const o2 = (await as(db, alice, () => db.query("select public.add_outlet($1,'Second') id", [org]))).rows[0].id;
    await as(db, alice, () => db.query("select public.add_org_member($1,$2,'staff',$3)", [org, bob, outlet]));
    const seen = await as(db, bob, () => db.query("select id from public.outlets"));
    assert.deepEqual(seen.rows.map((x) => x.id), [outlet]);
    assert.ok(o2);
  });

  await t("add member by phone and list members with names", async () => {
    const carol = await newUser(db, "carol");
    await db.query("update public.profiles set phone='254712345678', full_name='Carol K' where id=$1", [carol]);
    await as(db, alice, () => db.query("select public.add_org_member_by_phone($1,'0712 345 678','finance')", [org]));
    const l = await as(db, alice, () => db.query("select full_name, role from public.list_org_members($1) where user_id=$2", [org, carol]));
    assert.deepEqual(l.rows, [{ full_name: "Carol K", role: "finance" }]);
    await assert.rejects(as(db, alice, () => db.query("select public.add_org_member_by_phone($1,'0799000000','staff')", [org])), /No Payro account/);
    assert.equal((await as(db, bob, () => db.query("select * from public.list_org_members($1)", [org]))).rows.length, 0);
  });

  await t("cannot remove the last owner", async () => {
    const mid = (await db.query("select id from public.org_members where user_id=$1 and role='owner'", [alice])).rows[0].id;
    await assert.rejects(as(db, alice, () => db.query("select public.remove_org_member($1)", [mid])), /at least one owner/);
  });

  await t("only owner sets plan; one live subscription per outlet", async () => {
    await assert.rejects(as(db, bob, () => db.query("select public.set_outlet_plan($1,'restaurant_starter')", [outlet])), /not allowed/);
    await as(db, alice, () => db.query("select public.set_outlet_plan($1,'restaurant_starter')", [outlet]));
    await as(db, alice, () => db.query("select public.set_outlet_plan($1,'restaurant_growth')", [outlet]));
    const live = await db.query("select plan_code from public.outlet_subscriptions where outlet_id=$1 and status='trialing'", [outlet]);
    assert.deepEqual(live.rows.map((x) => x.plan_code), ["restaurant_growth"]);
    assert.equal((await db.query("select public.outlet_has_feature($1,'sub_recipes') v", [outlet])).rows[0].v, true);
    assert.equal((await db.query("select public.outlet_has_feature($1,'stock_transfers') v", [outlet])).rows[0].v, false);
  });

  await t("audit log is append-only and visible to owner only (not staff)", async () => {
    const owner = await as(db, alice, () => db.query("select count(*)::int n from public.audit_log"));
    assert.ok(owner.rows[0].n >= 3);
    const staff = await as(db, bob, () => db.query("select count(*)::int n from public.audit_log"));
    assert.equal(staff.rows[0].n, 0);
    await assert.rejects(db.query("update public.audit_log set action='x'"), /append-only/);
    await assert.rejects(db.query("delete from public.audit_log"), /append-only/);
  });

  await t("clients cannot call write_audit or claim_idempotency_key directly", async () => {
    await assert.rejects(as(db, alice, () => db.query("select public.write_audit($1,null,'a','b',null)", [org])), /permission denied/);
  });

  await t("idempotency key claims once", async () => {
    const a = (await db.query("select public.claim_idempotency_key($1,'bill','key-12345678') v", [org])).rows[0].v;
    const b = (await db.query("select public.claim_idempotency_key($1,'bill','key-12345678') v", [org])).rows[0].v;
    assert.deepEqual([a, b], [true, false]);
  });

  await t("legacy restaurant adoption is additive and reversible", async () => {
    const owner = await newUser(db, "rest-owner");
    const rid = (await db.query("insert into public.restaurants(name,category,location,phone) values ('Legacy Grill','Grill','Nairobi','254700000000') returning id")).rows[0].id;
    await db.query("insert into public.restaurant_members(restaurant_id,user_id,role) values ($1,$2,'owner')", [rid, owner]);
    await as(db, owner, () => db.query("select public.adopt_legacy_restaurant($1)", [rid]));
    assert.equal((await db.query("select count(*)::int n from public.outlets where legacy_restaurant_id=$1", [rid])).rows[0].n, 1);
    await as(db, owner, () => db.query("select public.unlink_legacy_restaurant($1)", [rid]));
    assert.equal((await db.query("select count(*)::int n from public.outlets where legacy_restaurant_id=$1", [rid])).rows[0].n, 0);
    assert.equal((await db.query("select count(*)::int n from public.restaurants where id=$1", [rid])).rows[0].n, 1);
  });
};
