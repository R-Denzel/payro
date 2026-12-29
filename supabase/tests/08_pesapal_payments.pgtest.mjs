import { newUser, as } from "./harness.mjs";

export default async ({ db, t, assert }) => {
  const mk = async (label) => {
    const id = await newUser(db, label);
    await db.query("insert into public.profiles(id, full_name) values ($1,$2) on conflict (id) do update set full_name=$2", [id, label]);
    return id;
  };
  const owner = await mk("is-owner");
  const staff = await mk("is-staff");
  const guest = await mk("is-guest");
  const other = await mk("is-other");
  const rid = (
    await db.query(
      "insert into public.restaurants(name,category,location,phone,status) values ('Java Grill','Restaurant','Nairobi','254700000001','approved') returning id",
    )
  ).rows[0].id;
  await db.query(
    "insert into public.restaurant_members(restaurant_id,user_id,role) values ($1,$2,'owner'),($1,$3,'staff')",
    [rid, owner, staff],
  );

  const bill = async (amount = 150000) => {
    const e = (
      await db.query(
        "insert into public.expenses(creator_id,merchant,restaurant_id,total_cents,subtotal_cents) values ($1,'Table 4',$2,$3,$3) returning id, currency",
        [staff, rid, amount],
      )
    ).rows[0];
    const p = (
      await db.query(
        "insert into public.expense_participants(expense_id,user_id,amount_due_cents) values ($1,$2,$3) returning id",
        [e.id, guest, amount],
      )
    ).rows[0].id;
    return { expense: e.id, currency: e.currency, share: p };
  };
  const options = (user, share) =>
    as(db, user, () => db.query("select * from public.restaurant_payment_options($1)", [share])).then((r) => r.rows[0]);
  const pending = async (b, ref, provider = "online") =>
    db.query(
      "insert into public.payments(expense_id,participant_id,payer_id,amount_cents,currency,provider,idempotency_key,pesapal_reference,pesapal_tracking_id,status) select $1,$2,$3,amount_due_cents,$4,$5,gen_random_uuid()::text,$6,'T-'||$6,'pending' from public.expense_participants where id=$2 returning id",
      [b.expense, b.share, guest, b.currency, provider, ref],
    ).then((r) => r.rows[0].id);
  const asService = (sql, args) =>
    db
      .query("set role service_role")
      .then(() => db.query(sql, args))
      .finally(() => db.query("reset role"));
  const complete = (ref, cents, currency, provider = null) =>
    asService("select public.complete_pesapal_payment('T-'||$1,$1,$2,$3,'CONF1',$4) ok", [ref, cents, currency, provider]).then((r) => r.rows[0].ok);
  const reverse = (ref) =>
    asService("select public.reverse_pesapal_payment('T-'||$1,$1) ok", [ref]).then((r) => r.rows[0].ok);
  const link = (key) =>
    asService("select public.link_pesapal_account($1,$2,'v1.secret','ipn-1',$3) id", [rid, key, owner]).then((r) => r.rows[0].id);
  const share = (id) =>
    db.query("select status, amount_paid_cents::int paid from public.expense_participants where id=$1", [id]).then((r) => r.rows[0]);
  const notices = (kind, pay) =>
    db.query("select user_id from public.notifications where kind=$1 and data->>'payment_id'=$2", [kind, pay]).then((r) => r.rows.map((x) => x.user_id).sort());

  await t("without a linked Pesapal account, a restaurant bill can only be paid in cash", async () => {
    const b = await bill();
    const o = await options(guest, b.share);
    assert.deepEqual(o.methods, ["cash"]);
    assert.equal(o.online, false);
    await assert.rejects(options(other, b.share), /Share not found/);
  });

  await t("a linked restaurant offers online and cash for KES and UGX bills", async () => {
    await link("KEY-0001");
    assert.deepEqual((await options(guest, (await bill()).share)).methods, ["online", "cash"]);
    await as(db, owner, () => db.query("select public.set_restaurant_currency($1,'UGX')", [rid]));
    const u = await bill();
    assert.equal(u.currency, "UGX");
    const o = await options(guest, u.share);
    assert.deepEqual(o.methods, ["online", "cash"]);
    assert.equal(o.online, true);
    await as(db, owner, () => db.query("select public.set_restaurant_currency($1,'KES')", [rid]));
  });

  await t("restaurants choose which methods they accept", async () => {
    const b = await bill();
    const accept = (list) =>
      as(db, owner, () => db.query("update public.restaurants set accepted_payment_methods=$2 where id=$1", [rid, list]));
    await accept(["online"]);
    assert.deepEqual((await options(guest, b.share)).methods, ["online"]);
    await accept(["cash"]);
    assert.deepEqual((await options(guest, b.share)).methods, ["cash"]);
    await accept(["mpesa", "cash"]); // chosen before Pesapal
    assert.deepEqual((await options(guest, b.share)).methods, ["online", "cash"]);
    await assert.rejects(accept(["bitcoin"]), /accepted_payment_methods_check/);
    await accept([]);
  });

  await t("relinking swaps the active account and keeps the old one for old payments", async () => {
    await link("KEY-0002");
    const rows = (await db.query("select consumer_key, active from public.restaurant_pesapal_accounts where restaurant_id=$1 order by consumer_key", [rid])).rows;
    assert.deepEqual(rows, [{ consumer_key: "KEY-0001", active: false }, { consumer_key: "KEY-0002", active: true }]);
  });

  await t("nobody signed in can read or change Pesapal keys; staff see only a hint", async () => {
    await assert.rejects(as(db, owner, () => db.query("select * from public.restaurant_pesapal_accounts")), /permission denied/);
    await assert.rejects(as(db, owner, () => db.query("update public.restaurant_pesapal_accounts set active=false")), /permission denied/);
    await assert.rejects(as(db, owner, () => db.query("select public.link_pesapal_account($1,'K','S','I',$2)", [rid, owner])), /permission denied/);
    const s = (await as(db, staff, () => db.query("select linked, key_hint from public.restaurant_pesapal_status($1)", [rid]))).rows;
    assert.deepEqual(s, [{ linked: true, key_hint: "0002" }]);
    await assert.rejects(as(db, guest, () => db.query("select * from public.restaurant_pesapal_status($1)", [rid])), /Restaurant not found/);
    await assert.rejects(
      as(db, owner, () => db.query("update public.restaurants set status='pending' where id=$1", [rid])),
      /permission denied/,
    );
  });

  await t("guests can't mark a restaurant bill paid themselves", async () => {
    const b = await bill();
    await assert.rejects(as(db, guest, () => db.query("select public.record_payment($1,'mpesa')", [b.share])), /confirmed by the payment provider/);
    await assert.rejects(as(db, guest, () => db.query("select public.record_payment($1,'cash')", [b.share])), /owner or manager/);
    await assert.rejects(as(db, staff, () => db.query("select public.record_payment($1,'cash')", [b.share])), /owner or manager/);
  });

  await t("the owner marks a share paid in cash", async () => {
    const b = await bill();
    await as(db, owner, () => db.query("select public.record_payment($1,'cash')", [b.share]));
    const p = await db.query("select status, amount_paid_cents from public.expense_participants where id=$1", [b.share]);
    assert.equal(p.rows[0].status, "paid");
  });

  await t("a pending request notifies nobody and doesn't count as paid", async () => {
    const b = await bill();
    const before = Number((await db.query("select count(*) from public.notifications")).rows[0].count);
    await pending(b, "PAYRO-A");
    const after = Number((await db.query("select count(*) from public.notifications")).rows[0].count);
    assert.equal(after, before);
    const p = await db.query("select amount_paid_cents from public.expense_participants where id=$1", [b.share]);
    assert.equal(Number(p.rows[0].amount_paid_cents), 0);
    await assert.rejects(pending(b, "PAYRO-A2"), /one_pending_pesapal/);
  });

  await t("a Pesapal confirmation marks the share paid once, however often it arrives", async () => {
    const b = await bill(250000);
    const pay = await pending(b, "PAYRO-B");
    assert.equal(await complete("PAYRO-NOPE", 250000, "KES"), "unknown");
    assert.equal(await complete("PAYRO-B", 250000, "kes", "mpesa"), "success");
    assert.equal(await complete("PAYRO-B", 250000, "KES"), "success");
    assert.deepEqual(await share(b.share), { status: "paid", paid: 250000 });
    const row = await db.query("select status, provider, provider_ref from public.payments where id=$1", [pay]);
    assert.deepEqual(row.rows[0], { status: "success", provider: "mpesa", provider_ref: "CONF1" });
    assert.equal((await notices("payment_received", pay)).length, 1);
  });

  await t("a wrong amount or currency never pays the share, and people are told once", async () => {
    for (const [ref, cents, cur] of [["PAYRO-D", 249900, "KES"], ["PAYRO-E", 250000, "UGX"], ["PAYRO-F", null, null]]) {
      const b = await bill(250000);
      const pay = await pending(b, ref);
      assert.equal(await complete(ref, cents, cur), "review");
      assert.equal(await complete(ref, cents, cur), "review");
      assert.equal((await share(b.share)).paid, 0);
      assert.deepEqual(await notices("payment_review", pay), [owner, guest].sort());
    }
  });

  await t("money for a share that was settled in cash meanwhile is flagged, not counted twice", async () => {
    const b = await bill();
    const pay = await pending(b, "PAYRO-G");
    await as(db, owner, () => db.query("select public.record_payment($1,'cash')", [b.share]));
    assert.equal(await complete("PAYRO-G", 150000, "KES"), "review");
    assert.deepEqual(await share(b.share), { status: "paid", paid: 150000 });
    assert.equal((await notices("payment_review", pay)).length, 2);
  });

  await t("a payment Pesapal reports as paid after it was closed still counts", async () => {
    const b = await bill();
    const pay = await pending(b, "PAYRO-H");
    await db.query("update public.payments set status='cancelled' where id=$1", [pay]);
    assert.equal(await complete("PAYRO-H", 150000, "KES"), "success");
    assert.equal((await share(b.share)).status, "paid");
  });

  await t("a reversal makes the share owed again, once, and can't be re-confirmed", async () => {
    const b = await bill();
    const pay = await pending(b, "PAYRO-I");
    await complete("PAYRO-I", 150000, "KES");
    assert.equal(await reverse("PAYRO-I"), true);
    assert.equal(await reverse("PAYRO-I"), true);
    assert.deepEqual(await share(b.share), { status: "pending", paid: 0 });
    assert.equal((await db.query("select status from public.expenses where id=$1", [b.expense])).rows[0].status, "open");
    assert.equal((await notices("payment_reversed", pay)).length, 2);
    assert.equal(await complete("PAYRO-I", 150000, "KES"), "unknown");
  });

  await t("only the service role can confirm or reverse a Pesapal payment", async () => {
    const b = await bill();
    await pending(b, "PAYRO-C");
    for (const sql of [
      "select public.complete_pesapal_payment('T-PAYRO-C','PAYRO-C',150000,'KES')",
      "select public.reverse_pesapal_payment('T-PAYRO-C','PAYRO-C')",
      "select public.notify_payment_problem(gen_random_uuid(),'x','x','x')",
    ])
      await assert.rejects(as(db, guest, () => db.query(sql)), /permission denied/);
  });

  await t("restaurant staff see who owes what on their bills; others don't", async () => {
    const b = await bill(90000);
    const rows = (await as(db, staff, () => db.query("select * from public.restaurant_bill_shares($1)", [b.expense]))).rows;
    assert.equal(rows.length, 1);
    assert.equal(rows[0].name, "is-guest");
    assert.equal(Number(rows[0].amount_due_cents), 90000);
    await assert.rejects(as(db, guest, () => db.query("select * from public.restaurant_bill_shares($1)", [b.expense])), /Bill not found/);
  });

  await t("personal bills still let people record their own payments", async () => {
    const e = (await db.query("insert into public.expenses(creator_id,merchant,total_cents) values ($1,'Lunch',1000) returning id", [owner])).rows[0].id;
    const s = (await db.query("insert into public.expense_participants(expense_id,user_id,amount_due_cents) values ($1,$2,1000) returning id", [e, guest])).rows[0].id;
    await as(db, guest, () => db.query("select public.record_payment($1,'mpesa',null,'SLK4H7')", [s]));
    const p = await db.query("select status from public.expense_participants where id=$1", [s]);
    assert.equal(p.rows[0].status, "paid");
  });
};
