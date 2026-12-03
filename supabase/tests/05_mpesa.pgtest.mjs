import { newUser, as, asAnon } from "./harness.mjs";

// M-Pesa (PayHero STK Push) for hospitality bills.
export default async ({ db, t, assert }) => {
  const owner = await newUser(db, "o5");
  const outsider = await newUser(db, "x5");
  const { outlet_id: outlet } = (await as(db, owner, () => db.query("select public.create_organisation('Grill') r"))).rows[0].r;
  const q = (u, sql, p) => as(db, u, () => db.query(sql, p));
  const asService = async (sql, p) => {
    await db.exec("set role service_role; select set_config('request.jwt.role','service_role',false)");
    try { return await db.query(sql, p); } finally { await db.exec("reset role; select set_config('request.jwt.role','',false)"); }
  };
  const complete = (ref, ok, amount = null, receipt = null) =>
    asService("select public.complete_bill_mpesa_payment($1,$2,$3,$4,'ws_CO_' || right($1, 12)) ok", [ref, ok, amount, receipt]).then((r) => r.rows[0].ok);
  const request = (bill, amount, key, alloc = null) =>
    q(owner, "select public.request_bill_mpesa($1,$2,$3,$4,'0712345678') r", [bill, amount, key, alloc]).then((r) => r.rows[0].r);
  const status = async (id) => (await db.query("select status from public.bill_payments where id=$1", [id])).rows[0].status;
  const settle = async (bill) => (await db.query("select paid_cents, outstanding_cents from public.bill_settlement where bill_id=$1", [bill])).rows[0];

  const session = (await q(owner, "select public.open_guest_session($1,'T9') id", [outlet])).rows[0].id;
  const a = (await q(owner, "select public.add_session_guest($1,'Amina','0711') id", [session])).rows[0].id;
  await q(owner, "select public.add_session_guest($1,'Brian') id", [session]);
  const bill = (await q(owner, `select public.create_outlet_bill($1,'[{"name":"Nyama choma","qty":1,"unit_price_cents":200000}]'::jsonb) id`, [session])).rows[0].id;
  await q(owner, "select public.allocate_bill($1,'equal')", [bill]);
  const allocA = (await db.query("select id from public.bill_allocations where bill_id=$1 and session_guest_id=$2", [bill, a])).rows[0].id;

  await t("no prompt until Payro has set the outlet's PayHero channel", async () => {
    await assert.rejects(request(bill, 100000, "mp-key-0001", allocA), /not set up for this outlet/);
  });

  await t("staff cannot change the PayHero channel themselves", async () => {
    await assert.rejects(q(owner, "update public.outlets set payhero_channel_id = 1 where id=$1", [outlet]), /permission denied/);
    await db.query("update public.outlets set payhero_channel_id = 777 where id=$1", [outlet]);
  });

  await t("staff cannot type in an M-Pesa payment by hand", async () => {
    await assert.rejects(q(owner, "select public.record_bill_payment($1,'mpesa',100000,'mp-hand-0001')", [bill]), /send an M-Pesa prompt/);
  });

  await t("outsiders and guests without an account cannot request a prompt", async () => {
    await assert.rejects(q(outsider, "select public.request_bill_mpesa($1,100000,'mp-evil-0001')", [bill]), /not allowed/);
    await assert.rejects(asAnon(db, () => db.query("select public.request_bill_mpesa($1,100000,'mp-anon-0001')", [bill])), /permission denied/);
  });

  await t("amounts must be whole shillings and within what is owed", async () => {
    await assert.rejects(request(bill, 100050, "mp-key-0002", allocA), /whole shillings/);
    await assert.rejects(request(bill, 100100, "mp-key-0003", allocA), /this person still owes/);
    await assert.rejects(request(bill, 200100, "mp-key-0004"), /still owed/);
  });

  let first;
  await t("a prompt is pending and counts as nothing paid", async () => {
    first = await request(bill, 100000, "mp-key-0005", allocA);
    assert.equal(first.status, "pending");
    assert.equal(Number(first.channel_id), 777);
    assert.match(first.external_reference, /^PAYRO-HB-/);
    assert.equal(Number((await settle(bill)).paid_cents), 0);
  });

  await t("replaying the same key returns the same prompt and does not send another", async () => {
    const again = await request(bill, 100000, "mp-key-0005", allocA);
    assert.equal(again.payment_id, first.payment_id);
    assert.equal(again.replay, true);
  });

  await t("only one live prompt per person, and live prompts reserve the amount", async () => {
    await assert.rejects(request(bill, 100000, "mp-key-0006", allocA), /already waiting/);
    await assert.rejects(request(bill, 150000, "mp-key-0007"), /still owed \(100000\)/);
  });

  await t("bill cannot be voided while a prompt is live", async () => {
    await assert.rejects(q(owner, "select public.void_bill($1)", [bill]), /still waiting/);
  });

  await t("a wrong amount or missing receipt does not confirm", async () => {
    assert.equal(await complete(first.external_reference, true, 99900, "RKX1"), false);
    assert.equal(await complete(first.external_reference, true, 100000, " "), false);
    assert.equal(await complete("PAYRO-HB-unknown", true, 100000, "RKX1"), false);
    assert.equal(await status(first.payment_id), "pending");
  });

  await t("cancelled prompt is marked failed and nothing is paid", async () => {
    assert.equal(await complete(first.external_reference, false), true);
    assert.equal(await complete(first.external_reference, false), true);
    assert.equal(await status(first.payment_id), "failed");
    assert.equal(Number((await settle(bill)).paid_cents), 0);
  });

  await t("a verified success confirms the payment, even after it was marked failed", async () => {
    assert.equal(await complete(first.external_reference, true, 100000, "RKX1ABC"), true);
    assert.equal(await status(first.payment_id), "confirmed");
    assert.equal(await complete(first.external_reference, true, 100000, "RKX1ABC"), true);
    const p = (await db.query("select provider_ref, payhero_checkout_request_id from public.bill_payments where id=$1", [first.payment_id])).rows[0];
    assert.equal(p.provider_ref, "RKX1ABC");
    assert.equal(p.payhero_checkout_request_id, "ws_CO_" + first.external_reference.slice(-12));
    assert.equal(Number((await db.query("select paid_cents from public.allocation_settlement where allocation_id=$1", [allocA])).rows[0].paid_cents), 100000);
    assert.equal((await db.query("select status from public.outlet_bills where id=$1", [bill])).rows[0].status, "open");
  });

  await t("a failure callback never undoes a confirmed payment", async () => {
    assert.equal(await complete(first.external_reference, false), true);
    assert.equal(await status(first.payment_id), "confirmed");
  });

  await t("an expired prompt no longer blocks a new one, and can still be confirmed", async () => {
    const stale = await request(bill, 100000, "mp-key-0008");
    await db.query("update public.bill_payments set created_at = now() - interval '10 minutes' where id=$1", [stale.payment_id]);
    const fresh = await request(bill, 100000, "mp-key-0009");
    assert.notEqual(fresh.payment_id, stale.payment_id);
    assert.equal(await complete(fresh.external_reference, true, 100000, "RKX2"), true);
    assert.equal((await db.query("select status from public.outlet_bills where id=$1", [bill])).rows[0].status, "settled");
    // The guest approved the old prompt too: the money moved, so it is recorded and shows as overpaid.
    assert.equal(await complete(stale.external_reference, true, 100000, "RKX3"), true);
    assert.equal(Number((await settle(bill)).outstanding_cents), -100000);
  });

  await t("no new prompt once the bill is settled", async () => {
    await assert.rejects(request(bill, 100000, "mp-key-0010"), /not open/);
  });
};
