import { newUser, as } from "./harness.mjs";

export default async ({ db, t, assert }) => {
  const owner = await newUser(db, "o3");
  const chef = await newUser(db, "chef3");
  const outsider = await newUser(db, "x3");
  const { org_id: org, outlet_id: outlet } = (await as(db, owner, () => db.query("select public.create_organisation('Kitchen Co') r"))).rows[0].r;
  const q = (u, sql, p) => as(db, u, () => db.query(sql, p));
  await q(owner, "select public.add_org_member($1,$2,'chef')", [org, chef]);
  let sup, flour, milk, store, kitchen, po, grn;
  const bal = async (loc, ing) => Number((await db.query("select coalesce(sum(qty_base),0) v from public.stock_movements where location_id=$1 and ingredient_id=$2", [loc, ing])).rows[0].v);

  await t("set up supplier, ingredients, locations", async () => {
    sup = (await q(owner, "insert into public.suppliers(org_id,name) values ($1,'Unga Ltd') returning id", [org])).rows[0].id;
    flour = (await q(owner, "insert into public.ingredients(org_id,name,unit) values ($1,'Flour','g') returning id", [org])).rows[0].id;
    milk = (await q(owner, "insert into public.ingredients(org_id,name,unit,track_expiry) values ($1,'Milk','ml',true) returning id", [org])).rows[0].id;
    store = (await q(owner, "insert into public.stock_locations(outlet_id,name) values ($1,'Dry store') returning id", [outlet])).rows[0].id;
    kitchen = (await q(owner, "insert into public.stock_locations(outlet_id,name,kind) values ($1,'Kitchen','kitchen') returning id", [outlet])).rows[0].id;
    await assert.rejects(q(outsider, "insert into public.suppliers(org_id,name) values ($1,'Evil')", [org]), /row-level security/);
  });

  await t("PO needs approval before goods can be received", async () => {
    po = (await q(owner, `select public.create_purchase_order($1,$2,$3::jsonb) id`, [outlet, sup,
      JSON.stringify([{ ingredient_id: flour, qty_base: 20000, unit_cost_cents: 0.25 }, { ingredient_id: milk, qty_base: 10000, unit_cost_cents: 0.12 }])])).rows[0].id;
    await assert.rejects(q(owner, `select public.receive_goods($1,$2,$3::jsonb,'key-grn-0001',$4)`, [outlet, store,
      JSON.stringify([{ ingredient_id: flour, qty_base: 5000, unit_cost_cents: 0.25 }]), po]), /must be approved/);
    await assert.rejects(q(chef, "select public.approve_purchase_order($1)", [po]), /not allowed/);
    await q(owner, "select public.approve_purchase_order($1)", [po]);
  });

  await t("partial receipt: movements written, PO part_received, replay is idempotent", async () => {
    const lines = JSON.stringify([{ ingredient_id: flour, qty_base: 5000, unit_cost_cents: 0.25 },
      { ingredient_id: milk, qty_base: 10000, unit_cost_cents: 0.12, batch_code: "M-01", expiry_date: "2027-01-10" }]);
    grn = (await q(owner, "select public.receive_goods($1,$2,$3::jsonb,'key-grn-0001',$4) id", [outlet, store, lines, po])).rows[0].id;
    const again = (await q(owner, "select public.receive_goods($1,$2,$3::jsonb,'key-grn-0001',$4) id", [outlet, store, lines, po])).rows[0].id;
    assert.equal(grn, again);
    assert.equal(await bal(store, flour), 5000);
    assert.equal(await bal(store, milk), 10000);
    assert.equal((await db.query("select status from public.purchase_orders where id=$1", [po])).rows[0].status, "part_received");
    assert.equal((await db.query("select count(*)::int n from public.stock_batches")).rows[0].n, 1);
  });

  await t("final receipt completes the PO", async () => {
    await q(owner, `select public.receive_goods($1,$2,$3::jsonb,'key-grn-0002',$4)`, [outlet, store,
      JSON.stringify([{ ingredient_id: flour, qty_base: 15000, unit_cost_cents: 0.30 }]), po]);
    assert.equal((await db.query("select status from public.purchase_orders where id=$1", [po])).rows[0].status, "received");
    // latest receipt cost wins
    const c = (await db.query("select cost_per_unit_cents c from public.ingredient_costs where outlet_id=$1 and ingredient_id=$2", [outlet, flour])).rows[0].c;
    assert.equal(Number(c), 0.30);
  });

  await t("issue cannot take stock below zero; ledger sums correctly", async () => {
    await q(chef, "select public.issue_stock($1,$2,$3,2000)", [outlet, store, flour]);
    assert.equal(await bal(store, flour), 18000);
    await assert.rejects(q(chef, "select public.issue_stock($1,$2,$3,999999)", [outlet, store, flour]), /only 18000 on hand/);
  });

  await t("wastage requires a reason and reduces stock", async () => {
    await assert.rejects(q(chef, "select public.issue_stock($1,$2,$3,500,'wastage')", [outlet, store, milk]), /needs a reason/);
    await q(chef, "select public.issue_stock($1,$2,$3,500,'wastage','spilled')", [outlet, store, milk]);
    assert.equal(await bal(store, milk), 9500);
  });

  await t("transfer moves stock between locations of the same outlet", async () => {
    await q(chef, "select public.transfer_stock($1,$2,$3,$4,3000)", [outlet, store, kitchen, flour]);
    assert.equal(await bal(store, flour), 15000);
    assert.equal(await bal(kitchen, flour), 3000);
    await assert.rejects(q(chef, "select public.transfer_stock($1,$2,$2,$3,1)", [outlet, store, flour]), /different locations/);
  });

  await t("stock count posts adjustments and only managers can post", async () => {
    const c = (await q(chef, "select public.start_stock_count($1,$2) id", [outlet, store])).rows[0].id;
    await q(chef, "select public.set_count_line($1,$2,14000)", [c, flour]);
    await assert.rejects(q(chef, "select public.post_stock_count($1)", [c]), /not allowed/);
    assert.equal(Number((await q(owner, "select public.post_stock_count($1) n", [c])).rows[0].n), 1);
    assert.equal(await bal(store, flour), 14000);
    await assert.rejects(q(owner, "select public.post_stock_count($1)", [c]), /already posted/);
  });

  await t("ledger is append-only for everyone", async () => {
    await assert.rejects(db.query("update public.stock_movements set qty_base = 1"), /append-only/);
    await assert.rejects(db.query("delete from public.stock_movements"), /append-only/);
    await assert.rejects(q(owner, "insert into public.stock_movements(outlet_id,location_id,ingredient_id,kind,qty_base) values ($1,$2,$3,'adjustment',5)", [outlet, store, flour]), /permission denied/);
  });

  await t("reorder alerts and expiring batches are derived from the ledger", async () => {
    await q(owner, "insert into public.ingredient_levels(outlet_id,ingredient_id,reorder_level) values ($1,$2,20000)", [outlet, flour]);
    const a = (await db.query("select on_hand from public.reorder_alerts where outlet_id=$1", [outlet])).rows;
    assert.equal(a.length, 1);
    assert.equal(Number(a[0].on_hand), 17000); // 14000 store + 3000 kitchen
    const e = (await db.query("select qty_base from public.expiring_batches where outlet_id=$1", [outlet])).rows;
    assert.equal(e.length, 1);
  });

  await t("plan stock-location cap is enforced (Starter = 1)", async () => {
    const { outlet_id: o2 } = (await q(owner, "select public.create_organisation('Cap Cafe') r")).rows[0].r;
    await q(owner, "select public.set_outlet_plan($1,'restaurant_starter')", [o2]);
    await q(owner, "insert into public.stock_locations(outlet_id,name) values ($1,'One')", [o2]);
    await assert.rejects(q(owner, "insert into public.stock_locations(outlet_id,name) values ($1,'Two')", [o2]), /allows 1 stock location/);
  });

  await t("outsiders see no stock", async () => {
    assert.equal((await q(outsider, "select count(*)::int n from public.stock_movements")).rows[0].n, 0);
    await assert.rejects(q(outsider, "select public.issue_stock($1,$2,$3,1)", [outlet, store, flour]), /not allowed/);
  });
};
