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
import { usePesapalLink, useSetPesapalLink } from "@/lib/data";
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
          <PaymentMethodsSetting access={access} />
          <PesapalSetting access={access} />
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
      <p className="mt-2 text-xs leading-5 text-slate-500">
        KES bills can be paid by M-Pesa, Airtel Money or card, and UGX bills by MTN MoMo, Airtel
        Money or card. Cash works for both.
      </p>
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

const METHODS = ["online", "cash"] as const;
/** What guests can choose from on Pesapal's page. */
const ONLINE_CHOICES: Record<RestaurantCurrency, string> = {
  KES: "M-Pesa, Airtel Money or card",
  UGX: "MTN MoMo, Airtel Money or card",
};

/** Which methods guests see when they settle a bill. */
function PaymentMethodsSetting({ access }: { access: RestaurantAccess }) {
  const client = useQueryClient();
  const canEdit = access.role === "owner" || access.role === "manager";
  const q = useQuery({
    queryKey: ["restaurant-payment-methods", access.id],
    queryFn: async () => {
      const { data, error } = await getSupabase()!
        .from("restaurants")
        .select("accepted_payment_methods")
        .eq("id", access.id)
        .single();
      if (error) throw error;
      // Networks chosen before Pesapal (M-Pesa, card, MTN, Airtel) all count as online.
      const saved = (data.accepted_payment_methods ?? []) as string[];
      return METHODS.filter((m) =>
        m === "cash" ? saved.includes(m) : saved.some((x) => x !== "cash"),
      ) as string[];
    },
  });
  const [picked, setPicked] = useState<string[] | null>(null);
  const current = picked ?? (q.data?.length ? q.data : [...METHODS]);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ text: string; error?: boolean } | null>(null);

  async function save() {
    setBusy(true);
    setNote(null);
    try {
      const { error } = await getSupabase()!
        .from("restaurants")
        .update({ accepted_payment_methods: current })
        .eq("id", access.id);
      if (error) throw error;
      await client.invalidateQueries({ queryKey: ["restaurant-payment-methods", access.id] });
      setPicked(null);
      setNote({ text: "Saved. Guests see these methods when they settle up." });
    } catch (error) {
      setNote({
        text: error instanceof Error ? error.message : "Could not save payment methods.",
        error: true,
      });
    } finally {
      setBusy(false);
    }
  }

  if (q.isLoading) return null;
  if (q.error) return <p className="mt-6 text-sm text-red-700">{q.error.message}</p>;
  return (
    <div className="mt-6 border-t border-slate-100 pt-5">
      <p className="text-sm text-slate-500">Payment methods guests can use</p>
      <div className="mt-2 grid gap-2 sm:grid-cols-2">
        {METHODS.map((m) => (
          <label
            key={m}
            className="flex items-center gap-2 rounded-xl border px-3 py-2 text-sm has-[:disabled]:opacity-60"
          >
            <input
              type="checkbox"
              checked={current.includes(m)}
              disabled={!canEdit || busy}
              onChange={(e) =>
                setPicked(e.target.checked ? [...current, m] : current.filter((x) => x !== m))
              }
            />
            {m === "cash" ? "Cash at the counter" : `Online: ${ONLINE_CHOICES[access.currency]}`}
          </label>
        ))}
      </div>
      {canEdit && (
        <button
          type="button"
          onClick={save}
          disabled={busy || picked === null || current.length === 0}
          className="mt-3 h-10 rounded-xl bg-emerald-800 px-4 text-sm font-semibold text-white disabled:opacity-50"
        >
          {busy ? "Saving…" : "Save payment methods"}
        </button>
      )}
      {!canEdit && (
        <p className="mt-1 text-xs text-slate-500">Only an owner or manager can change these.</p>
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

/** Links the restaurant's own Pesapal account, where guests' online payments go. Owners only. */
function PesapalSetting({ access }: { access: RestaurantAccess }) {
  const link = usePesapalLink(access.id);
  const update = useSetPesapalLink(access.id);
  const [editing, setEditing] = useState(false);
  const [consumerKey, setConsumerKey] = useState("");
  const [consumerSecret, setConsumerSecret] = useState("");
  const isOwner = access.role === "owner";
  const linked = Boolean(link.data?.linked);

  function close() {
    setEditing(false);
    setConsumerKey("");
    setConsumerSecret("");
  }

  if (link.isLoading) return null;
  if (link.error) return <p className="mt-6 text-sm text-red-700">{link.error.message}</p>;
  return (
    <div className="mt-6 border-t border-slate-100 pt-5">
      <p className="text-sm text-slate-500">Online payments (Pesapal)</p>
      <p className={`mt-2 text-sm leading-6 ${linked ? "text-emerald-900" : "text-amber-800"}`}>
        {linked
          ? `Linked to the Pesapal account with key ending ${link.data!.key_hint}. Guests' online payments go straight to it.`
          : "Not linked yet, so guests can only pay cash. Online payments go to your restaurant's own Pesapal account."}
      </p>
      {!isOwner && (
        <p className="mt-1 text-xs text-slate-500">Only the owner can link or change Pesapal.</p>
      )}
      {isOwner && !editing && (
        <div className="mt-3 flex flex-wrap gap-2">
          <button
            type="button"
            onClick={() => {
              update.reset();
              setEditing(true);
            }}
            disabled={update.isPending}
            className="h-10 rounded-xl bg-emerald-800 px-4 text-sm font-semibold text-white disabled:opacity-50"
          >
            {linked ? "Change account" : "Link Pesapal"}
          </button>
          {linked && (
            <button
              type="button"
              onClick={() => {
                if (window.confirm("Unlink Pesapal? Guests will only be able to pay cash."))
                  update.mutate(null);
              }}
              disabled={update.isPending}
              className="h-10 rounded-xl border px-4 text-sm font-semibold text-slate-700 disabled:opacity-50"
            >
              Unlink
            </button>
          )}
        </div>
      )}
      {isOwner && editing && (
        <form
          className="mt-3 grid gap-3"
          autoComplete="off"
          onSubmit={(e) => {
            e.preventDefault();
            update.mutate({ consumerKey, consumerSecret }, { onSuccess: close });
          }}
        >
          <p className="text-xs leading-5 text-slate-500">
            Open a Pesapal business account for your restaurant at pesapal.com. Pesapal emails you a
            consumer key and a consumer secret. Payro checks them with Pesapal and stores the secret
            encrypted.
          </p>
          <label className="text-sm">
            Consumer key
            <input
              value={consumerKey}
              onChange={(e) => setConsumerKey(e.target.value)}
              autoComplete="off"
              spellCheck={false}
              required
              className="mt-1 h-10 w-full rounded-xl border px-3 text-sm"
            />
          </label>
          <label className="text-sm">
            Consumer secret
            <input
              type="password"
              value={consumerSecret}
              onChange={(e) => setConsumerSecret(e.target.value)}
              autoComplete="new-password"
              required
              className="mt-1 h-10 w-full rounded-xl border px-3 text-sm"
            />
          </label>
          <div className="flex gap-2">
            <button
              type="submit"
              disabled={update.isPending || !consumerKey.trim() || !consumerSecret.trim()}
              className="h-10 rounded-xl bg-emerald-800 px-4 text-sm font-semibold text-white disabled:opacity-50"
            >
              {update.isPending ? "Checking with Pesapal…" : "Save"}
            </button>
            <button
              type="button"
              onClick={close}
              disabled={update.isPending}
              className="h-10 rounded-xl border px-4 text-sm font-semibold text-slate-700 disabled:opacity-50"
            >
              Cancel
            </button>
          </div>
        </form>
      )}
      {update.error && (
        <p role="alert" className="mt-2 text-sm text-red-700">
          {update.error.message}
        </p>
      )}
    </div>
  );
}
