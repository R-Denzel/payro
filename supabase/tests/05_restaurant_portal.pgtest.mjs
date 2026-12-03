// Restaurant portal objects that used to live only in supabase/manual/:
// sessions, session invites, session bills, PayHero payments, guest lookup, item claims.
import { newUser, as, asAnon } from "./harness.mjs";

export default async ({ db, t, assert }) => {
  const owner = await newUser(db, "ro5");
  const staff = await newUser(db, "rs5");
  const guestA = await newUser(db, "ga5");
  const guestB = await newUser(db, "gb5");
  const outsider = await newUser(db, "rx5");
  const q = (u, sql, p) => as(db, u, () => db.query(sql, p));
  const one = async (u, sql, p) => (await q(u, sql, p)).rows[0];
  const approve = (rid) =>
    db.exec(`select set_config('request.jwt.role','service_role',false);
      update public.restaurants set status='approved' where id='${rid}';
      select set_config('request.jwt.role','',false);`);
  await db.query("update public.profiles set phone='254711000005' where id=$1", [guestA]);
  await db.query("update public.profiles set phone='+254722000005' where id=$1", [guestB]);

  const rid = (
    await one(
      owner,
      "select public.register_restaurant('Mama Grill','Mama Owner','Grill','Nairobi','0700000005') id",
    )
  ).id;
  await db.query(
    "insert into public.restaurant_members(restaurant_id,user_id,role) values ($1,$2,'staff')",
    [rid, staff],
  );
  let session, token, bill;

  await t("pending restaurant can open a session; outsiders cannot", async () => {
    session = (await one(owner, "select public.create_restaurant_session($1,'Table 5') id", [rid]))
      .id;
    const s = (
      await one(owner, "select count(*)::int n from public.restaurant_sessions where group_id=$1", [
        session,
      ])
    ).n;
    assert.equal(s, 1);
    await assert.rejects(
      q(outsider, "select public.create_restaurant_session($1,'X')", [rid]),
      /not a member/,
    );
    assert.equal(
      (await one(outsider, "select count(*)::int n from public.restaurant_sessions")).n,
      0,
    );
  });

  await t("rejected restaurant cannot open sessions", async () => {
    const r2 = (
      await one(
        outsider,
        "select public.register_restaurant('Nope Diner','Nope Owner','Cafe','Nairobi','0700000006') id",
      )
    ).id;
    await db.exec(`select set_config('request.jwt.role','service_role',false);
      update public.restaurants set status='rejected' where id='${r2}';
      select set_config('request.jwt.role','',false);`);
    await assert.rejects(
      q(outsider, "select public.create_restaurant_session($1,'X')", [r2]),
      /not eligible/,
    );
  });

  await t(
    "session invite: preview is public, join needs sign-in, token stored only as a hash",
    async () => {
      token = (await one(owner, "select public.create_restaurant_session_invite($1) t", [session]))
        .t;
      const stored = (
        await db.query(
          "select token_hash from public.restaurant_session_invites where group_id=$1",
          [session],
        )
      ).rows[0].token_hash;
      assert.notEqual(stored, token);
      const p = (
        await asAnon(db, () =>
          db.query("select * from public.get_restaurant_session_invite($1)", [token]),
        )
      ).rows[0];
      assert.equal(p.restaurant_name, "Mama Grill");
      await assert.rejects(
        asAnon(db, () => db.query("select public.join_restaurant_session($1)", [token])),
        /permission denied/,
      );
      await q(guestA, "select public.join_restaurant_session($1)", [token]);
      await q(guestA, "select public.join_restaurant_session($1)", [token]);
      assert.equal(
        (
          await db.query(
            "select use_count from public.restaurant_session_invites where group_id=$1 and revoked_at is null",
            [session],
          )
        ).rows[0].use_count,
        1,
      );
      await assert.rejects(
        q(guestA, "select public.join_restaurant_session('bogus')"),
        /invalid or expired/,
      );
    },
  );

  await t("a new invite revokes the old one", async () => {
    const t2 = (await one(owner, "select public.create_restaurant_session_invite($1) t", [session]))
      .t;
    assert.equal(
      (
        await asAnon(db, () =>
          db.query("select * from public.get_restaurant_session_invite($1)", [token]),
        )
      ).rows.length,
      0,
    );
    token = t2;
  });

  await t("guest lookup by phone accepts 07.., 254.. and +254.. formats", async () => {
    assert.equal(
      (await one(owner, "select public.add_group_member_by_phone($1,'0722 000 005') id", [session]))
        .id,
      guestB,
    );
    assert.equal(
      (
        await one(owner, "select public.add_group_member_by_phone($1,'+254711000005') id", [
          session,
        ])
      ).id,
      guestA,
    );
    await assert.rejects(
      q(owner, "select public.add_group_member_by_phone($1,'0799999999')", [session]),
      /No Payro account/,
    );
    await assert.rejects(
      q(guestA, "select public.add_group_member_by_phone($1,'0722000005')", [session]),
      /Only signed-in session admins/,
    );
  });

  await t("publishing a bill needs an approved restaurant and an owner/manager", async () => {
    const parts = JSON.stringify([
      { user_id: guestA, amount_due_cents: 60000 },
      { user_id: guestB, amount_due_cents: 40000 },
    ]);
    await assert.rejects(
      q(owner, "select public.create_restaurant_bill($1,$2,'Dinner',100000,$3::jsonb)", [
        rid,
        session,
        parts,
      ]),
      /approval is required/,
    );
    await approve(rid);
    await assert.rejects(
      q(owner, "select public.create_restaurant_bill($1,$2,'Dinner',100050,$3::jsonb)", [
        rid,
        session,
        parts,
      ]),
      /whole Kenyan shillings/,
    );
    bill = (
      await one(owner, "select public.create_restaurant_bill($1,$2,'Dinner',100000,$3::jsonb) id", [
        rid,
        session,
        parts,
      ])
    ).id;
    assert.equal(
      (await db.query("select restaurant_id from public.expenses where id=$1", [bill])).rows[0]
        .restaurant_id,
      rid,
    );
  });

  await t("restaurant M-Pesa cannot be self-reported; cash only by owner/manager", async () => {
    const pa = (
      await db.query(
        "select id from public.expense_participants where expense_id=$1 and user_id=$2",
        [bill, guestA],
      )
    ).rows[0].id;
    await assert.rejects(
      q(guestA, "select public.record_payment($1,'mpesa')", [pa]),
      /confirmed through PayHero/,
    );
    await assert.rejects(
      q(guestA, "select public.record_payment($1,'cash')", [pa]),
      /owner or manager/,
    );
    await assert.rejects(
      q(staff, "select public.record_payment($1,'cash')", [pa]),
      /owner or manager/,
    );
    await q(owner, "select public.record_payment($1,'cash',20000)", [pa]);
    const p = (
      await db.query(
        "select amount_paid_cents, status from public.expense_participants where id=$1",
        [pa],
      )
    ).rows[0];
    assert.equal(Number(p.amount_paid_cents), 20000);
    assert.equal(p.status, "pending");
  });

  await t(
    "PayHero confirmation: service role only, amount must match, retries are idempotent",
    async () => {
      const pb = (
        await db.query(
          "select id from public.expense_participants where expense_id=$1 and user_id=$2",
          [bill, guestB],
        )
      ).rows[0].id;
      await db.query(
        `insert into public.payments (expense_id, participant_id, payer_id, amount_cents, currency, provider, idempotency_key, status, payhero_external_reference)
      values ($1,$2,$3,40000,'KES','mpesa','k-ph-1','pending','PH-REF-1')`,
        [bill, pb, guestB],
      );
      await assert.rejects(
        db.query(
          "insert into public.payments (expense_id, participant_id, payer_id, amount_cents, currency, provider, idempotency_key, status, payhero_external_reference) values ($1,$2,$3,40000,'KES','mpesa','k-ph-2','pending','PH-REF-2')",
          [bill, pb, guestB],
        ),
        /payments_one_pending_payhero_per_participant_uidx/,
      );
      await assert.rejects(
        q(guestB, "select public.complete_payhero_payment('PH-REF-1',40000,'QWE123')"),
        /permission denied/,
      );
      await db.exec("set role service_role");
      try {
        assert.equal(
          (await db.query("select public.complete_payhero_payment('PH-REF-1',39900,'QWE123') ok"))
            .rows[0].ok,
          false,
        );
        assert.equal(
          (await db.query("select public.complete_payhero_payment('PH-REF-1',40000,'QWE123') ok"))
            .rows[0].ok,
          true,
        );
        assert.equal(
          (await db.query("select public.complete_payhero_payment('PH-REF-1',40000,'QWE123') ok"))
            .rows[0].ok,
          true,
        );
        assert.equal(
          (await db.query("select public.complete_payhero_payment('PH-NOPE',40000,'QWE123') ok"))
            .rows[0].ok,
          false,
        );
      } finally {
        await db.exec("reset role");
      }
      const p = (
        await db.query(
          "select amount_paid_cents, status from public.expense_participants where id=$1",
          [pb],
        )
      ).rows[0];
      assert.equal(Number(p.amount_paid_cents), 40000);
      assert.equal(p.status, "paid");
    },
  );

  await t("owners/managers cannot point collections at a PayHero channel", async () => {
    await assert.rejects(
      q(owner, "update public.restaurants set payhero_channel_id=123 where id=$1", [rid]),
      /permission denied/,
    );
    await q(owner, "update public.restaurants set address='Moi Ave' where id=$1", [rid]);
  });

  await t("personal expenses still let the payer record their own payment", async () => {
    const e = (
      await one(
        guestA,
        `select public.create_expense('{"merchant":"Lunch","subtotal_cents":2000,"total_cents":2000}'::jsonb,'[]'::jsonb,
      $1::jsonb) id`,
        [
          JSON.stringify([
            { user_id: guestA, amount_due_cents: 1000 },
            { guest_name: "Kim", amount_due_cents: 1000 },
          ]),
        ],
      )
    ).id;
    const kim = (
      await db.query(
        "select id from public.expense_participants where expense_id=$1 and user_id is null",
        [e],
      )
    ).rows[0].id;
    await q(guestA, "select public.record_payment($1,'mpesa')", [kim]);
    await assert.rejects(
      q(outsider, "select public.record_payment($1,'cash')", [kim]),
      /already paid|cannot record/,
    );
  });

  await t(
    "guests claim items on an itemized restaurant bill; shares stay whole shillings and sum to the total",
    async () => {
      const s2 = (
        await one(owner, "select public.create_restaurant_session($1,'Table 6') id", [rid])
      ).id;
      await q(owner, "select public.add_group_member_by_phone($1,'0711000005')", [s2]);
      await q(owner, "select public.add_group_member_by_phone($1,'0722000005')", [s2]);
      const items = JSON.stringify([
        { name: "Nyama", price_cents: 150000, qty: 1 },
        { name: "Chips", price_cents: 50000, qty: 1 },
      ]);
      const parts = JSON.stringify([
        { user_id: guestA, amount_due_cents: 110000 },
        { user_id: guestB, amount_due_cents: 110000 },
      ]);
      const b2 = (
        await one(
          owner,
          "select public.create_restaurant_bill_with_items($1,$2,'Dinner',200000,10000,10000,220000,$3::jsonb,null,$4::jsonb) id",
          [rid, s2, items, parts],
        )
      ).id;
      const nyama = (
        await db.query("select id from public.expense_items where expense_id=$1 and name='Nyama'", [
          b2,
        ])
      ).rows[0].id;
      await q(guestA, "select public.claim_restaurant_bill_item($1,true)", [nyama]);
      const rows = (
        await db.query(
          "select user_id, amount_due_cents from public.expense_participants where expense_id=$1",
          [b2],
        )
      ).rows;
      const due = Object.fromEntries(rows.map((r) => [r.user_id, Number(r.amount_due_cents)]));
      assert.equal(due[guestA] + due[guestB], 220000);
      assert.ok(rows.every((r) => Number(r.amount_due_cents) % 100 === 0));
      assert.equal(due[guestA], 150000 + 25000 + 10000);
      await assert.rejects(
        q(outsider, "select public.claim_restaurant_bill_item($1,true)", [nyama]),
        /unavailable/,
      );
    },
  );
};
