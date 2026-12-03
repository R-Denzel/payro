import { createFileRoute } from "@tanstack/react-router";
import { useState } from "react";
import { useOutlet } from "@/components/hospitality/Shell";
import {
  Empty,
  ErrorLine,
  NotOperational,
  Page,
  Table,
  card,
  td,
} from "@/components/hospitality/ui";
import { formatCost, formatQty, useRows, type BaseUnit } from "@/lib/hospitality";

export const Route = createFileRoute("/hospitality/reports")({ component: Reports });

type V = {
  ingredient_id: string;
  name: string;
  unit: BaseUnit;
  theoretical_qty: number;
  actual_qty: number;
  wastage_qty: number;
  variance_qty: number;
  variance_cost_cents: number | null;
  counts_posted: boolean;
};
function Reports() {
  const { outlet } = useOutlet();
  const today = new Date().toISOString().slice(0, 10);
  const weekAgo = new Date(Date.now() - 7 * 86_400_000).toISOString().slice(0, 10);
  const [from, setFrom] = useState(weekAgo);
  const [to, setTo] = useState(today);
  const rows = useRows<V>(
    ["variance", outlet.id, from, to],
    (c) =>
      c.rpc("consumption_variance", {
        _outlet: outlet.id,
        _from: new Date(from).toISOString(),
        _to: new Date(new Date(to).getTime() + 86_400_000).toISOString(),
      }) as never,
  );
  const counted = rows.data?.[0]?.counts_posted ?? false;
  return (
    <Page
      title="Actual vs theoretical"
      subtitle="Theoretical use is what the recipes say should have been used for the dishes sold (from bills, using the recipe version at the time of sale). Actual use is what left stock in the same period."
    >
      <div className="flex flex-wrap gap-3 text-sm">
        <label>
          From{" "}
          <input
            type="date"
            value={from}
            onChange={(e) => setFrom(e.target.value)}
            className="rounded-xl border border-slate-300 px-3 py-2"
          />
        </label>
        <label>
          To{" "}
          <input
            type="date"
            value={to}
            onChange={(e) => setTo(e.target.value)}
            className="rounded-xl border border-slate-300 px-3 py-2"
          />
        </label>
      </div>
      <ErrorLine error={rows.error} />
      {rows.data && !counted && (
        <div className="rounded-2xl border border-amber-300 bg-amber-50 p-4 text-sm text-amber-900">
          No stock count was posted in this period, so usage that was never recorded (issues,
          wastage) cannot show up. Read the variance below as indicative only until you post a
          count.
        </div>
      )}
      <div className={card}>
        {rows.data?.length === 0 ? (
          <Empty>No sales with recipes or stock usage in this period.</Empty>
        ) : (
          <Table
            head={[
              "Ingredient",
              "Should have used",
              "Actually left stock",
              "of which wastage",
              "Difference",
              "Value of difference",
            ]}
          >
            {rows.data?.map((r) => (
              <tr key={r.ingredient_id}>
                <td className={td}>{r.name}</td>
                <td className={td}>{formatQty(Number(r.theoretical_qty), r.unit)}</td>
                <td className={td}>{formatQty(Number(r.actual_qty), r.unit)}</td>
                <td className={td}>{formatQty(Number(r.wastage_qty), r.unit)}</td>
                <td className={`${td} ${Number(r.variance_qty) > 0 ? "text-red-700" : ""}`}>
                  {Number(r.variance_qty) > 0 ? "+" : ""}
                  {formatQty(Number(r.variance_qty), r.unit)}
                </td>
                <td className={td}>
                  {r.variance_cost_cents == null
                    ? "Cost unknown"
                    : formatCost(Number(r.variance_cost_cents))}
                </td>
              </tr>
            ))}
          </Table>
        )}
      </div>
      <NotOperational title="Consolidated multi-outlet reporting">
        Reports cover one outlet at a time for now.
      </NotOperational>
    </Page>
  );
}
