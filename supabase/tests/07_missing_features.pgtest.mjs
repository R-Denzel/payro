import { newUser, as } from "./harness.mjs";

export default async ({ db, t, assert }) => {
  const mk = async (label, phone) => {
    const id = await newUser(db, label);
    await db.query(
      "insert into public.profiles(id, full_name, phone) values ($1,$2,$3) on conflict (id) do update set full_name=$2, phone=$3",
      [id, label, phone],
    );
    return id;
  };
  const ann = await mk("Ann", "254711000001");
  const ben = await mk("Ben", "254711000002");
  const cat = await mk("Cat", "254711000003");
  const dan = await mk("Dan", "256772000004");

  const q = (user, sql, params = []) => as(db, user, () => db.query(sql, params));
  const group = (await q(ann, "insert into public.groups(name, created_by) values ('Trip', auth.uid()) returning id")).rows[0].id;
  await q(ann, "select public.add_group_member_by_phone($1,'0711000002')", [group]);
  await q(ann, "select public.add_group_member_by_phone($1,'0711000003')", [group]);

  const bill = (total, people) => ({
    exp: JSON.stringify({ group_id: group, merchant: "Dinner", currency: "KES", subtotal_cents: total, service_cents: 0, tax_cents: 0, total_cents: total, split_mode: "equal" }),
    parts: JSON.stringify(people.map(([u, c]) => ({ user_id: u, amount_due_cents: c }))),
  });
  const create = async (user, total, people) => {
    const b = bill(total, people);
    return (await q(user, "select public.create_expense($1::jsonb,'[]'::jsonb,$2::jsonb) id", [b.exp, b.parts])).rows[0].id;
  };
  const shareOf = async (expense, user) =>
    (await db.query("select id from public.expense_participants where expense_id=$1 and user_id=$2", [expense, user])).rows[0].id;

  let e1;
  await t("the bill's creator can remind someone who owes; it notifies them", async () => {
    e1 = await create(ann, 3000, [[ann, 1000], [ben, 1000], [cat, 1000]]);
    const share = await shareOf(e1, ben);
    await q(ann, "select public.send_payment_reminder($1)", [share]);
    const p = await db.query("select status from public.expense_participants where id=$1", [share]);
    assert.equal(p.rows[0].status, "reminded");
    const n = await q(ben, "select kind, body from public.notifications where kind='reminder'");
    assert.equal(n.rows.length, 1);
    assert.match(n.rows[0].body, /Ann reminded you to pay KES 10.00 for Dinner/);
    const seen = await q(ben, "select * from public.payment_reminders");
    assert.equal(seen.rows.length, 1);
    assert.equal((await q(dan, "select * from public.payment_reminders")).rows.length, 0);
  });

  await t("reminders are limited and only the creator can send them", async () => {
    const share = await shareOf(e1, ben);
    await assert.rejects(q(ann, "select public.send_payment_reminder($1)", [share]), /last 12 hours/);
    await assert.rejects(q(cat, "select public.send_payment_reminder($1)", [await shareOf(e1, ben)]), /Only the person who added/);
    await assert.rejects(q(ann, "select public.send_payment_reminder($1)", [await shareOf(e1, ann)]), /yourself|already paid/);
  });

  await t("the creator can edit a bill while nobody has paid", async () => {
    const b = bill(4500, [[ann, 1500], [ben, 1500], [cat, 1500]]);
    await q(ann, "select public.update_expense($1,$2::jsonb,'[{\"name\":\"Fish\",\"price_cents\":4500,\"qty\":1}]'::jsonb,$3::jsonb)", [e1, b.exp, b.parts]);
    const e = await db.query("select total_cents from public.expenses where id=$1", [e1]);
    assert.equal(Number(e.rows[0].total_cents), 4500);
    const items = await db.query("select name from public.expense_items where expense_id=$1", [e1]);
    assert.deepEqual(items.rows.map((r) => r.name), ["Fish"]);
    await assert.rejects(q(ben, "select public.update_expense($1,$2::jsonb,'[]'::jsonb,$3::jsonb)", [e1, b.exp, b.parts]), /Only the person who added/);
  });

  await t("after someone pays, the bill can't be edited or deleted", async () => {
    await q(ben, "select public.record_payment($1,'cash')", [await shareOf(e1, ben)]);
    const b = bill(4500, [[ann, 1500], [ben, 1500], [cat, 1500]]);
    await assert.rejects(q(ann, "select public.update_expense($1,$2::jsonb,'[]'::jsonb,$3::jsonb)", [e1, b.exp, b.parts]), /already paid/);
    await assert.rejects(q(ann, "select public.delete_expense($1)", [e1]), /already paid/);
  });

  await t("an unpaid bill can be deleted by its creator", async () => {
    const e2 = await create(ann, 2000, [[ann, 1000], [cat, 1000]]);
    await q(ann, "select public.delete_expense($1)", [e2]);
    assert.equal((await db.query("select 1 from public.expenses where id=$1", [e2])).rows.length, 0);
  });

  await t("admins edit the group's name and description; members can't", async () => {
    await q(ann, "select public.update_group($1,'Mombasa trip','🏖️','Beach weekend')", [group]);
    const g = await db.query("select name, emoji, description from public.groups where id=$1", [group]);
    assert.deepEqual(g.rows[0], { name: "Mombasa trip", emoji: "🏖️", description: "Beach weekend" });
    await assert.rejects(q(ben, "select public.update_group($1,'x')", [group]), /Only group admins/);
  });

  await t("you can't leave or be removed with money still open in the group", async () => {
    await assert.rejects(q(cat, "select public.leave_group($1)", [group]), /Settle all open bills/);
    await assert.rejects(q(ann, "select public.remove_group_member($1,$2)", [group, cat]), /Settle all open bills/);
  });

  await t("once settled, members can leave and admins can remove them", async () => {
    await q(cat, "select public.record_payment($1,'cash')", [await shareOf(e1, cat)]);
    await q(cat, "select public.leave_group($1)", [group]);
    await q(ann, "select public.remove_group_member($1,$2)", [group, ben]);
    const m = await db.query("select user_id from public.group_members where group_id=$1", [group]);
    assert.deepEqual(m.rows.map((r) => r.user_id), [ann]);
  });

  await t("a group with no open bills can be deleted by its admin", async () => {
    await q(ann, "select public.delete_group($1)", [group]);
    assert.equal((await db.query("select 1 from public.groups where id=$1", [group])).rows.length, 0);
    // The settled bill is still there for the people on it.
    assert.equal((await db.query("select group_id from public.expenses where id=$1", [e1])).rows[0].group_id, null);
  });

  await t("friends: add by phone (Kenyan or Ugandan), then split one-to-one", async () => {
    await assert.rejects(q(ann, "select public.add_friend_by_phone('0799999999')"), /No Payro account/);
    await q(ann, "select public.add_friend_by_phone('+256 772 000004')");
    const f = await q(dan, "select user_id, friend_id from public.friendships");
    assert.deepEqual(f.rows, [{ user_id: ann, friend_id: dan }]);
    const exp = JSON.stringify({ merchant: "Taxi", currency: "UGX", subtotal_cents: 2000000, service_cents: 0, tax_cents: 0, total_cents: 2000000, split_mode: "equal" });
    const parts = JSON.stringify([{ user_id: ann, amount_due_cents: 1000000 }, { user_id: dan, amount_due_cents: 1000000 }]);
    const r = await q(ann, "select public.create_expense($1::jsonb,'[]'::jsonb,$2::jsonb) id", [exp, parts]);
    assert.ok(r.rows[0].id);
  });

  await t("payers can add a note to their own payment only", async () => {
    const pay = (await db.query("select id from public.payments where payer_id=$1 limit 1", [cat])).rows[0].id;
    await q(cat, "select public.set_payment_note($1,'Paid from my sister''s phone')", [pay]);
    assert.equal((await db.query("select note from public.payments where id=$1", [pay])).rows[0].note, "Paid from my sister's phone");
    await assert.rejects(q(ann, "select public.set_payment_note($1,'x')", [pay]), /not found/);
  });

  await t("account deletion is refused while money is open", async () => {
    await assert.rejects(q(dan, "select public.delete_my_account()"), /Settle all open bills/);
  });

  await t("deleting an account wipes personal details and sign-in", async () => {
    await q(cat, "select public.delete_my_account()");
    // Cat created no bills, so the whole account goes; their paid share keeps a name.
    assert.equal((await db.query("select 1 from auth.users where id=$1", [cat])).rows.length, 0);
    assert.equal((await db.query("select 1 from public.profiles where id=$1", [cat])).rows.length, 0);
    const share = await db.query("select user_id, guest_name from public.expense_participants where expense_id=$1 and guest_name='Deleted user'", [e1]);
    assert.equal(share.rows.length, 1);
  });

  await t("someone who created bills keeps an anonymous profile, without email", async () => {
    const eve = await mk("Eve", "254711000005");
    const exp = JSON.stringify({ merchant: "Lunch", currency: "KES", subtotal_cents: 1000, service_cents: 0, tax_cents: 0, total_cents: 1000, split_mode: "equal" });
    await q(eve, "select public.create_expense($1::jsonb,'[]'::jsonb,$2::jsonb)", [exp, JSON.stringify([{ user_id: eve, amount_due_cents: 1000 }])]);
    await q(eve, "select public.delete_my_account()");
    const p = await db.query("select full_name, phone, deleted_at from public.profiles where id=$1", [eve]);
    assert.equal(p.rows[0].full_name, "Deleted user");
    assert.equal(p.rows[0].phone, null);
    assert.ok(p.rows[0].deleted_at);
    assert.equal((await db.query("select email from auth.users where id=$1", [eve])).rows[0].email, null);
  });
};
