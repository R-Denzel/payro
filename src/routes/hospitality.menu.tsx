import { createFileRoute } from "@tanstack/react-router";
import { useState } from "react";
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
  CONTRIBUTION_LABEL,
  CONTRIBUTION_NOTE,
  formatCost,
  inputUnitsFor,
  toBaseQty,
  useRows,
  useRpc,
  useWrite,
  type BaseUnit,
  type InputUnit,
} from "@/lib/hospitality";

export const Route = createFileRoute("/hospitality/menu")({ component: Menu });

type Tab = "items" | "recipes" | "profit";
function Menu() {
  const [tab, setTab] = useState<Tab>("profit");
  return (
    <Page
      title="Menu & costing"
      subtitle="Recipes are versioned: changing one never rewrites past sales. Costs come from the latest goods received; if an ingredient has no cost, the dish shows 'Cost unknown' instead of a guess."
    >
      <Tabs
        value={tab}
        onChange={setTab}
        tabs={[
          ["profit", "Profitability"],
          ["recipes", "Recipes"],
          ["items", "Menu items"],
        ]}
      />
      {tab === "profit" && <Profit />}
      {tab === "recipes" && <Recipes />}
      {tab === "items" && <Items />}
    </Page>
  );
}

type ProfitRow = {
  menu_item_id: string;
  name: string;
  category: string | null;
  price_cents: number;
  net_price_cents: number;
  cost_per_portion_cents: number | null;
  contribution_cents: number | null;
  contribution_pct: number | null;
  cost_complete: boolean;
  missing: string[];
};
function Profit() {
  const { outlet } = useOutlet();
  const rows = useRows<ProfitRow>(
    ["profit", outlet.id],
    (c) => c.rpc("menu_profitability", { _outlet: outlet.id }) as never,
  );
  return (
    <div className={`${card} space-y-3`}>
      <p className="text-sm text-slate-600">
        <b>{CONTRIBUTION_LABEL}.</b> {CONTRIBUTION_NOTE}
      </p>
      {rows.data?.length === 0 ? (
        <Empty>Add menu items and recipes to see profitability.</Empty>
      ) : (
        <Table head={["Dish", "Price", "Price ex tax", "Ingredient cost", CONTRIBUTION_LABEL, "%"]}>
          {rows.data?.map((r) => (
            <tr key={r.menu_item_id}>
              <td className={td}>
                {r.name}
                {!r.cost_complete && (
                  <span className="block text-xs text-amber-800">
                    {r.missing.length ? `No cost for: ${r.missing.join(", ")}` : "No recipe yet"}
                  </span>
                )}
              </td>
              <td className={td}>{formatMoney(Number(r.price_cents))}</td>
              <td className={td}>{formatCost(Number(r.net_price_cents))}</td>
              <td className={td}>
                {formatCost(
                  r.cost_per_portion_cents == null ? null : Number(r.cost_per_portion_cents),
                )}
              </td>
              <td className={td}>
                {r.contribution_cents == null
                  ? "Unknown"
                  : formatCost(Number(r.contribution_cents))}
              </td>
              <td className={td}>
                {r.contribution_pct == null ? "—" : `${Number(r.contribution_pct)}%`}
              </td>
            </tr>
          ))}
        </Table>
      )}
    </div>
  );
}

function Items() {
  const { outlet, can } = useOutlet();
  const write = useWrite();
  const [f, setF] = useState({ name: "", category: "", price: "", rate: "16", inc: true });
  const items = useRows<{
    id: string;
    name: string;
    category: string | null;
    price_cents: number;
    tax_rate_bp: number;
    price_includes_tax: boolean;
    active: boolean;
  }>(["items", outlet.org_id], (c) =>
    c
      .from("menu_items")
      .select("id,name,category,price_cents,tax_rate_bp,price_includes_tax,active")
      .eq("org_id", outlet.org_id)
      .order("name"),
  );
  const price = parseMoney(f.price);
  return (
    <div className="space-y-4">
      {can("owner", "manager", "chef") && (
        <div className={`${card} flex flex-wrap items-end gap-3`}>
          <Field label="Name">
            <input
              className={input}
              value={f.name}
              onChange={(e) => setF({ ...f, name: e.target.value })}
            />
          </Field>
          <Field label="Category">
            <input
              className={input}
              value={f.category}
              onChange={(e) => setF({ ...f, category: e.target.value })}
            />
          </Field>
          <div className="w-32">
            <Field label="Price (KES)">
              <input
                className={input}
                inputMode="decimal"
                value={f.price}
                onChange={(e) => setF({ ...f, price: e.target.value })}
              />
            </Field>
          </div>
          <div className="w-24">
            <Field label="Tax %">
              <input
                className={input}
                inputMode="decimal"
                value={f.rate}
                onChange={(e) => setF({ ...f, rate: e.target.value })}
              />
            </Field>
          </div>
          <label className="flex items-center gap-2 pb-2 text-sm">
            <input
              type="checkbox"
              checked={f.inc}
              onChange={(e) => setF({ ...f, inc: e.target.checked })}
            />{" "}
            Price includes tax
          </label>
          <button
            className={btn}
            disabled={!f.name.trim() || price == null || write.isPending}
            onClick={() =>
              write.mutate(
                (c) =>
                  c.from("menu_items").insert({
                    org_id: outlet.org_id,
                    name: f.name.trim(),
                    category: f.category.trim() || null,
                    price_cents: price,
                    tax_rate_bp: Math.round((Number(f.rate) || 0) * 100),
                    price_includes_tax: f.inc,
                  }),
                { onSuccess: () => setF({ ...f, name: "", price: "" }) },
              )
            }
          >
            Add item
          </button>
          <ErrorLine error={write.error} />
        </div>
      )}
      <div className={card}>
        {items.data?.length === 0 ? (
          <Empty>No menu items yet.</Empty>
        ) : (
          <Table head={["Item", "Category", "Price", "Tax"]}>
            {items.data?.map((m) => (
              <tr key={m.id}>
                <td className={td}>{m.name}</td>
                <td className={td}>{m.category ?? "—"}</td>
                <td className={td}>{formatMoney(Number(m.price_cents))}</td>
                <td className={td}>
                  {Number(m.tax_rate_bp) / 100}% {m.price_includes_tax ? "included" : "added"}
                </td>
              </tr>
            ))}
          </Table>
        )}
      </div>
    </div>
  );
}

type Ing = { id: string; name: string; unit: BaseUnit };
type Draft = {
  id: string | null;
  kind: "dish" | "sub_recipe";
  name: string;
  target: string;
  yieldQty: string;
  lines: { ing: string; q: { n: string; u: InputUnit }; trim: string }[];
};
function Recipes() {
  const { outlet, can } = useOutlet();
  const save = useRpc("save_recipe");
  const ings = useRows<Ing>(["ings", outlet.org_id], (c) =>
    c
      .from("ingredients")
      .select("id,name,unit")
      .eq("org_id", outlet.org_id)
      .eq("active", true)
      .order("name"),
  );
  const items = useRows<{ id: string; name: string }>(["items-min", outlet.org_id], (c) =>
    c.from("menu_items").select("id,name").eq("org_id", outlet.org_id).order("name"),
  );
  const recipes = useRows<{
    id: string;
    name: string;
    kind: string;
    menu_item_id: string | null;
    output_ingredient_id: string | null;
    current_version_id: string | null;
  }>(["recipes", outlet.org_id], (c) =>
    c
      .from("recipes")
      .select("id,name,kind,menu_item_id,output_ingredient_id,current_version_id")
      .eq("org_id", outlet.org_id)
      .order("name"),
  );
  const versions = useRows<{ id: string; recipe_id: string; version: number; yield_qty: number }>(
    ["rvers", outlet.org_id],
    (c) => c.from("recipe_versions").select("id,recipe_id,version,yield_qty").order("version"),
  );
  const vlines = useRows<{
    version_id: string;
    ingredient_id: string;
    qty_base: number;
    trim_loss_pct: number;
  }>(["rlines", outlet.org_id], (c) =>
    c.from("recipe_version_lines").select("version_id,ingredient_id,qty_base,trim_loss_pct"),
  );
  const [d, setD] = useState<Draft | null>(null);
  const ing = (id: string) => ings.data?.find((i) => i.id === id);
  const unitOf = (id: string): InputUnit =>
    inputUnitsFor(ing(id)?.unit ?? "g")[
      inputUnitsFor(ing(id)?.unit ?? "g").length - 1 === 0 ? 0 : 1
    ] ?? "g";
  const blank = (kind: "dish" | "sub_recipe"): Draft => ({
    id: null,
    kind,
    name: "",
    target: "",
    yieldQty: "1",
    lines: [{ ing: "", q: { n: "", u: "g" }, trim: "0" }],
  });
  const edit = (r: NonNullable<typeof recipes.data>[number]) => {
    const v = versions.data?.find((x) => x.id === r.current_version_id);
    setD({
      id: r.id,
      kind: r.kind as "dish" | "sub_recipe",
      name: r.name,
      target: r.menu_item_id ?? r.output_ingredient_id ?? "",
      yieldQty: String(v ? Number(v.yield_qty) : 1),
      lines: (vlines.data?.filter((l) => l.version_id === r.current_version_id) ?? []).map((l) => ({
        ing: l.ingredient_id,
        q: {
          n: String(Number(l.qty_base)),
          u:
            ing(l.ingredient_id)?.unit === "each"
              ? "each"
              : ((ing(l.ingredient_id)?.unit as InputUnit) ?? "g"),
        },
        trim: String(Number(l.trim_loss_pct)),
      })),
    });
  };
  const lines =
    d?.lines.map((l) => {
      const i = ing(l.ing);
      const u =
        i && inputUnitsFor(i.unit).includes(l.q.u) ? l.q.u : i ? inputUnitsFor(i.unit)[0] : "g";
      const q = toBaseQty(l.q.n, u);
      return i && q && q > 0
        ? { ingredient_id: i.id, qty_base: q, trim_loss_pct: Number(l.trim) || 0 }
        : null;
    }) ?? [];
  const yieldN = Number(d?.yieldQty);
  void unitOf;
  return (
    <div className="space-y-4">
      {can("owner", "manager", "chef") && !d && (
        <div className="flex gap-2">
          <button className={btn} onClick={() => setD(blank("dish"))}>
            New dish recipe
          </button>
          <button className={btnGhost} onClick={() => setD(blank("sub_recipe"))}>
            New sub-recipe (sauce, stock, dough…)
          </button>
        </div>
      )}
      {d && (
        <div className={`${card} space-y-3`}>
          <h2 className="font-semibold">
            {d.id
              ? "New version of " + d.name
              : d.kind === "dish"
                ? "New dish recipe"
                : "New sub-recipe"}
          </h2>
          <div className="flex flex-wrap items-end gap-3">
            <Field label="Recipe name">
              <input
                className={input}
                value={d.name}
                disabled={!!d.id}
                onChange={(e) => setD({ ...d, name: e.target.value })}
              />
            </Field>
            {!d.id &&
              (d.kind === "dish" ? (
                <Field label="Menu item">
                  <select
                    className={input}
                    value={d.target}
                    onChange={(e) => setD({ ...d, target: e.target.value })}
                  >
                    <option value="">Choose…</option>
                    {items.data
                      ?.filter((m) => !recipes.data?.some((r) => r.menu_item_id === m.id))
                      .map((m) => (
                        <option key={m.id} value={m.id}>
                          {m.name}
                        </option>
                      ))}
                  </select>
                </Field>
              ) : (
                <Field
                  label="Produces ingredient"
                  hint="Create the prep ingredient first (Stock > Ingredients)."
                >
                  <select
                    className={input}
                    value={d.target}
                    onChange={(e) => setD({ ...d, target: e.target.value })}
                  >
                    <option value="">Choose…</option>
                    {ings.data
                      ?.filter((i) => !recipes.data?.some((r) => r.output_ingredient_id === i.id))
                      .map((i) => (
                        <option key={i.id} value={i.id}>
                          {i.name}
                        </option>
                      ))}
                  </select>
                </Field>
              ))}
            <div className="w-40">
              <Field
                label={
                  d.kind === "dish"
                    ? "Portions per batch"
                    : `Output per batch (${ing(d.target)?.unit ?? "g"})`
                }
                hint={
                  d.kind === "sub_recipe" ? "Net amount after cooking or trimming loss." : undefined
                }
              >
                <input
                  className={input}
                  inputMode="decimal"
                  value={d.yieldQty}
                  onChange={(e) => setD({ ...d, yieldQty: e.target.value })}
                />
              </Field>
            </div>
          </div>
          {d.lines.map((l, i) => {
            const x = ing(l.ing);
            const units = x ? inputUnitsFor(x.unit) : (["g"] as InputUnit[]);
            return (
              <div key={i} className="flex flex-wrap items-end gap-3">
                <Field label={i === 0 ? "Ingredient" : ""}>
                  <select
                    className={input}
                    value={l.ing}
                    onChange={(e) =>
                      setD({
                        ...d,
                        lines: d.lines.map((y, j) =>
                          j === i
                            ? {
                                ...y,
                                ing: e.target.value,
                                q: {
                                  ...y.q,
                                  u: inputUnitsFor(ing(e.target.value)?.unit ?? "g")[
                                    inputUnitsFor(ing(e.target.value)?.unit ?? "g").length - 1
                                  ],
                                },
                              }
                            : y,
                        ),
                      })
                    }
                  >
                    <option value="">Choose…</option>
                    {ings.data
                      ?.filter((o) => o.id !== d.target)
                      .map((o) => (
                        <option key={o.id} value={o.id}>
                          {o.name}
                        </option>
                      ))}
                  </select>
                </Field>
                <div className="w-40">
                  <Field label={i === 0 ? "Quantity in the dish" : ""}>
                    <div className="flex gap-1">
                      <input
                        className={input}
                        inputMode="decimal"
                        value={l.q.n}
                        onChange={(e) =>
                          setD({
                            ...d,
                            lines: d.lines.map((y, j) =>
                              j === i ? { ...y, q: { ...y.q, n: e.target.value } } : y,
                            ),
                          })
                        }
                      />
                      <select
                        className={`${input} w-20`}
                        value={units.includes(l.q.u) ? l.q.u : units[0]}
                        onChange={(e) =>
                          setD({
                            ...d,
                            lines: d.lines.map((y, j) =>
                              j === i ? { ...y, q: { ...y.q, u: e.target.value as InputUnit } } : y,
                            ),
                          })
                        }
                      >
                        {units.map((u) => (
                          <option key={u}>{u}</option>
                        ))}
                      </select>
                    </div>
                  </Field>
                </div>
                <div className="w-28">
                  <Field label={i === 0 ? "Trim loss %" : ""}>
                    <input
                      className={input}
                      inputMode="decimal"
                      value={l.trim}
                      onChange={(e) =>
                        setD({
                          ...d,
                          lines: d.lines.map((y, j) =>
                            j === i ? { ...y, trim: e.target.value } : y,
                          ),
                        })
                      }
                    />
                  </Field>
                </div>
                {d.lines.length > 1 && (
                  <button
                    className={btnGhost}
                    onClick={() => setD({ ...d, lines: d.lines.filter((_, j) => j !== i) })}
                  >
                    Remove
                  </button>
                )}
              </div>
            );
          })}
          <div className="flex flex-wrap gap-2">
            <button
              className={btnGhost}
              onClick={() =>
                setD({ ...d, lines: [...d.lines, { ing: "", q: { n: "", u: "g" }, trim: "0" }] })
              }
            >
              Add ingredient
            </button>
            <button
              className={btn}
              disabled={
                save.isPending ||
                !d.name.trim() ||
                (!d.target && !d.id) ||
                !(yieldN > 0) ||
                lines.some((l) => !l)
              }
              onClick={() =>
                save.mutate(
                  {
                    _org: outlet.org_id,
                    _recipe: d.id,
                    _name: d.name,
                    _kind: d.kind,
                    _yield: yieldN,
                    _lines: lines,
                    _menu_item: d.kind === "dish" ? d.target || null : null,
                    _output_ingredient: d.kind === "sub_recipe" ? d.target || null : null,
                  },
                  { onSuccess: () => setD(null) },
                )
              }
            >
              Save as new version
            </button>
            <button className={btnGhost} onClick={() => setD(null)}>
              Cancel
            </button>
          </div>
          <ErrorLine error={save.error} />
        </div>
      )}
      <div className={card}>
        {recipes.data?.length === 0 ? (
          <Empty>No recipes yet.</Empty>
        ) : (
          <Table head={["Recipe", "Type", "Current version", ""]}>
            {recipes.data?.map((r) => {
              const v = versions.data?.find((x) => x.id === r.current_version_id);
              return (
                <tr key={r.id}>
                  <td className={td}>{r.name}</td>
                  <td className={td}>{r.kind === "dish" ? "Dish" : "Sub-recipe"}</td>
                  <td className={td}>
                    v{v?.version ?? "?"} ·{" "}
                    {versions.data?.filter((x) => x.recipe_id === r.id).length} saved
                  </td>
                  <td className={td}>
                    {can("owner", "manager", "chef") && (
                      <button className={btnGhost} onClick={() => edit(r)}>
                        Edit (new version)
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
