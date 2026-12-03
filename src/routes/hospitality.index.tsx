import { createFileRoute } from "@tanstack/react-router";
import { useState } from "react";
import { useOutlet } from "@/components/hospitality/Shell";
import { Empty, ErrorLine, NotOperational, Page, Stat, card } from "@/components/hospitality/ui";
import { formatMoney } from "@/lib/money";
import { formatCost, useRows, useRpcQuery } from "@/lib/hospitality";

export const Route = createFileRoute("/hospitality/")({ component: Overview });

type Briefing = {
  day: string;
  bills: number;
  billed_cents: number;
  collected_cents: number;
  open_bills_total: number;
  top_items: { name: string; qty: number }[];
  low_stock: { ingredient: string; on_hand: number; reorder_level: number }[];
  expiring_soon: { ingredient: string; batch: string | null; expiry_date: string; qty: number }[];
  open_purchase_orders: number;
  wastage_cents: number;
  menu_items_without_cost: number;
};

function Overview() {
  const { outlet } = useOutlet();
  const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
  const [day, setDay] = useState(yesterday);
  const b = useRpcQuery<Briefing>(["briefing", outlet.id, day], "morning_briefing", {
    _outlet: outlet.id,
    _day: day,
  });
  const sub = useRows<{ plan_code: string; status: string }>(["sub", outlet.id], (c) =>
    c
      .from("outlet_subscriptions")
      .select("plan_code,status")
      .eq("outlet_id", outlet.id)
      .in("status", ["trialing", "active", "past_due"]),
  );
  const plan = sub.data?.[0];
  const d = b.data;
  return (
    <Page
      title="Morning Briefing"
      subtitle={`${outlet.name}. Every figure below is counted from recorded bills, payments and stock movements. Nothing is estimated.`}
      actions={
        <label className="text-sm">
          <span className="mr-2 text-slate-600">Day</span>
          <input
            type="date"
            value={day}
            onChange={(e) => setDay(e.target.value)}
            className="rounded-xl border border-slate-300 px-3 py-2 text-sm"
          />
        </label>
      }
    >
      <ErrorLine error={b.error} />
      {b.isLoading && <p className="text-slate-500">Loading…</p>}
      {d && (
        <>
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <Stat label="Bills" value={d.bills} />
            <Stat label="Billed" value={formatMoney(Number(d.billed_cents))} />
            <Stat
              label="Collected on those bills"
              value={formatMoney(Number(d.collected_cents))}
              note="Only payments recorded as confirmed"
            />
            <Stat label="Bills still open (all days)" value={d.open_bills_total} />
          </div>
          <div className="grid gap-4 lg:grid-cols-2">
            <section className={card}>
              <h2 className="font-semibold">Top sellers</h2>
              {d.top_items.length === 0 ? (
                <Empty>No sales recorded that day.</Empty>
              ) : (
                <ol className="mt-3 space-y-1 text-sm">
                  {d.top_items.map((t) => (
                    <li key={t.name} className="flex justify-between">
                      <span>{t.name}</span>
                      <span className="text-slate-500">{t.qty}</span>
                    </li>
                  ))}
                </ol>
              )}
            </section>
            <section className={card}>
              <h2 className="font-semibold">Needs attention</h2>
              <ul className="mt-3 space-y-2 text-sm">
                <li>
                  Open purchase orders: <b>{d.open_purchase_orders}</b>
                </li>
                <li>
                  Wastage recorded that day: <b>{formatCost(Number(d.wastage_cents))}</b>
                </li>
                <li>
                  Menu items with unknown cost: <b>{d.menu_items_without_cost}</b>
                </li>
                {d.low_stock.map((l) => (
                  <li key={l.ingredient} className="text-amber-800">
                    Low stock: {l.ingredient} ({Number(l.on_hand)} left, reorder at{" "}
                    {Number(l.reorder_level)})
                  </li>
                ))}
                {d.expiring_soon.map((e, i) => (
                  <li key={i} className="text-amber-800">
                    Expiring by {e.expiry_date}: {e.ingredient}
                    {e.batch ? ` (batch ${e.batch})` : ""}
                  </li>
                ))}
              </ul>
            </section>
          </div>
        </>
      )}
      <section className={`${card} space-y-3`}>
        <h2 className="font-semibold">Subscription for this outlet</h2>
        <p className="text-sm text-slate-600">
          {plan
            ? `Plan selected: ${plan.plan_code.replace(/_/g, " ")} (${plan.status}).`
            : "No plan selected yet. Choose one in Settings."}
        </p>
        <NotOperational title="Billing and invoices">
          Selecting a plan records your choice only. No payment is taken and no invoice is created
          yet.
        </NotOperational>
        <NotOperational title="Payro POS and Payro Connect">
          These are not built yet. Bills here are entered by staff, and sales come only from those
          bills.
        </NotOperational>
      </section>
    </Page>
  );
}
