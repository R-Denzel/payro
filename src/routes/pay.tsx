import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { MobileFrame, TopBar } from "@/components/payro/Frame";
import { Avatar, EmptyState, ErrorNote, FieldError, Loading } from "@/components/payro/States";
import { Check, Info, PartyPopper } from "lucide-react";
import {
  currentUserId,
  outstanding,
  personName,
  useExpenses,
  useInitiatePayHeroPayment,
  usePayHeroPaymentStatus,
  useRecordPayment,
  useRestaurantSessions,
  useSetPaymentNote,
  type PaymentProvider,
} from "@/lib/data";
import { formatMoney } from "@/lib/money";
import { requireProfileComplete } from "@/lib/route-guards";

export const Route = createFileRoute("/pay")({
  ssr: false,
  beforeLoad: requireProfileComplete,
  validateSearch: (search: Record<string, unknown>): { share?: string; group?: string } => ({
    share: typeof search.share === "string" ? search.share : undefined,
    group: typeof search.group === "string" ? search.group : undefined,
  }),
  component: Pay,
});

const methods: {
  id: PaymentProvider;
  name: string;
  sub: string;
  color: string;
  initial: string;
}[] = [
  { id: "mpesa", name: "M-Pesa", sub: "Sent via M-Pesa", color: "bg-emerald-600", initial: "M" },
  { id: "airtel", name: "Airtel Money", sub: "Sent via Airtel", color: "bg-red-600", initial: "A" },
  { id: "mtn", name: "MTN MoMo", sub: "Sent via MoMo", color: "bg-yellow-500", initial: "M" },
  { id: "cash", name: "Cash", sub: "Paid in person", color: "bg-navy", initial: "C" },
];

function Pay() {
  const me = currentUserId();
  const search = Route.useSearch();
  const nav = useNavigate();
  const queryClient = useQueryClient();
  const expenses = useExpenses();
  const restaurantSessions = useRestaurantSessions();
  const record = useRecordPayment();
  const initiatePayHero = useInitiatePayHeroPayment();
  const [selected, setSelected] = useState<string | null>(search.share ?? null);
  const [method, setMethod] = useState<PaymentProvider>("mpesa");
  const [reference, setReference] = useState("");
  const [phoneNumber, setPhoneNumber] = useState("");
  const [pendingPayment, setPendingPayment] = useState<{
    id: string;
    amount: number;
    to: string;
    currency: string;
  } | null>(null);
  const [done, setDone] = useState<{
    id: string;
    amount: number;
    to: string;
    currency: string;
    method: PaymentProvider;
    reference?: string;
  } | null>(null);
  const payHeroStatus = usePayHeroPaymentStatus(pendingPayment?.id ?? null);
  useEffect(() => {
    if (payHeroStatus.data === "success") {
      void Promise.all([
        queryClient.invalidateQueries({ queryKey: ["expenses"] }),
        queryClient.invalidateQueries({ queryKey: ["payments"] }),
        queryClient.invalidateQueries({ queryKey: ["notifications"] }),
      ]);
    }
  }, [payHeroStatus.data, queryClient]);

  // Shares I owe to other people. From a group's "Settle up", only that group's.
  // A restaurant bill is owed to the restaurant itself, not to the staff account that added it.
  const debts = (expenses.data ?? [])
    .filter((e) => !search.group || e.group_id === search.group)
    .flatMap((e) =>
      e.expense_participants
        .filter((p) => p.user_id === me && e.creator_id !== me && outstanding(p) > 0)
        .map((p) => {
          const session = e.group_id ? restaurantSessions.data?.get(e.group_id) : undefined;
          const fromRestaurant = session?.staff_user_ids.includes(e.creator_id) ?? false;
          return {
            participant: p,
            expense: e,
            to:
              (fromRestaurant ? session?.restaurant_name : undefined) ??
              personName(e.creator) ??
              "Someone",
            // Restaurant bills are paid to the restaurant itself (PayHero needs restaurant_id).
            isRestaurant: Boolean(e.restaurant_id),
            amount: outstanding(p),
          };
        }),
    );
  const backTo = search.group ? `/groups/${search.group}` : "/home";
  const debt = debts.find((d) => d.participant.id === selected) ?? null;

  const confirmation =
    done ??
    (payHeroStatus.data === "success" && pendingPayment
      ? { ...pendingPayment, method: "mpesa" as PaymentProvider, reference: undefined }
      : null);
  if (confirmation)
    return <PaymentReceipt payment={confirmation} onDone={() => nav({ to: backTo })} />;

  if (pendingPayment)
    return (
      <MobileFrame showNav={false}>
        <TopBar back="/home" title="M-Pesa payment" />
        <div className="px-6 py-8 text-center">
          {payHeroStatus.data === "failed" || payHeroStatus.data === "cancelled" ? (
            <>
              <h2 className="text-xl font-bold text-navy">Payment was not completed</h2>
              <p className="mt-2 text-sm text-muted-foreground">
                No payment was recorded. Return to the bill to try again.
              </p>
              <button
                onClick={() => setPendingPayment(null)}
                className="mt-6 w-full h-14 rounded-2xl payro-gradient text-white font-semibold"
              >
                Back to bill
              </button>
            </>
          ) : (
            <>
              <div className="mx-auto h-16 w-16 rounded-full bg-emerald-50 flex items-center justify-center text-2xl">
                M
              </div>
              <h2 className="mt-5 text-xl font-bold text-navy">Check your phone</h2>
              <p className="mt-2 text-sm text-muted-foreground">
                Approve the M-Pesa prompt for{" "}
                {formatMoney(pendingPayment.amount, pendingPayment.currency)}. The payment will go
                to {pendingPayment.to}'s restaurant Till or Paybill.
              </p>
              <p className="mt-4 text-xs text-muted-foreground">Waiting for M-Pesa confirmation…</p>
              <button
                onClick={() => nav({ to: "/home" })}
                className="mt-6 w-full h-14 rounded-2xl border border-border bg-white font-semibold text-navy"
              >
                Continue in background
              </button>
            </>
          )}
        </div>
      </MobileFrame>
    );

  return (
    <MobileFrame showNav={false}>
      <TopBar back={backTo} title="Settle up" />
      <div className="px-6 pb-6">
        {expenses.isLoading ? (
          <Loading />
        ) : expenses.error ? (
          <ErrorNote error={expenses.error} onRetry={() => expenses.refetch()} />
        ) : debts.length === 0 ? (
          <EmptyState
            icon={<PartyPopper className="h-6 w-6" />}
            title="You're all settled"
            body={
              search.group
                ? "You don't owe anything in this group."
                : "You don't owe anyone right now."
            }
            action={
              <Link to={backTo} className="text-sm font-semibold text-primary">
                Back
              </Link>
            }
          />
        ) : !debt ? (
          <>
            <p className="text-xs uppercase tracking-wider text-muted-foreground font-semibold mb-3">
              What you owe
            </p>
            <div className="space-y-2">
              {debts.map((d) => (
                <button
                  key={d.participant.id}
                  onClick={() => setSelected(d.participant.id)}
                  className="w-full flex items-center gap-3 p-3 rounded-2xl border border-border bg-white text-left"
                >
                  <Avatar name={d.to} seed={d.expense.creator_id} />
                  <div className="flex-1 min-w-0">
                    <p className="text-sm font-semibold text-navy">{d.to}</p>
                    <p className="text-xs text-muted-foreground truncate">{d.expense.merchant}</p>
                  </div>
                  <span className="text-sm font-bold text-destructive">
                    {formatMoney(d.amount, d.expense.currency)}
                  </span>
                </button>
              ))}
            </div>
          </>
        ) : (
          <>
            <div className="rounded-3xl bg-gradient-to-br from-emerald-50 to-white border border-border p-5 text-center">
              <p className="text-xs uppercase tracking-wider text-muted-foreground font-semibold">
                Amount
              </p>
              <p className="mt-1 text-4xl font-bold text-navy">
                {formatMoney(debt.amount, debt.expense.currency)}
              </p>
              <div className="mt-3 flex items-center justify-center gap-2">
                <Avatar name={debt.to} seed={debt.expense.creator_id} className="h-8 w-8 text-xs" />
                <p className="text-sm text-navy">
                  to <span className="font-semibold">{debt.to}</span> · {debt.expense.merchant}
                </p>
              </div>
              <p className="mt-2 text-xs text-muted-foreground">
                Your share of {formatMoney(debt.expense.total_cents, debt.expense.currency)},{" "}
                {debt.expense.split_mode === "items"
                  ? "for the items you picked"
                  : debt.expense.split_mode === "custom"
                    ? "as set by the bill"
                    : `split equally ${debt.expense.expense_participants.length} ways`}
                {debt.participant.amount_paid_cents > 0 &&
                  `, after ${formatMoney(debt.participant.amount_paid_cents, debt.expense.currency)} already paid`}
                .
              </p>
              {debts.length > 1 && (
                <button
                  onClick={() => setSelected(null)}
                  className="mt-3 text-xs font-semibold text-primary"
                >
                  Choose a different debt
                </button>
              )}
            </div>

            {debt.isRestaurant ? (
              <div className="mt-4 rounded-2xl bg-emerald-50 border border-emerald-100 p-3 flex gap-2 text-xs text-emerald-900">
                <Info className="h-4 w-4 shrink-0 mt-0.5" />
                {debt.expense.currency === "KES"
                  ? `You pay ${debt.to} directly. Payro sends an M-Pesa prompt to your phone, and a confirmed payment goes straight to the restaurant's Till or Paybill.`
                  : `You pay ${debt.to} directly. Paying ${debt.expense.currency} bills in the app isn't available yet, so pay the restaurant at the counter.`}
              </div>
            ) : (
              <div className="mt-4 rounded-2xl bg-sky-50 border border-sky-100 p-3 flex gap-2 text-xs text-sky-900">
                <Info className="h-4 w-4 shrink-0 mt-0.5" />
                Send the money with your usual app, then record it here. Payro doesn't move money
                yet.
              </div>
            )}

            <p className="mt-6 text-xs uppercase tracking-wider text-muted-foreground font-semibold mb-3">
              {debt.isRestaurant ? "Pay with" : "How did you pay?"}
            </p>
            <div className="space-y-2">
              {methods
                .filter((m) => !debt.isRestaurant || m.id === "mpesa")
                .map((m) => {
                  const on = debt.isRestaurant ? m.id === "mpesa" : method === m.id;
                  return (
                    <button
                      key={m.id}
                      onClick={() => setMethod(m.id)}
                      className={`w-full flex items-center gap-3 p-3 rounded-2xl border transition ${on ? "border-primary bg-accent" : "border-border bg-white"}`}
                    >
                      <div
                        className={`h-11 w-11 rounded-xl ${m.color} flex items-center justify-center text-white font-bold`}
                      >
                        {m.initial}
                      </div>
                      <div className="flex-1 text-left">
                        <p className="text-sm font-semibold text-navy">{m.name}</p>
                        <p className="text-xs text-muted-foreground">{m.sub}</p>
                      </div>
                      <div
                        className={`h-5 w-5 rounded-full border-2 ${on ? "border-primary bg-primary" : "border-border"} flex items-center justify-center`}
                      >
                        {on && <Check className="h-3 w-3 text-white" strokeWidth={3} />}
                      </div>
                    </button>
                  );
                })}
            </div>

            {debt.isRestaurant ? (
              <>
                <label className="mt-3 block text-sm font-medium text-navy" htmlFor="payhero-phone">
                  M-Pesa phone number
                </label>
                <input
                  id="payhero-phone"
                  type="tel"
                  required
                  value={phoneNumber}
                  onChange={(e) => setPhoneNumber(e.target.value)}
                  placeholder="0712 345 678"
                  autoComplete="tel"
                  className="mt-2 w-full h-12 rounded-xl border border-border bg-surface px-3 text-sm font-medium outline-none focus:border-primary"
                />
                {debt.amount % 100 !== 0 && (
                  <p className="mt-2 text-xs text-destructive">
                    M-Pesa STK Push accepts whole-shilling amounts. Ask the restaurant to adjust
                    this share.
                  </p>
                )}
              </>
            ) : (
              method !== "cash" && (
                <input
                  value={reference}
                  onChange={(e) => setReference(e.target.value.toUpperCase())}
                  placeholder="Transaction code (optional), e.g. SLK4H7XQ2P"
                  className="mt-3 w-full h-12 rounded-xl border border-border bg-surface px-3 text-sm font-medium outline-none focus:border-primary"
                />
              )
            )}

            <FieldError error={debt.isRestaurant ? initiatePayHero.error : record.error} />
            <button
              onClick={() => {
                if (debt.isRestaurant) {
                  initiatePayHero.mutate(
                    { participantId: debt.participant.id, phoneNumber },
                    {
                      onSuccess: (id) =>
                        setPendingPayment({
                          id,
                          amount: debt.amount,
                          to: debt.to,
                          currency: debt.expense.currency,
                        }),
                    },
                  );
                  return;
                }
                record.mutate(
                  { participantId: debt.participant.id, provider: method, reference },
                  {
                    onSuccess: (id) =>
                      setDone({
                        id,
                        amount: debt.amount,
                        to: debt.to,
                        currency: debt.expense.currency,
                        method,
                        reference: reference || undefined,
                      }),
                  },
                );
              }}
              disabled={
                record.isPending ||
                initiatePayHero.isPending ||
                (debt.isRestaurant && (debt.amount % 100 !== 0 || debt.expense.currency !== "KES"))
              }
              className="mt-6 w-full h-14 rounded-2xl payro-gradient text-white font-semibold shadow-glow active:scale-[0.99] transition disabled:opacity-60"
            >
              {initiatePayHero.isPending
                ? "Starting payment…"
                : record.isPending
                  ? "Recording…"
                  : debt.isRestaurant
                    ? "Send M-Pesa prompt"
                    : "Record payment"}
            </button>
          </>
        )}
      </div>
    </MobileFrame>
  );
}

const METHOD_NAME: Record<PaymentProvider, string> = {
  mpesa: "M-Pesa",
  airtel: "Airtel Money",
  mtn: "MTN MoMo",
  card: "Card",
  cash: "Cash",
};

/** Proof of payment: amount, who it went to, method, reference, time, and an optional note. */
function PaymentReceipt({
  payment,
  onDone,
}: {
  payment: {
    id: string;
    amount: number;
    to: string;
    currency: string;
    method: PaymentProvider;
    reference?: string;
  };
  onDone: () => void;
}) {
  const setNote = useSetPaymentNote();
  const [note, setNoteText] = useState("");
  const [saved, setSaved] = useState(false);
  const [at] = useState(() => new Date());
  const confirmedByProvider = payment.method === "mpesa" && !payment.reference;
  const rows: [string, string][] = [
    ["Paid to", payment.to],
    ["Method", METHOD_NAME[payment.method]],
    ["Payro reference", payment.id.slice(0, 8).toUpperCase()],
    ...(payment.reference ? ([["Transaction code", payment.reference]] as [string, string][]) : []),
    [
      "Time",
      at.toLocaleString("en-KE", {
        day: "numeric",
        month: "short",
        hour: "2-digit",
        minute: "2-digit",
      }),
    ],
  ];
  return (
    <MobileFrame showNav={false}>
      <div className="flex min-h-full flex-col px-6 py-8 animate-fade-in">
        <div className="text-center">
          <div className="mx-auto h-20 w-20 rounded-full payro-gradient flex items-center justify-center shadow-glow animate-scale-in">
            <Check className="h-10 w-10 text-white" strokeWidth={3} />
          </div>
          <h2 className="mt-5 text-2xl font-bold text-navy">
            {confirmedByProvider ? "Payment confirmed" : "Payment recorded"}
          </h2>
          <p className="mt-1 text-3xl font-bold text-navy">
            {formatMoney(payment.amount, payment.currency)}
          </p>
          <p className="mt-1 text-xs text-muted-foreground">
            {confirmedByProvider
              ? "M-Pesa confirmed this payment. They've been notified."
              : "Recorded by you. They've been notified."}
          </p>
        </div>
        <div className="mt-6 rounded-2xl border border-dashed border-border bg-white divide-y divide-dashed divide-border">
          {rows.map(([k, v]) => (
            <div key={k} className="flex justify-between gap-3 px-4 py-2.5 text-sm">
              <span className="text-muted-foreground">{k}</span>
              <span className="text-right font-semibold text-navy">{v}</span>
            </div>
          ))}
        </div>
        <label
          className="mt-5 text-xs font-semibold uppercase tracking-wider text-muted-foreground"
          htmlFor="payment-note"
        >
          Add a note (optional)
        </label>
        <div className="mt-2 flex gap-2">
          <input
            id="payment-note"
            value={note}
            onChange={(e) => {
              setNoteText(e.target.value);
              setSaved(false);
            }}
            maxLength={280}
            placeholder="e.g. Paid from my sister's phone"
            className="h-11 min-w-0 flex-1 rounded-xl border border-border bg-surface px-3 text-sm outline-none focus:border-primary"
          />
          <button
            onClick={() =>
              setNote.mutate({ paymentId: payment.id, note }, { onSuccess: () => setSaved(true) })
            }
            disabled={!note.trim() || setNote.isPending || saved}
            className="h-11 rounded-xl border border-primary/30 px-4 text-sm font-semibold text-primary disabled:opacity-50"
          >
            {saved ? "Saved" : "Save"}
          </button>
        </div>
        <FieldError error={setNote.error} />
        <button
          onClick={onDone}
          className="mt-8 w-full h-14 rounded-2xl payro-gradient text-white font-semibold shadow-glow"
        >
          Done
        </button>
      </div>
    </MobileFrame>
  );
}
