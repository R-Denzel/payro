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
  const pending = async (b, ref, provider = "mpesa") =>
    db.query(
      "insert into public.payments(expense_id,participant_id,payer_id,amount_cents,currency,provider,idempotency_key,intasend_api_ref,status) select $1,$2,$3,amount_due_cents,$4,$5,gen_random_uuid()::text,$6,'pending' from public.expense_participants where id=$2 returning id",
      [b.expense, b.share, guest, b.currency, provider, ref],
    ).then((r) => r.rows[0].id);
  const complete = (ref, cents, currency, provider = null) =>
    db
      .query("set role service_role")
      .then(() => db.query("select public.complete_intasend_payment($1,'INV1',$2,$3,null,$4) ok", [ref, cents, currency, provider]))
      .then((r) => r.rows[0].ok)
      .finally(() => db.query("reset role"));

  await t("without a linked wallet, a restaurant bill can only be paid in cash", async () => {
    const b = await bill();
    const o = await options(guest, b.share);
    assert.deepEqual(o.methods, ["cash"]);
    assert.equal(o.online, false);
    await assert.rejects(options(other, b.share), /Share not found/);
  });

  await t("a linked KES restaurant offers M-Pesa, card and cash; UGX offers MTN, Airtel and cash", async () => {
    await db.query("update public.restaurants set intasend_wallet_id='W123' where id=$1", [rid]);
    const b = await bill();
    assert.deepEqual((await options(guest, b.share)).methods, ["mpesa", "card", "cash"]);
    await as(db, owner, () => db.query("select public.set_restaurant_currency($1,'UGX')", [rid]));
    const u = await bill();
    assert.equal(u.currency, "UGX");
    const o = await options(guest, u.share);
    assert.deepEqual(o.methods, ["mtn", "airtel", "cash"]);
    assert.equal(o.online, true);
    await as(db, owner, () => db.query("select public.set_restaurant_currency($1,'KES')", [rid]));
  });

  await t("restaurants choose which methods they accept", async () => {
    await as(db, owner, () => db.query("update public.restaurants set accepted_payment_methods='{mpesa,cash}' where id=$1", [rid]));
    const b = await bill();
    assert.deepEqual((await options(guest, b.share)).methods, ["mpesa", "cash"]);
    // Choices made for KES don't hide MTN and Airtel from a UGX bill.
    await as(db, owner, () => db.query("update public.restaurants set accepted_payment_methods='{mpesa}' where id=$1", [rid]));
    await as(db, owner, () => db.query("select public.set_restaurant_currency($1,'UGX')", [rid]));
    assert.deepEqual((await options(guest, (await bill()).share)).methods, ["mtn", "airtel", "cash"]);
    await as(db, owner, () => db.query("select public.set_restaurant_currency($1,'KES')", [rid]));
    await assert.rejects(
      as(db, owner, () => db.query("update public.restaurants set accepted_payment_methods='{bitcoin}' where id=$1", [rid])),
      /accepted_payment_methods_check/,
    );
    await as(db, owner, () => db.query("update public.restaurants set accepted_payment_methods='{}' where id=$1", [rid]));
  });

  await t("restaurant staff can't link a wallet or edit the restaurant's status", async () => {
    await assert.rejects(
      as(db, owner, () => db.query("update public.restaurants set intasend_wallet_id='MINE' where id=$1", [rid])),
      /permission denied/,
    );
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
    await assert.rejects(pending(b, "PAYRO-A2"), /one_pending_intasend/);
  });

  await t("IntaSend confirmation needs the exact amount and currency, and is idempotent", async () => {
    const b = await bill(250000);
    const pay = await pending(b, "PAYRO-B", "card");
    assert.equal(await complete("PAYRO-B", 249900, "KES"), false);
    assert.equal(await complete("PAYRO-B", 250000, "UGX"), false);
    assert.equal(await complete("PAYRO-NOPE", 250000, "KES"), false);
    assert.equal(await complete("PAYRO-B", 250000, "kes", "mpesa"), true);
    assert.equal(await complete("PAYRO-B", 250000, "KES"), true);
    const p = await db.query("select status, amount_paid_cents from public.expense_participants where id=$1", [b.share]);
    assert.equal(p.rows[0].status, "paid");
    assert.equal(Number(p.rows[0].amount_paid_cents), 250000);
    const row = await db.query("select status, provider, provider_ref from public.payments where id=$1", [pay]);
    assert.deepEqual(row.rows[0], { status: "success", provider: "mpesa", provider_ref: "INV1" });
    const n = await db.query("select kind from public.notifications where data->>'payment_id'=$1", [pay]);
    assert.equal(n.rows.length, 1);
  });

  await t("only the service role can confirm an IntaSend payment", async () => {
    const b = await bill();
    await pending(b, "PAYRO-C");
    await assert.rejects(
      as(db, guest, () => db.query("select public.complete_intasend_payment('PAYRO-C','X',150000,'KES')")),
      /permission denied/,
    );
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
