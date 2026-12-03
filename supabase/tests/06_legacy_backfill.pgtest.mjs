// One-time backfill of approved legacy restaurants into organisations/outlets (20261105000000).
import { newUser, as } from "./harness.mjs";

export default async ({ db, t, assert }) => {
  const own = await newUser(db, "bo6");
  const mgr = await newUser(db, "bm6");
  const stf = await newUser(db, "bs6");
  const own2 = await newUser(db, "bp6");
  const mkRestaurant = async (name, status, members) => {
    const id = (
      await db.query(
        "insert into public.restaurants(name,category,location,phone) values ($1,'Grill','Nairobi','0700000060') returning id",
        [name],
      )
    ).rows[0].id;
    for (const [u, role] of members) {
      await db.query(
        "insert into public.restaurant_members(restaurant_id,user_id,role) values ($1,$2,$3)",
        [id, u, role],
      );
    }
    if (status !== "pending") {
      await db.exec(`select set_config('request.jwt.role','service_role',false);
        update public.restaurants set status='${status}' where id='${id}';
        select set_config('request.jwt.role','',false);`);
    }
    return id;
  };
  const asService = async (sql) => {
    await db.exec("set role service_role");
    try {
      return (await db.query(sql)).rows[0];
    } finally {
      await db.exec("reset role");
    }
  };
  const outletFor = async (rid) =>
    (await db.query("select * from public.outlets where legacy_restaurant_id=$1", [rid])).rows[0];

  const approved = await mkRestaurant("Backfill Grill", "approved", [
    [own, "owner"],
    [mgr, "manager"],
    [stf, "staff"],
  ]);
  const managerOnly = await mkRestaurant("Manager Cafe", "approved", [[mgr, "manager"]]);
  const noLead = await mkRestaurant("Staff Only Bar", "approved", [[stf, "staff"]]);
  const pending = await mkRestaurant("Pending Place", "pending", [[own2, "owner"]]);
  const rejected = await mkRestaurant("Rejected Place", "rejected", [[own2, "owner"]]);
  const used = await mkRestaurant("Busy Bistro", "approved", [[own2, "owner"]]);
  const before = (await db.query("select * from public.restaurants order by id")).rows;
  const expected = (
    await db.query(`select count(*)::int n from public.restaurants r
      where r.status='approved' and not exists (select 1 from public.outlets o where o.legacy_restaurant_id=r.id)
        and exists (select 1 from public.restaurant_members m where m.restaurant_id=r.id and m.role in ('owner','manager'))`)
  ).rows[0].n;

  await t("clients cannot run the backfill or its undo", async () => {
    await assert.rejects(
      as(db, own, () => db.query("select public.backfill_legacy_restaurants()")),
      /permission denied/,
    );
    await assert.rejects(
      as(db, own, () => db.query("select public.undo_legacy_restaurant_backfill()")),
      /permission denied/,
    );
  });

  await t(
    "backfill links approved restaurants that have an owner or manager, and only those",
    async () => {
      const n = (await asService("select public.backfill_legacy_restaurants() n")).n;
      // Earlier test files leave approved, unlinked restaurants of their own; they are backfilled too.
      assert.equal(n, expected);
      assert.ok(await outletFor(approved));
      assert.ok(await outletFor(managerOnly));
      assert.ok(await outletFor(used));
      assert.equal(await outletFor(noLead), undefined);
      assert.equal(await outletFor(pending), undefined);
      assert.equal(await outletFor(rejected), undefined);
    },
  );

  await t("members and roles are copied; the owner creates the organisation", async () => {
    const o = await outletFor(approved);
    const org = (await db.query("select * from public.organisations where id=$1", [o.org_id]))
      .rows[0];
    assert.equal(org.name, "Backfill Grill");
    assert.equal(org.created_by, own);
    const m = (
      await db.query("select user_id, role from public.org_members where org_id=$1", [o.org_id])
    ).rows;
    assert.deepEqual(Object.fromEntries(m.map((r) => [r.user_id, r.role])), {
      [own]: "owner",
      [mgr]: "manager",
      [stf]: "staff",
    });
    const mo = await outletFor(managerOnly);
    assert.equal(
      (await db.query("select created_by from public.organisations where id=$1", [mo.org_id]))
        .rows[0].created_by,
      mgr,
    );
    const a = (
      await db.query("select action, detail from public.audit_log where org_id=$1", [o.org_id])
    ).rows;
    assert.equal(a.length, 1);
    assert.equal(a[0].action, "backfill_adopt");
    assert.equal(a[0].detail.restaurant, approved);
  });

  await t("legacy restaurants are untouched and the backfill is safe to run again", async () => {
    assert.deepEqual((await db.query("select * from public.restaurants order by id")).rows, before);
    assert.equal((await asService("select public.backfill_legacy_restaurants() n")).n, 0);
  });

  await t("members of a backfilled outlet can use Hospitality as owner", async () => {
    const o = await outletFor(used);
    await as(db, own2, () =>
      db.query("select public.set_outlet_plan($1,'restaurant_starter')", [o.id]),
    );
  });

  await t("undo removes only untouched backfilled organisations", async () => {
    const r = (await asService("select public.undo_legacy_restaurant_backfill() r")).r;
    assert.equal(r.kept, 1);
    assert.equal(r.removed, expected - 1);
    assert.equal(await outletFor(approved), undefined);
    assert.equal(await outletFor(managerOnly), undefined);
    assert.ok(await outletFor(used));
    assert.deepEqual((await db.query("select * from public.restaurants order by id")).rows, before);
  });
};
