import { createFileRoute } from "@tanstack/react-router";
import { useMemo, useState } from "react";
import { useOutlet } from "@/components/hospitality/Shell";
import {
  Empty,
  ErrorLine,
  Field,
  Page,
  Table,
  Tabs,
  btn,
  btnGhost,
  card,
  input,
  td,
} from "@/components/hospitality/ui";
import { formatMoney, parseMoney } from "@/lib/money";
import {
  formatCost,
  formatQty,
  inputUnitsFor,
  newKey,
  toBaseQty,
  unitFactor,
  useRows,
  useRpc,
  useWrite,
  type BaseUnit,
  type InputUnit,
} from "@/lib/hospitality";

export const Route = createFileRoute("/hospitality/stock")({ component: Stock });

type Ing = { id: string; name: string; unit: BaseUnit; manual_cost_cents: number | null };
type Loc = { id: string; name: string };
type Tab = "onhand" | "ingredients" | "suppliers" | "locations" | "purchasing" | "counts";

function useCatalogue() {
  const { outlet } = useOutlet();
  const ings = useRows<Ing>(["ings", outlet.org_id], (c) =>
    c
      .from("ingredients")
      .select("id,name,unit,manual_cost_cents")
      .eq("org_id", outlet.org_id)
      .eq("active", true)
      .order("name"),
  );
  const locs = useRows<Loc>(["locs", outlet.id], (c) =>
    c.from("stock_locations").select("id,name").eq("outlet_id", outlet.id).order("name"),
  );
  return { ings: ings.data ?? [], locs: locs.data ?? [] };
}

function Stock() {
  const [tab, setTab] = useState<Tab>("onhand");
  return (
    <Page
      title="Stock & purchasing"
      subtitle="Stock balances come only from recorded movements: goods received, issues, wastage, transfers and counts. Nothing is edited in place."
    >
      <Tabs
        value={tab}
        onChange={setTab}
        tabs={[
          ["onhand", "On hand"],
          ["purchasing", "Purchasing"],
          ["counts", "Counts"],
          ["ingredients", "Ingredients"],
          ["suppliers", "Suppliers"],
          ["locations", "Locations"],
        ]}
      />
      {tab === "onhand" && <OnHand />}
      {tab === "ingredients" && <Ingredients />}
      {tab === "suppliers" && <Suppliers />}
      {tab === "locations" && <Locations />}
      {tab === "purchasing" && <Purchasing />}
      {tab === "counts" && <Counts />}
    </Page>
  );
}

function QtyInput({
  unit,
  value,
  onChange,
}: {
  unit: BaseUnit;
  value: { n: string; u: InputUnit };
  onChange: (v: { n: string; u: InputUnit }) => void;
}) {
  const units = inputUnitsFor(unit);
  return (
    <div className="flex gap-1">
      <input
        className={input}
        inputMode="decimal"
        value={value.n}
        onChange={(e) => onChange({ ...value, n: e.target.value })}
      />
      <select
        className={`${input} w-24`}
        value={units.includes(value.u) ? value.u : units[0]}
        onChange={(e) => onChange({ ...value, u: e.target.value as InputUnit })}
      >
        {units.map((u) => (
          <option key={u}>{u}</option>
        ))}
      </select>
    </div>
  );
}

function OnHand() {
  const { outlet, can } = useOutlet();
  const { ings, locs } = useCatalogue();
  const bal = useRows<{ location_id: string; ingredient_id: string; qty_base: number }>(
    ["bal", outlet.id],
    (c) =>
      c
        .from("stock_balances")
        .select("location_id,ingredient_id,qty_base")
        .eq("outlet_id", outlet.id),
  );
  const alerts = useRows<{ ingredient_id: string; on_hand: number; reorder_level: number }>(
    ["alerts", outlet.id],
    (c) =>
      c
        .from("reorder_alerts")
        .select("ingredient_id,on_hand,reorder_level")
        .eq("outlet_id", outlet.id),
  );
  const exp = useRows<{
    ingredient_id: string;
    batch_code: string | null;
    expiry_date: string;
    qty_base: number;
  }>(["exp", outlet.id], (c) =>
    c
      .from("expiring_batches")
      .select("ingredient_id,batch_code,expiry_date,qty_base")
      .eq("outlet_id", outlet.id)
      .order("expiry_date"),
  );
  const costs = useRows<{ ingredient_id: string; cost_per_unit_cents: number | null }>(
    ["costs", outlet.id],
    (c) =>
      c
        .from("ingredient_costs")
        .select("ingredient_id,cost_per_unit_cents")
        .eq("outlet_id", outlet.id),
  );
  const issue = useRpc("issue_stock");
  const transfer = useRpc("transfer_stock");
  const [f, setF] = useState({
    ing: "",
    loc: "",
    to: "",
    q: { n: "", u: "g" as InputUnit },
    kind: "issue",
    reason: "",
  });
  const ing = ings.find((i) => i.id === f.ing);
  const qty = ing
    ? toBaseQty(f.q.n, inputUnitsFor(ing.unit).includes(f.q.u) ? f.q.u : inputUnitsFor(ing.unit)[0])
    : null;
  const name = (id: string) => ings.find((i) => i.id === id)?.name ?? "?";
  const unitOf = (id: string) => ings.find((i) => i.id === id)?.unit ?? "each";
  const loc = (id: string) => locs.find((l) => l.id === id)?.name ?? "?";
  const rows = (bal.data ?? []).filter((b) => Number(b.qty_base) !== 0);
  return (
    <div className="space-y-4">
      {(alerts.data?.length ?? 0) > 0 && (
        <div className="rounded-2xl border border-amber-300 bg-amber-50 p-4 text-sm text-amber-900">
          <b>Below reorder level:</b>{" "}
          {alerts
            .data!.map(
              (a) =>
                `${name(a.ingredient_id)} (${formatQty(Number(a.on_hand), unitOf(a.ingredient_id))})`,
            )
            .join(", ")}
        </div>
      )}
      {(exp.data?.length ?? 0) > 0 && (
        <div className="rounded-2xl border border-amber-300 bg-amber-50 p-4 text-sm text-amber-900">
          <b>Batches with expiry dates:</b>{" "}
          {exp
            .data!.slice(0, 8)
            .map((e) => `${name(e.ingredient_id)} ${e.batch_code ?? ""} until ${e.expiry_date}`)
            .join("; ")}
        </div>
      )}
      <div className={card}>
        {rows.length === 0 ? (
          <Empty>No stock recorded. Receive goods under Purchasing to start.</Empty>
        ) : (
          <Table head={["Ingredient", "Location", "On hand", "Latest unit cost"]}>
            {rows.map((b) => {
              const cost = costs.data?.find(
                (c) => c.ingredient_id === b.ingredient_id,
              )?.cost_per_unit_cents;
              return (
                <tr key={b.location_id + b.ingredient_id}>
                  <td className={td}>{name(b.ingredient_id)}</td>
                  <td className={td}>{loc(b.location_id)}</td>
                  <td className={td}>{formatQty(Number(b.qty_base), unitOf(b.ingredient_id))}</td>
                  <td className={td}>
                    {formatCost(cost == null ? null : Number(cost))} per {unitOf(b.ingredient_id)}
                  </td>
                </tr>
              );
            })}
          </Table>
        )}
      </div>
      {can("owner", "manager", "procurement", "chef", "staff") && (
        <div className={`${card} space-y-3`}>
          <h2 className="font-semibold">Use, waste or move stock</h2>
          <div className="flex flex-wrap items-end gap-3">
            <Field label="Action">
              <select
                className={input}
                value={f.kind}
                onChange={(e) => setF({ ...f, kind: e.target.value })}
              >
                <option value="issue">Issue to kitchen</option>
                <option value="wastage">Record wastage</option>
                <option value="transfer">Transfer</option>
              </select>
            </Field>
            <Field label="Ingredient">
              <select
                className={input}
                value={f.ing}
                onChange={(e) => setF({ ...f, ing: e.target.value })}
              >
                <option value="">Choose…</option>
                {ings.map((i) => (
                  <option key={i.id} value={i.id}>
                    {i.name}
                  </option>
                ))}
              </select>
            </Field>
            <Field label={f.kind === "transfer" ? "From" : "Location"}>
              <select
                className={input}
                value={f.loc}
                onChange={(e) => setF({ ...f, loc: e.target.value })}
              >
                <option value="">Choose…</option>
                {locs.map((l) => (
                  <option key={l.id} value={l.id}>
                    {l.name}
                  </option>
                ))}
              </select>
            </Field>
            {f.kind === "transfer" && (
              <Field label="To">
                <select
                  className={input}
                  value={f.to}
                  onChange={(e) => setF({ ...f, to: e.target.value })}
                >
                  <option value="">Choose…</option>
                  {locs.map((l) => (
                    <option key={l.id} value={l.id}>
                      {l.name}
                    </option>
                  ))}
                </select>
              </Field>
            )}
            <div className="w-44">
              <Field label="Quantity">
                {ing ? (
                  <QtyInput unit={ing.unit} value={f.q} onChange={(q) => setF({ ...f, q })} />
                ) : (
                  <input className={input} disabled />
                )}
              </Field>
            </div>
            {f.kind === "wastage" && (
              <Field label="Reason">
                <input
                  className={input}
                  value={f.reason}
                  onChange={(e) => setF({ ...f, reason: e.target.value })}
                  placeholder="e.g. dropped, expired"
                />
              </Field>
            )}
            <button
              className={btn}
              disabled={
                !ing ||
                !f.loc ||
                !qty ||
                qty <= 0 ||
                (f.kind === "transfer" && !f.to) ||
                (f.kind === "wastage" && !f.reason.trim()) ||
                issue.isPending ||
                transfer.isPending
              }
              onClick={() =>
                f.kind === "transfer"
                  ? transfer.mutate(
                      {
                        _outlet: outlet.id,
                        _from: f.loc,
                        _to: f.to,
                        _ingredient: f.ing,
                        _qty: qty,
                      },
                      { onSuccess: () => setF({ ...f, q: { ...f.q, n: "" } }) },
                    )
                  : issue.mutate(
                      {
                        _outlet: outlet.id,
                        _location: f.loc,
                        _ingredient: f.ing,
                        _qty: qty,
                        _kind: f.kind,
                        _reason: f.reason || null,
                      },
                      { onSuccess: () => setF({ ...f, q: { ...f.q, n: "" }, reason: "" }) },
                    )
              }
            >
              Save
            </button>
          </div>
          <ErrorLine error={issue.error ?? transfer.error} />
        </div>
      )}
    </div>
  );
}

function Ingredients() {
  const { outlet, can } = useOutlet();
  const { ings } = useCatalogue();
  const write = useWrite();
  const levels = useRows<{ ingredient_id: string; reorder_level: number }>(
    ["levels", outlet.id],
    (c) =>
      c.from("ingredient_levels").select("ingredient_id,reorder_level").eq("outlet_id", outlet.id),
  );
  const [f, setF] = useState({
    name: "",
    unit: "g" as BaseUnit,
    price: "",
    per: "1",
    expiry: false,
  });
  const unit0 = inputUnitsFor(f.unit)[0];
  const perBase = toBaseQty(f.per, unit0);
  const priceCents = parseMoney(f.price);
  const cost = priceCents != null && perBase ? priceCents / perBase : null;
  const canEdit = can("owner", "manager", "procurement", "chef");
  return (
    <div className="space-y-4">
      {canEdit && (
        <div className={`${card} space-y-3`}>
          <div className="flex flex-wrap items-end gap-3">
            <Field label="Name">
              <input
                className={input}
                value={f.name}
                onChange={(e) => setF({ ...f, name: e.target.value })}
              />
            </Field>
            <Field label="Counted in">
              <select
                className={input}
                value={f.unit}
                onChange={(e) => setF({ ...f, unit: e.target.value as BaseUnit })}
              >
                <option value="g">Weight (g / kg)</option>
                <option value="ml">Volume (ml / L)</option>
                <option value="each">Each</option>
              </select>
            </Field>
            <div className="w-32">
              <Field
                label={`Typical price (KES) per ${f.per || 1} ${unit0}`}
                hint="Optional. Used until goods are received."
              >
                <input
                  className={input}
                  inputMode="decimal"
                  value={f.price}
                  onChange={(e) => setF({ ...f, price: e.target.value })}
                />
              </Field>
            </div>
            <div className="w-20">
              <Field label={`Per (${unit0})`}>
                <input
                  className={input}
                  inputMode="decimal"
                  value={f.per}
                  onChange={(e) => setF({ ...f, per: e.target.value })}
                />
              </Field>
            </div>
            <label className="flex items-center gap-2 pb-2 text-sm">
              <input
                type="checkbox"
                checked={f.expiry}
                onChange={(e) => setF({ ...f, expiry: e.target.checked })}
              />{" "}
              Track expiry
            </label>
            <button
              className={btn}
              disabled={!f.name.trim() || write.isPending}
              onClick={() =>
                write.mutate(
                  (c) =>
                    c.from("ingredients").insert({
                      org_id: outlet.org_id,
                      name: f.name.trim(),
                      unit: f.unit,
                      track_expiry: f.expiry,
                      manual_cost_cents: cost,
                    }),
                  { onSuccess: () => setF({ ...f, name: "", price: "" }) },
                )
              }
            >
              Add ingredient
            </button>
          </div>
          <ErrorLine error={write.error} />
        </div>
      )}
      <div className={card}>
        {ings.length === 0 ? (
          <Empty>No ingredients yet.</Empty>
        ) : (
          <Table head={["Ingredient", "Unit", "Manual cost per unit", "Reorder level", ""]}>
            {ings.map((i) => {
              const lv = levels.data?.find((l) => l.ingredient_id === i.id);
              return (
                <tr key={i.id}>
                  <td className={td}>{i.name}</td>
                  <td className={td}>{i.unit}</td>
                  <td className={td}>
                    {formatCost(i.manual_cost_cents == null ? null : Number(i.manual_cost_cents))}
                  </td>
                  <td className={td}>{lv ? formatQty(Number(lv.reorder_level), i.unit) : "—"}</td>
                  <td className={td}>
                    {canEdit && (
                      <button
                        className={btnGhost}
                        onClick={() => {
                          const v = toBaseQty(
                            window.prompt(
                              `Reorder when below (${i.unit === "g" ? "g" : i.unit === "ml" ? "ml" : "each"})`,
                            ) ?? "",
                            i.unit === "each" ? "each" : i.unit,
                          );
                          if (v != null)
                            write.mutate((c) =>
                              c.from("ingredient_levels").upsert({
                                outlet_id: outlet.id,
                                ingredient_id: i.id,
                                reorder_level: v,
                              }),
                            );
                        }}
                      >
                        Set reorder level
                      </button>
                    )}
                  </td>
                </tr>
              );
            })}
          </Table>
        )}
      </div>
    </div>
  );
}

function Suppliers() {
  const { outlet } = useOutlet();
  const write = useWrite();
  const [name, setName] = useState("");
  const [phone, setPhone] = useState("");
  const rows = useRows<{ id: string; name: string; phone: string | null }>(
    ["sups", outlet.org_id],
    (c) => c.from("suppliers").select("id,name,phone").eq("org_id", outlet.org_id).order("name"),
  );
  return (
    <div className="space-y-4">
      <div className={`${card} flex flex-wrap items-end gap-3`}>
        <Field label="Supplier">
          <input className={input} value={name} onChange={(e) => setName(e.target.value)} />
        </Field>
        <Field label="Phone">
          <input className={input} value={phone} onChange={(e) => setPhone(e.target.value)} />
        </Field>
        <button
          className={btn}
          disabled={!name.trim() || write.isPending}
          onClick={() =>
            write.mutate(
              (c) =>
                c.from("suppliers").insert({
                  org_id: outlet.org_id,
                  name: name.trim(),
                  phone: phone.trim() || null,
                }),
              {
                onSuccess: () => {
                  setName("");
                  setPhone("");
                },
              },
            )
          }
        >
          Add supplier
        </button>
        <ErrorLine error={write.error} />
      </div>
      <div className={card}>
        {rows.data?.length === 0 ? (
          <Empty>No suppliers yet.</Empty>
        ) : (
          <Table head={["Supplier", "Phone"]}>
            {rows.data?.map((s) => (
              <tr key={s.id}>
                <td className={td}>{s.name}</td>
                <td className={td}>{s.phone ?? "—"}</td>
              </tr>
            ))}
          </Table>
        )}
      </div>
    </div>
  );
}

function Locations() {
  const { outlet } = useOutlet();
  const write = useWrite();
  const { locs } = useCatalogue();
  const [name, setName] = useState("");
  return (
    <div className="space-y-4">
      <div className={`${card} flex flex-wrap items-end gap-3`}>
        <Field label="New stock location">
          <input
            className={input}
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="e.g. Dry store, Bar fridge"
          />
        </Field>
        <button
          className={btn}
          disabled={!name.trim() || write.isPending}
          onClick={() =>
            write.mutate(
              (c) => c.from("stock_locations").insert({ outlet_id: outlet.id, name: name.trim() }),
              { onSuccess: () => setName("") },
            )
          }
        >
          Add location
        </button>
        <ErrorLine error={write.error} />
      </div>
      <div className={card}>
        {locs.length === 0 ? (
          <Empty>No locations yet. Add one before receiving goods.</Empty>
        ) : (
          <ul className="space-y-1 text-sm">
            {locs.map((l) => (
              <li key={l.id}>{l.name}</li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

type PO = { id: string; status: string; created_at: string; supplier_id: string };
type POLine = {
  id: string;
  po_id: string;
  ingredient_id: string;
  qty_base: number;
  unit_cost_cents: number;
};
function Purchasing() {
  const { outlet, can } = useOutlet();
  const { ings, locs } = useCatalogue();
  const sups = useRows<{ id: string; name: string }>(["sups", outlet.org_id], (c) =>
    c.from("suppliers").select("id,name").eq("org_id", outlet.org_id).order("name"),
  );
  const pos = useRows<PO>(["pos", outlet.id], (c) =>
    c
      .from("purchase_orders")
      .select("id,status,created_at,supplier_id")
      .eq("outlet_id", outlet.id)
      .order("created_at", { ascending: false }),
  );
  const poLines = useRows<POLine>(["polines", outlet.id], (c) =>
    c.from("po_lines").select("id,po_id,ingredient_id,qty_base,unit_cost_cents"),
  );
  const grnLines = useRows<{
    ingredient_id: string;
    qty_base: number;
    grns: { po_id: string | null };
  }>(["grnlines", outlet.id], (c) =>
    c.from("grn_lines").select("ingredient_id,qty_base,grns!inner(po_id)"),
  );
  const create = useRpc("create_purchase_order");
  const approve = useRpc("approve_purchase_order");
  const cancel = useRpc("cancel_purchase_order");
  const receive = useRpc("receive_goods");
  const [sup, setSup] = useState("");
  const [rows, setRows] = useState<
    { ing: string; q: { n: string; u: InputUnit }; price: string }[]
  >([{ ing: "", q: { n: "", u: "kg" }, price: "" }]);
  const [recv, setRecv] = useState<{
    po: string;
    loc: string;
    key: string;
    qty: Record<string, string>;
    batch: Record<string, string>;
    exp: Record<string, string>;
  } | null>(null);
  const ing = (id: string) => ings.find((i) => i.id === id);
  const parsed = rows.map((r) => {
    const i = ing(r.ing);
    if (!i) return null;
    const u = inputUnitsFor(i.unit).includes(r.q.u) ? r.q.u : inputUnitsFor(i.unit)[0];
    const qty = toBaseQty(r.q.n, u);
    const p = parseMoney(r.price);
    return qty && qty > 0 && p != null
      ? { ingredient_id: i.id, qty_base: qty, unit_cost_cents: p / unitFactor(u) }
      : null;
  });
  const ok = parsed.every(Boolean) && parsed.length > 0 && !!sup;
  const received = useMemo(() => {
    const m: Record<string, number> = {};
    grnLines.data?.forEach((g) => {
      if (g.grns?.po_id)
        m[g.grns.po_id + g.ingredient_id] =
          (m[g.grns.po_id + g.ingredient_id] ?? 0) + Number(g.qty_base);
    });
    return m;
  }, [grnLines.data]);
  return (
    <div className="space-y-4">
      {can("owner", "manager", "procurement") && (
        <div className={`${card} space-y-3`}>
          <h2 className="font-semibold">New purchase order</h2>
          <Field label="Supplier">
            <select
              className={`${input} max-w-xs`}
              value={sup}
              onChange={(e) => setSup(e.target.value)}
            >
              <option value="">Choose…</option>
              {sups.data?.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
          </Field>
          {rows.map((r, i) => (
            <div key={i} className="flex flex-wrap items-end gap-3">
              <Field label="Ingredient">
                <select
                  className={input}
                  value={r.ing}
                  onChange={(e) =>
                    setRows(
                      rows.map((x, j) =>
                        j === i
                          ? {
                              ...x,
                              ing: e.target.value,
                              q: { ...x.q, u: inputUnitsFor(ing(e.target.value)?.unit ?? "g")[0] },
                            }
                          : x,
                      ),
                    )
                  }
                >
                  <option value="">Choose…</option>
                  {ings.map((x) => (
                    <option key={x.id} value={x.id}>
                      {x.name}
                    </option>
                  ))}
                </select>
              </Field>
              <div className="w-44">
                <Field label="Quantity">
                  {ing(r.ing) ? (
                    <QtyInput
                      unit={ing(r.ing)!.unit}
                      value={r.q}
                      onChange={(q) => setRows(rows.map((x, j) => (j === i ? { ...x, q } : x)))}
                    />
                  ) : (
                    <input className={input} disabled />
                  )}
                </Field>
              </div>
              <div className="w-36">
                <Field
                  label={`Price per ${ing(r.ing) ? (inputUnitsFor(ing(r.ing)!.unit).includes(r.q.u) ? r.q.u : inputUnitsFor(ing(r.ing)!.unit)[0]) : "unit"} (KES)`}
                >
                  <input
                    className={input}
                    inputMode="decimal"
                    value={r.price}
                    onChange={(e) =>
                      setRows(rows.map((x, j) => (j === i ? { ...x, price: e.target.value } : x)))
                    }
                  />
                </Field>
              </div>
            </div>
          ))}
          <div className="flex gap-2">
            <button
              className={btnGhost}
              onClick={() => setRows([...rows, { ing: "", q: { n: "", u: "kg" }, price: "" }])}
            >
              Add line
            </button>
            <button
              className={btn}
              disabled={!ok || create.isPending}
              onClick={() =>
                create.mutate(
                  { _outlet: outlet.id, _supplier: sup, _lines: parsed },
                  { onSuccess: () => setRows([{ ing: "", q: { n: "", u: "kg" }, price: "" }]) },
                )
              }
            >
              Create order (draft)
            </button>
          </div>
          <ErrorLine error={create.error} />
        </div>
      )}
      <ErrorLine error={approve.error ?? cancel.error ?? receive.error} />
      {pos.data?.length === 0 && <Empty>No purchase orders yet.</Empty>}
      {pos.data?.map((p) => {
        const ls = poLines.data?.filter((l) => l.po_id === p.id) ?? [];
        return (
          <div key={p.id} className={`${card} space-y-3`}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="font-semibold">
                {sups.data?.find((s) => s.id === p.supplier_id)?.name ?? "Supplier"} ·{" "}
                {new Date(p.created_at).toLocaleDateString("en-KE")}
              </h3>
              <span className="rounded-full bg-slate-100 px-3 py-1 text-xs font-medium">
                {p.status.replace("_", " ")}
              </span>
            </div>
            <Table head={["Ingredient", "Ordered", "Received", "Unit price"]}>
              {ls.map((l) => {
                const i = ing(l.ingredient_id);
                return (
                  <tr key={l.id}>
                    <td className={td}>{i?.name}</td>
                    <td className={td}>{i && formatQty(Number(l.qty_base), i.unit)}</td>
                    <td className={td}>
                      {i && formatQty(received[p.id + l.ingredient_id] ?? 0, i.unit)}
                    </td>
                    <td className={td}>
                      {formatCost(Number(l.unit_cost_cents))} / {i?.unit}
                    </td>
                  </tr>
                );
              })}
            </Table>
            <div className="flex flex-wrap gap-2">
              {p.status === "draft" && can("owner", "manager") && (
                <button className={btn} onClick={() => approve.mutate({ _po: p.id })}>
                  Approve
                </button>
              )}
              {p.status === "draft" && !can("owner", "manager") && (
                <span className="text-xs text-slate-500">Waiting for a manager to approve.</span>
              )}
              {(p.status === "draft" || p.status === "approved") &&
                can("owner", "manager", "procurement") && (
                  <button className={btnGhost} onClick={() => cancel.mutate({ _po: p.id })}>
                    Cancel
                  </button>
                )}
              {(p.status === "approved" || p.status === "part_received") &&
                can("owner", "manager", "procurement") && (
                  <button
                    className={btn}
                    onClick={() =>
                      setRecv({
                        po: p.id,
                        loc: locs[0]?.id ?? "",
                        key: newKey("grn"),
                        qty: {},
                        batch: {},
                        exp: {},
                      })
                    }
                  >
                    Receive goods
                  </button>
                )}
            </div>
            {recv?.po === p.id && (
              <div className="space-y-3 rounded-xl bg-emerald-50 p-4">
                <Field label="Into location">
                  <select
                    className={`${input} max-w-xs`}
                    value={recv.loc}
                    onChange={(e) => setRecv({ ...recv, loc: e.target.value })}
                  >
                    {locs.map((l) => (
                      <option key={l.id} value={l.id}>
                        {l.name}
                      </option>
                    ))}
                  </select>
                </Field>
                {ls.map((l) => {
                  const i = ing(l.ingredient_id);
                  if (!i) return null;
                  const unit = inputUnitsFor(i.unit)[0];
                  return (
                    <div key={l.id} className="flex flex-wrap items-end gap-3">
                      <span className="w-40 text-sm font-medium">{i.name}</span>
                      <div className="w-32">
                        <Field label={`Received (${unit})`}>
                          <input
                            className={input}
                            inputMode="decimal"
                            value={recv.qty[l.ingredient_id] ?? ""}
                            onChange={(e) =>
                              setRecv({
                                ...recv,
                                qty: { ...recv.qty, [l.ingredient_id]: e.target.value },
                              })
                            }
                          />
                        </Field>
                      </div>
                      <div className="w-32">
                        <Field label="Batch">
                          <input
                            className={input}
                            value={recv.batch[l.ingredient_id] ?? ""}
                            onChange={(e) =>
                              setRecv({
                                ...recv,
                                batch: { ...recv.batch, [l.ingredient_id]: e.target.value },
                              })
                            }
                          />
                        </Field>
                      </div>
                      <div className="w-40">
                        <Field label="Expiry">
                          <input
                            type="date"
                            className={input}
                            value={recv.exp[l.ingredient_id] ?? ""}
                            onChange={(e) =>
                              setRecv({
                                ...recv,
                                exp: { ...recv.exp, [l.ingredient_id]: e.target.value },
                              })
                            }
                          />
                        </Field>
                      </div>
                    </div>
                  );
                })}
                <button
                  className={btn}
                  disabled={!recv.loc || receive.isPending}
                  onClick={() => {
                    const lines = ls
                      .map((l) => {
                        const i = ing(l.ingredient_id);
                        const q = i
                          ? toBaseQty(recv.qty[l.ingredient_id] ?? "", inputUnitsFor(i.unit)[0])
                          : null;
                        return q && q > 0
                          ? {
                              ingredient_id: l.ingredient_id,
                              qty_base: q,
                              unit_cost_cents: Number(l.unit_cost_cents),
                              batch_code: recv.batch[l.ingredient_id] || null,
                              expiry_date: recv.exp[l.ingredient_id] || null,
                            }
                          : null;
                      })
                      .filter(Boolean);
                    if (lines.length)
                      receive.mutate(
                        {
                          _outlet: outlet.id,
                          _location: recv.loc,
                          _lines: lines,
                          _key: recv.key,
                          _po: p.id,
                        },
                        { onSuccess: () => setRecv(null) },
                      );
                  }}
                >
                  Confirm goods received
                </button>
                <p className="text-xs text-slate-600">
                  Leave a line empty if it did not arrive. Short deliveries leave the order partly
                  received.
                </p>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

function Counts() {
  const { outlet, can } = useOutlet();
  const { ings, locs } = useCatalogue();
  const counts = useRows<{ id: string; location_id: string; status: string; created_at: string }>(
    ["counts", outlet.id],
    (c) =>
      c
        .from("stock_counts")
        .select("id,location_id,status,created_at")
        .eq("outlet_id", outlet.id)
        .order("created_at", { ascending: false })
        .limit(10),
  );
  const lines = useRows<{
    count_id: string;
    ingredient_id: string;
    counted_qty: number;
    system_qty: number | null;
  }>(["clines", outlet.id], (c) =>
    c.from("stock_count_lines").select("count_id,ingredient_id,counted_qty,system_qty"),
  );
  const start = useRpc("start_stock_count");
  const setLine = useRpc("set_count_line");
  const post = useRpc("post_stock_count");
  const [loc, setLoc] = useState("");
  const [entry, setEntry] = useState<
    Record<string, { ing: string; q: { n: string; u: InputUnit } }>
  >({});
  return (
    <div className="space-y-4">
      {can("owner", "manager", "procurement", "chef") && (
        <div className={`${card} flex flex-wrap items-end gap-3`}>
          <Field label="Location to count">
            <select className={input} value={loc} onChange={(e) => setLoc(e.target.value)}>
              <option value="">Choose…</option>
              {locs.map((l) => (
                <option key={l.id} value={l.id}>
                  {l.name}
                </option>
              ))}
            </select>
          </Field>
          <button
            className={btn}
            disabled={!loc || start.isPending}
            onClick={() => start.mutate({ _outlet: outlet.id, _location: loc })}
          >
            Start count
          </button>
        </div>
      )}
      <ErrorLine error={start.error ?? setLine.error ?? post.error} />
      {counts.data?.length === 0 && <Empty>No stock counts yet.</Empty>}
      {counts.data?.map((c) => {
        const e = entry[c.id] ?? { ing: "", q: { n: "", u: "kg" as InputUnit } };
        const ing = ings.find((i) => i.id === e.ing);
        const mine = lines.data?.filter((l) => l.count_id === c.id) ?? [];
        return (
          <div key={c.id} className={`${card} space-y-3`}>
            <div className="flex justify-between">
              <h3 className="font-semibold">
                {locs.find((l) => l.id === c.location_id)?.name} ·{" "}
                {new Date(c.created_at).toLocaleDateString("en-KE")}
              </h3>
              <span className="text-xs">{c.status}</span>
            </div>
            <Table head={["Ingredient", "Counted", "System said"]}>
              {mine.map((l) => {
                const i = ings.find((x) => x.id === l.ingredient_id);
                return (
                  <tr key={l.ingredient_id}>
                    <td className={td}>{i?.name}</td>
                    <td className={td}>{i && formatQty(Number(l.counted_qty), i.unit)}</td>
                    <td className={td}>
                      {l.system_qty == null || !i ? "—" : formatQty(Number(l.system_qty), i.unit)}
                    </td>
                  </tr>
                );
              })}
            </Table>
            {c.status === "open" && can("owner", "manager", "procurement", "chef") && (
              <div className="flex flex-wrap items-end gap-3">
                <Field label="Ingredient">
                  <select
                    className={input}
                    value={e.ing}
                    onChange={(ev) =>
                      setEntry({ ...entry, [c.id]: { ...e, ing: ev.target.value } })
                    }
                  >
                    <option value="">Choose…</option>
                    {ings.map((i) => (
                      <option key={i.id} value={i.id}>
                        {i.name}
                      </option>
                    ))}
                  </select>
                </Field>
                <div className="w-44">
                  <Field label="Counted">
                    {ing ? (
                      <QtyInput
                        unit={ing.unit}
                        value={e.q}
                        onChange={(q) => setEntry({ ...entry, [c.id]: { ...e, q } })}
                      />
                    ) : (
                      <input className={input} disabled />
                    )}
                  </Field>
                </div>
                <button
                  className={btnGhost}
                  disabled={
                    !ing ||
                    toBaseQty(
                      e.q.n,
                      inputUnitsFor(ing.unit).includes(e.q.u) ? e.q.u : inputUnitsFor(ing.unit)[0],
                    ) == null
                  }
                  onClick={() =>
                    setLine.mutate(
                      {
                        _count: c.id,
                        _ingredient: e.ing,
                        _counted: toBaseQty(
                          e.q.n,
                          inputUnitsFor(ing!.unit).includes(e.q.u)
                            ? e.q.u
                            : inputUnitsFor(ing!.unit)[0],
                        ),
                      },
                      {
                        onSuccess: () =>
                          setEntry({ ...entry, [c.id]: { ing: "", q: { n: "", u: e.q.u } } }),
                      },
                    )
                  }
                >
                  Save line
                </button>
                {can("owner", "manager") && (
                  <button className={btn} onClick={() => post.mutate({ _count: c.id })}>
                    Post count (adjust stock)
                  </button>
                )}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
