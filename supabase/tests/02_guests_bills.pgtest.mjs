import { newUser, as, asAnon } from "./harness.mjs";

export default async ({ db, t, assert }) => {
  const owner = await newUser(db, "o2");
  const outsider = await newUser(db, "x2");
  const { org_id: org, outlet_id: outlet } = (await as(db, owner, () => db.query("select public.create_organisation('Bistro') r"))).rows[0].r;
  const q = (u, sql, p) => as(db, u, () => db.query(sql, p));
  let session, token, bill, g1, g2, g3, lines;

  await t("split_cents never loses a cent", async () => {
    const r = (await db.query("select public.split_cents(10000, array[1,1,1]::numeric[]) v")).rows[0].v;
    assert.equal(r.reduce((a, b) => a + Number(b), 0), 10000);
    assert.deepEqual(r.map(Number).sort(), [3333, 3333, 3334]);
    const w = (await db.query("select public.split_cents(1001, array[3,1]::numeric[]) v")).rows[0].v.map(Number);
    assert.equal(w[0] + w[1], 1001);
  });

  await t("staff opens a session, bill is created with correct totals", async () => {
    session = (await q(owner, "select public.open_guest_session($1,'T4') id", [outlet])).rows[0].id;
    token = (await db.query("select join_token from public.guest_sessions where id=$1", [session])).rows[0].join_token;
    bill = (await q(owner, `select public.create_outlet_bill($1,
      '[{"name":"Burger","qty":2,"unit_price_cents":150000},{"name":"Salad","qty":1,"unit_price_cents":90000},{"name":"Wine","qty":1,"unit_price_cents":210000}]'::jsonb,
      30000, 60000, 80000, 0) id`, [session])).rows[0].id;
    const b = (await db.query("select subtotal_cents, total_cents from public.outlet_bills where id=$1", [bill])).rows[0];
    assert.equal(Number(b.subtotal_cents), 600000);
    assert.equal(Number(b.total_cents), 600000 - 30000 + 60000 + 80000);
    lines = (await db.query("select id, name from public.bill_lines where bill_id=$1", [bill])).rows;
  });

  await t("guests join by QR token without an account", async () => {
    g1 = (await asAnon(db, () => db.query("select public.guest_join($1,'Amina','0711') id", [token]))).rows[0].id;
    g2 = (await asAnon(db, () => db.query("select public.guest_join($1,'Brian') id", [token]))).rows[0].id;
    g3 = (await asAnon(db, () => db.query("select public.guest_join($1,'Cate') id", [token]))).rows[0].id;
    const v = (await asAnon(db, () => db.query("select public.guest_session_view($1) v", [token]))).rows[0].v;
    assert.equal(v.guests.length, 3);
    assert.equal(v.bill.total_cents, 710000);
  });

  await t("anon cannot read tables directly or call staff RPCs", async () => {
    await assert.rejects(asAnon(db, () => db.query("select * from public.outlet_bills")), /permission denied/);
    await assert.rejects(asAnon(db, () => db.query("select public.allocate_bill($1,'equal')", [bill])), /permission denied/);
  });

  await t("equal allocation sums to the total and does NOT mark anything paid", async () => {
    await q(owner, "select public.allocate_bill($1,'equal')", [bill]);
    const a = (await db.query("select amount_cents from public.bill_allocations where bill_id=$1", [bill])).rows.map((r) => Number(r.amount_cents));
    assert.equal(a.reduce((x, y) => x + y, 0), 710000);
    const s = (await db.query("select paid_cents, outstanding_cents from public.bill_settlement where bill_id=$1", [bill])).rows[0];
    assert.equal(Number(s.paid_cents), 0);
    assert.equal((await db.query("select status from public.outlet_bills where id=$1", [bill])).rows[0].status, "open");
  });

  await t("item allocation pro-rates fees and discount, sums exactly", async () => {
    const id = (n) => lines.find((l) => l.name === n).id;
    await asAnon(db, () => db.query("select public.guest_claim_lines($1,$2,$3)", [token, g1, [id("Burger")]]));
    await assert.rejects(q(owner, "select public.allocate_bill($1,'items')", [bill]), /claimed by at least one/);
    await asAnon(db, () => db.query("select public.guest_claim_lines($1,$2,$3)", [token, g2, [id("Salad"), id("Wine")]]));
    await asAnon(db, () => db.query("select public.guest_claim_lines($1,$2,$3)", [token, g3, [id("Wine")]]));
    await q(owner, "select public.allocate_bill($1,'items')", [bill]);
    const rows = (await db.query("select session_guest_id g, amount_cents a from public.bill_allocations where bill_id=$1", [bill])).rows;
    const amt = Object.fromEntries(rows.map((r) => [r.g, Number(r.a)]));
    assert.equal(Object.values(amt).reduce((x, y) => x + y, 0), 710000);
    // base: g1 300000, g2 90000+105000=195000, g3 105000 -> total base 600000, scaled by 710000/600000
    assert.ok(Math.abs(amt[g1] - 355000) <= 1 && Math.abs(amt[g2] - 230750) <= 1 && Math.abs(amt[g3] - 124250) <= 1);
  });

  await t("custom allocation must add up to the total", async () => {
    await assert.rejects(q(owner, `select public.allocate_bill($1,'custom',$2::jsonb)`, [bill, JSON.stringify([{ session_guest_id: g1, amount_cents: 1 }])]), /add up/);
    await q(owner, `select public.allocate_bill($1,'custom',$2::jsonb)`, [bill, JSON.stringify([
      { session_guest_id: g1, amount_cents: 400000 }, { session_guest_id: g2, amount_cents: 310000 }])]);
    assert.equal((await db.query("select count(*)::int n from public.bill_allocations where bill_id=$1", [bill])).rows[0].n, 2);
  });

  await t("M-Pesa payment stays pending; only the service role can confirm", async () => {
    const alloc = (await db.query("select id from public.bill_allocations where bill_id=$1 and session_guest_id=$2", [bill, g1])).rows[0].id;
    await db.query("update public.outlets set payhero_channel_id = 4242 where id=$1", [outlet]);
    const r = (await q(owner, "select public.request_bill_mpesa($1,400000,'key-mpesa-001',$2,'0712345678') r", [bill, alloc])).rows[0].r;
    const pid = r.payment_id;
    assert.equal((await db.query("select status from public.bill_payments where id=$1", [pid])).rows[0].status, "pending");
    assert.equal(Number((await db.query("select paid_cents from public.bill_settlement where bill_id=$1", [bill])).rows[0].paid_cents), 0);
    await assert.rejects(q(owner, "select public.confirm_bill_payment($1,true)", [pid]), /permission denied/);
    await assert.rejects(q(owner, "select public.complete_bill_mpesa_payment($1,true,400000,'QWE123')", [r.external_reference]), /permission denied/);
    await db.exec("set role service_role; select set_config('request.jwt.role','service_role',false)");
    await db.query("select public.complete_bill_mpesa_payment($1,true,400000,'QWE123')", [r.external_reference]);
    await db.exec("reset role; select set_config('request.jwt.role','',false)");
    assert.equal(Number((await db.query("select paid_cents from public.allocation_settlement where allocation_id=$1", [alloc])).rows[0].paid_cents), 400000);
  });

  await t("allocations are locked once a payment is confirmed", async () => {
    await assert.rejects(q(owner, "select public.allocate_bill($1,'equal')", [bill]), /payment was confirmed/);
  });

  await t("payment replay with the same key is idempotent; overpay is refused", async () => {
    const a = (await q(owner, "select public.record_bill_payment($1,'cash',100000,'key-cash-0001') id", [bill])).rows[0].id;
    const b = (await q(owner, "select public.record_bill_payment($1,'cash',100000,'key-cash-0001') id", [bill])).rows[0].id;
    assert.equal(a, b);
    await assert.rejects(q(owner, "select public.record_bill_payment($1,'cash',999999999,'key-cash-0002')", [bill]), /exceeds the outstanding/);
  });

  await t("bill settles only when fully paid, and reopens after a refund", async () => {
    await q(owner, "select public.record_bill_payment($1,'cash',210000,'key-cash-0003')", [bill]);
    assert.equal((await db.query("select status from public.outlet_bills where id=$1", [bill])).rows[0].status, "settled");
    const pid = (await db.query("select id from public.bill_payments where idempotency_key='key-cash-0003'")).rows[0].id;
    await q(owner, "select public.refund_bill_payment($1,50000,'wrong order')", [pid]);
    assert.equal((await db.query("select status from public.outlet_bills where id=$1", [bill])).rows[0].status, "open");
    await assert.rejects(q(owner, "select public.refund_bill_payment($1,999999999)", [pid]), /exceeds the payment/);
  });

  await t("outsiders see nothing and cannot act", async () => {
    assert.equal((await q(outsider, "select count(*)::int n from public.outlet_bills")).rows[0].n, 0);
    assert.equal((await q(outsider, "select count(*)::int n from public.bill_payments")).rows[0].n, 0);
    await assert.rejects(q(outsider, "select public.record_bill_payment($1,'cash',1000,'key-evil-0001')", [bill]), /not allowed/);
    await assert.rejects(q(outsider, "select public.open_guest_session($1)", [outlet]), /not allowed/);
  });

  await t("closed session refuses new QR joins", async () => {
    await q(owner, "select public.close_guest_session($1)", [session]);
    await assert.rejects(asAnon(db, () => db.query("select public.guest_join($1,'Late')", [token])), /closed/);
  });
};
