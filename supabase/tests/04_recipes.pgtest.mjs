import { newUser, as } from "./harness.mjs";

export default async ({ db, t, assert }) => {
  const owner = await newUser(db, "o4");
  const chef = await newUser(db, "chef4");
  const outsider = await newUser(db, "x4");
  const { org_id: org, outlet_id: outlet } = (await as(db, owner, () => db.query("select public.create_organisation('Recipe Co') r"))).rows[0].r;
  const q = (u, sql, p) => as(db, u, () => db.query(sql, p));
  await q(owner, "select public.add_org_member($1,$2,'chef')", [org, chef]);
  const ing = async (name, unit = "g", cost = null) => (await q(owner, "insert into public.ingredients(org_id,name,unit,manual_cost_cents) values ($1,$2,$3,$4) returning id", [org, name, unit, cost])).rows[0].id;
  let beef, bun, sauceIngr, noCost, burger, burgerRecipe, sauce, store, session;
  const cost = async (id) => (await q(owner, "select * from public.menu_profitability($1)", [outlet])).rows.find((r) => r.name === id);

  await t("setup ingredients, store, menu", async () => {
    beef = await ing("Beef", "g", 1.2);          // 1.2 cents per gram
    bun = await ing("Bun", "each", 25);          // 25 cents each
    sauceIngr = await ing("House sauce", "g");   // produced by sub-recipe
    noCost = await ing("Mystery spice", "g");    // no cost known
    store = (await q(owner, "insert into public.stock_locations(outlet_id,name) values ($1,'Store') returning id", [outlet])).rows[0].id;
    burger = (await q(owner, "insert into public.menu_items(org_id,name,price_cents,price_includes_tax,tax_rate_bp) values ($1,'Burger',116000,true,1600) returning id", [org])).rows[0].id;
  });

  await t("only chef/manager/owner can save recipes", async () => {
    await assert.rejects(q(outsider, `select public.save_recipe($1,null,'x','dish',1,$2::jsonb,$3)`, [org, JSON.stringify([{ ingredient_id: beef, qty_base: 1 }]), burger]), /not allowed/);
  });

  await t("sub-recipe cost per base unit uses batch yield", async () => {
    const mayo = await ing("Mayo", "g", 0.5);
    sauce = (await q(chef, `select public.save_recipe($1,null,'House sauce','sub_recipe',900,$2::jsonb,null,$3) id`, [org,
      JSON.stringify([{ ingredient_id: mayo, qty_base: 1000, trim_loss_pct: 0 }]), sauceIngr])).rows[0].id;
    // batch cost 1000g*0.5 = 500c for 900g output -> 0.5556 c/g
    const u = (await q(owner, "select public.unit_cost($1,$2) c", [outlet, sauceIngr])).rows[0].c;
    assert.ok(Math.abs(Number(u) - 500 / 900) < 1e-9);
  });

  await t("dish costing: trim loss, sub-recipe, per portion, contribution excludes tax", async () => {
    burgerRecipe = (await q(chef, `select public.save_recipe($1,null,'Burger','dish',1,$2::jsonb,$3) id`, [org,
      JSON.stringify([{ ingredient_id: beef, qty_base: 150, trim_loss_pct: 20 }, { ingredient_id: bun, qty_base: 1 }, { ingredient_id: sauceIngr, qty_base: 30 }]), burger])).rows[0].id;
    const r = await cost("Burger");
    // beef: 150/0.8=187.5g *1.2 = 225 ; bun 25 ; sauce 30*0.5556=16.667 -> 266.667
    assert.ok(Math.abs(Number(r.cost_per_portion_cents) - (225 + 25 + 30 * 500 / 900)) < 1e-6);
    assert.equal(Number(r.net_price_cents), 100000);           // 116000 / 1.16
    assert.ok(r.cost_complete);
    assert.ok(Math.abs(Number(r.contribution_cents) - (100000 - Number(r.cost_per_portion_cents))) < 1e-6);
  });

  await t("unknown ingredient cost -> cost is null and flagged, never guessed", async () => {
    const m = (await q(owner, "insert into public.menu_items(org_id,name,price_cents) values ($1,'Spicy',50000) returning id", [org])).rows[0].id;
    await q(chef, `select public.save_recipe($1,null,'Spicy','dish',1,$2::jsonb,$3)`, [org, JSON.stringify([{ ingredient_id: noCost, qty_base: 5 }]), m]);
    const r = await cost("Spicy");
    assert.equal(r.cost_per_portion_cents, null);
    assert.equal(r.cost_complete, false);
    assert.deepEqual(r.missing, ["Mystery spice"]);
    assert.equal(r.contribution_cents, null);
  });

  await t("a sub-recipe cannot contain itself (directly or indirectly)", async () => {
    await assert.rejects(q(chef, `select public.save_recipe($1,$2,'House sauce','sub_recipe',900,$3::jsonb)`, [org, sauce,
      JSON.stringify([{ ingredient_id: sauceIngr, qty_base: 10 }])]), /cannot contain itself/);
  });

  await t("saving again makes a new version; old version is preserved", async () => {
    await q(chef, `select public.save_recipe($1,$2,'Burger','dish',1,$3::jsonb)`, [org, burgerRecipe,
      JSON.stringify([{ ingredient_id: beef, qty_base: 200, trim_loss_pct: 20 }, { ingredient_id: bun, qty_base: 1 }])]);
    const v = (await db.query("select count(*)::int n from public.recipe_versions where recipe_id=$1", [burgerRecipe])).rows[0].n;
    assert.equal(v, 2);
    await assert.rejects(q(owner, "update public.recipe_versions set yield_qty = 9", []), /permission denied/);
  });

  await t("sales capture the recipe version in force; history survives later edits", async () => {
    session = (await q(owner, "select public.open_guest_session($1,'T1') id", [outlet])).rows[0].id;
    await q(owner, "select public.add_session_guest($1,'A')", [session]);
    const bill = (await q(owner, `select public.create_outlet_bill($1,$2::jsonb) id`, [session,
      JSON.stringify([{ name: "Burger", qty: 3, unit_price_cents: 116000, menu_item_id: burger }])])).rows[0].id;
    const sold = (await db.query("select rv.version from public.bill_lines l join public.recipe_versions rv on rv.id=l.recipe_version_id where l.bill_id=$1", [bill])).rows[0].version;
    assert.equal(sold, 2);
    // edit recipe again (v3) -> the sold line must still be v2
    await q(chef, `select public.save_recipe($1,$2,'Burger','dish',1,$3::jsonb)`, [org, burgerRecipe, JSON.stringify([{ ingredient_id: beef, qty_base: 50 }])]);
    const still = (await db.query("select rv.version from public.bill_lines l join public.recipe_versions rv on rv.id=l.recipe_version_id where l.bill_id=$1", [bill])).rows[0].version;
    assert.equal(still, 2);
  });

  await t("theoretical consumption = sold qty x the version recorded at sale (v2: 250g beef, 1 bun per burger)", async () => {
    const rows = (await q(owner, "select * from public.theoretical_consumption($1, now() - interval '1 day', now() + interval '1 day')", [outlet])).rows;
    const m = Object.fromEntries(rows.map((r) => [r.ingredient_id, Number(r.qty_base)]));
    assert.equal(m[beef], 3 * 200 / 0.8);
    assert.equal(m[bun], 3);
  });

  await t("variance: actual from the ledger vs theoretical, flagged when no count was posted", async () => {
    await q(owner, "select public.receive_goods($1,$2,$3::jsonb,'key-rcv-00001')", [outlet, store, JSON.stringify([
      { ingredient_id: beef, qty_base: 5000, unit_cost_cents: 1.2 }, { ingredient_id: bun, qty_base: 50, unit_cost_cents: 25 }])]);
    await q(owner, "select public.issue_stock($1,$2,$3,900)", [outlet, store, beef]);   // 900g left the store, recipes explain 750g
    await q(owner, "select public.issue_stock($1,$2,$3,200,'wastage','dropped')", [outlet, store, beef]);
    const rows = (await q(owner, "select * from public.consumption_variance($1, now() - interval '1 day', now() + interval '1 day')", [outlet])).rows;
    const b = rows.find((r) => r.name === "Beef");
    assert.equal(Number(b.theoretical_qty), 750);
    assert.equal(Number(b.actual_qty), 1100);
    assert.equal(Number(b.wastage_qty), 200);
    assert.equal(Number(b.variance_qty), 350);
    assert.equal(b.counts_posted, false);
    assert.ok(Math.abs(Number(b.variance_cost_cents) - 350 * 1.2) < 1e-6);
  });

  await t("morning briefing counts real records only", async () => {
    const today = new Date().toISOString().slice(0, 10);
    const b = (await q(owner, "select public.morning_briefing($1,$2::date) r", [outlet, today])).rows[0].r;
    assert.equal(b.bills, 1);
    assert.equal(Number(b.billed_cents), 348000);
    assert.equal(Number(b.collected_cents), 0);            // nothing was paid, so nothing is claimed as collected
    assert.equal(b.top_items[0].name, "Burger");
    assert.equal(Number(b.wastage_cents), 240);            // 200g * 1.2c
    assert.equal(b.menu_items_without_cost, 1);
  });

  await t("outsiders cannot read costing or briefing", async () => {
    await assert.rejects(q(outsider, "select public.morning_briefing($1)", [outlet]), /not allowed/);
    await assert.rejects(q(outsider, "select * from public.menu_profitability($1)", [outlet]), /not allowed/);
    assert.equal((await q(outsider, "select count(*)::int n from public.recipes")).rows[0].n, 0);
  });
};
