import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { RestaurantShell } from "@/components/payro/RestaurantPortal";
import {
  CURRENCY_NAMES,
  RESTAURANT_CURRENCIES,
  getRestaurantAccess,
  type RestaurantAccess,
  type RestaurantCurrency,
} from "@/lib/restaurant-auth";
import { getSupabase } from "@/lib/supabase";
import { formatMoney, formatTotals } from "@/lib/money";

export function RestaurantSection({ kind }: { kind: "settlements" | "reports" | "settings" }) {
  const q = useQuery({
    queryKey: ["restaurant-section", kind],
    queryFn: async () => {
      const c = getSupabase()!;
      const access = await getRestaurantAccess();
      if (!access) throw new Error("Restaurant account not found");
      const { data: expenses, error } = await c
        .from("expenses")
        .select("id,merchant,currency,total_cents,status,created_at")
        .eq("restaurant_id", access.id)
        .order("created_at", { ascending: false });
      if (error) throw error;
      return { access, expenses: expenses ?? [] };
    },
  });
  if (q.isLoading) return <p>Loading…</p>;
  if (q.error) return <p role="alert">{q.error.message}</p>;
  const { access, expenses } = q.data!;
  const settled = expenses.filter((e) => e.status === "settled");
  return (
    <RestaurantShell access={access}>
      <h1 className="text-3xl font-semibold">
        {kind === "settlements"
          ? "Settlements"
          : kind === "reports"
            ? "Reports"
            : "Restaurant settings"}
      </h1>
      <p className="mt-2 text-slate-600">
        {kind === "settlements"
          ? "Payment and settlement status from verified Payro transaction records."
          : kind === "reports"
            ? "A summary of bills recorded for your restaurant."
            : "Restaurant profile and application status."}
      </p>
      {kind === "settlements" && (
        <div className="mt-6 rounded-3xl bg-white p-5">
          <p className="text-sm text-slate-500">Bills marked settled</p>
          <p className="mt-2 text-3xl font-semibold">
            {formatTotals(
              settled.map((e) => ({ cents: Number(e.total_cents), currency: e.currency })),
              access.currency,
            )}
          </p>
          <p className="mt-2 text-xs text-slate-500">
            Settlement values reflect completed bill records. Transaction transfers are handled by
            Payro payment services.
          </p>
        </div>
      )}
      {kind === "reports" && (
        <div className="mt-6 grid gap-4 sm:grid-cols-3">
          <Metric label="Total bills" value={String(expenses.length)} />
          <Metric
            label="Open bills"
            value={String(expenses.filter((e) => e.status === "open").length)}
          />
          <Metric
            label="Settled value"
            value={formatTotals(
              settled.map((e) => ({ cents: Number(e.total_cents), currency: e.currency })),
              access.currency,
            )}
          />
        </div>
      )}
      {kind === "settings" && (
        <div className="mt-6 max-w-2xl rounded-3xl bg-white p-6">
          <p className="text-sm text-slate-500">Restaurant</p>
          <p className="mt-1 text-xl font-semibold">{access.name}</p>
          <p className="mt-4 text-sm text-slate-500">Application status</p>
          <p className="mt-1 inline-flex rounded-full bg-amber-50 px-3 py-1 text-sm font-semibold capitalize text-amber-900">
            {access.status}
          </p>
          <CurrencySetting access={access} />
          <p className="mt-5 text-sm leading-6 text-slate-600">
            PayHero payments are being connected to each restaurant's own Till or Paybill. Payro
            must verify and link the restaurant's registered PayHero channel before customers can
            pay by M-Pesa. Contact Payro support if your restaurant's channel needs to be linked.
          </p>
        </div>
      )}
      <div className="mt-6 overflow-x-auto rounded-3xl bg-white p-5">
        <h2 className="font-semibold">
          {kind === "settlements" ? "Bill settlement history" : "Restaurant bill activity"}
        </h2>
        <table className="mt-4 w-full min-w-[520px] text-left text-sm">
          <thead className="text-xs uppercase text-slate-400">
            <tr>
              <th className="py-3">Bill</th>
              <th>Amount</th>
              <th>Status</th>
              <th>Date</th>
            </tr>
          </thead>
          <tbody>
            {expenses.map((e) => (
              <tr key={e.id} className="border-t">
                <td className="py-4 font-medium">{e.merchant}</td>
                <td>{formatMoney(Number(e.total_cents), e.currency)}</td>
                <td className="capitalize">{e.status}</td>
                <td>{new Date(e.created_at).toLocaleDateString()}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </RestaurantShell>
  );
}
function Metric({ label, value }: { label: string; value: string }) {
  return (
    <article className="rounded-2xl bg-white p-5">
      <p className="text-sm text-slate-500">{label}</p>
      <p className="mt-2 text-2xl font-semibold">{value}</p>
    </article>
  );
}

function CurrencySetting({ access }: { access: RestaurantAccess }) {
  const client = useQueryClient();
  const [value, setValue] = useState<RestaurantCurrency>(access.currency);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ text: string; error?: boolean } | null>(null);
  const canEdit = access.role === "owner" || access.role === "manager";
  const changed = value !== access.currency;

  async function save() {
    setBusy(true);
    setNote(null);
    try {
      const { error } = await getSupabase()!.rpc("set_restaurant_currency", {
        _restaurant_id: access.id,
        _currency: value,
      });
      if (error) throw error;
      await client.invalidateQueries();
      setNote({ text: `New bills will be in ${CURRENCY_NAMES[value]}.` });
    } catch (error) {
      setNote({
        text: error instanceof Error ? error.message : "Could not change the currency.",
        error: true,
      });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mt-6 border-t border-slate-100 pt-5">
      <label htmlFor="restaurant-currency" className="text-sm text-slate-500">
        Currency
      </label>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <select
          id="restaurant-currency"
          value={value}
          disabled={!canEdit || busy}
          onChange={(e) => setValue(e.target.value as RestaurantCurrency)}
          className="h-10 rounded-xl border bg-white px-3 text-sm disabled:opacity-60"
        >
          {RESTAURANT_CURRENCIES.map((c) => (
            <option key={c} value={c}>
              {CURRENCY_NAMES[c]}
            </option>
          ))}
        </select>
        {canEdit && (
          <button
            type="button"
            onClick={save}
            disabled={!changed || busy}
            className="h-10 rounded-xl bg-emerald-800 px-4 text-sm font-semibold text-white disabled:opacity-50"
          >
            {busy ? "Saving…" : "Save currency"}
          </button>
        )}
      </div>
      <p className="mt-2 text-xs leading-5 text-slate-500">
        New bills use this currency. Bills you already created keep theirs, and amounts are never
        converted between currencies.
        {!canEdit && " Only an owner or manager can change it."}
      </p>
      {value === "UGX" && (
        <p className="mt-2 text-xs leading-5 text-amber-800">
          M-Pesa through PayHero only takes KES, so guests can't pay UGX bills by M-Pesa yet.
        </p>
      )}
      {note && (
        <p
          role="status"
          className={`mt-2 text-sm ${note.error ? "text-red-700" : "text-emerald-900"}`}
        >
          {note.text}
        </p>
      )}
    </div>
  );
}
