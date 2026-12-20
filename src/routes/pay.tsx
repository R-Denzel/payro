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
  useOnlinePaymentStatus,
  useRecordPayment,
  useRestaurantPaymentOptions,
  useRestaurantSessions,
  useSetPaymentNote,
  useStartOnlinePayment,
  type OnlineMethod,
  type PaymentProvider,
} from "@/lib/data";
import { formatMoney } from "@/lib/money";
import { requireProfileComplete } from "@/lib/route-guards";

export const Route = createFileRoute("/pay")({
  ssr: false,
  beforeLoad: requireProfileComplete,
  validateSearch: (
    search: Record<string, unknown>,
  ): { share?: string; group?: string; payment?: string } => ({
    share: typeof search.share === "string" ? search.share : undefined,
    group: typeof search.group === "string" ? search.group : undefined,
    // Set when the card payment page sends the guest back.
    payment: typeof search.payment === "string" ? search.payment : undefined,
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

// Paying a restaurant: each method says what happens next.
const restaurantMethods: Record<
  PaymentProvider,
  { name: string; sub: string; color: string; initial: string }
> = {
  mpesa: { name: "M-Pesa", sub: "Prompt on your phone", color: "bg-emerald-600", initial: "M" },
  card: { name: "Card", sub: "Visa or Mastercard", color: "bg-sky-700", initial: "C" },
  mtn: { name: "MTN MoMo", sub: "Prompt on your phone", color: "bg-yellow-500", initial: "M" },
  airtel: { name: "Airtel Money", sub: "Prompt on your phone", color: "bg-red-600", initial: "A" },
  cash: { name: "Cash", sub: "Pay at the counter", color: "bg-navy", initial: "$" },
};
const PHONE_HINT: Partial<Record<PaymentProvider, { label: string; placeholder: string }>> = {
  mpesa: { label: "M-Pesa phone number", placeholder: "0712 345 678" },
  mtn: { label: "MTN MoMo phone number", placeholder: "0772 123 456" },
  airtel: { label: "Airtel Money phone number", placeholder: "0752 123 456" },
};

function Pay() {
  const me = currentUserId();
  const search = Route.useSearch();
  const nav = useNavigate();
  const queryClient = useQueryClient();
  const expenses = useExpenses();
  const restaurantSessions = useRestaurantSessions();
  const record = useRecordPayment();
  const startOnline = useStartOnlinePayment();
  const [selected, setSelected] = useState<string | null>(search.share ?? null);
  const [method, setMethod] = useState<PaymentProvider>("mpesa");
  const [restaurantMethod, setRestaurantMethod] = useState<PaymentProvider | null>(null);
  const [reference, setReference] = useState("");
  const [phoneNumber, setPhoneNumber] = useState("");
  const [pendingPayment, setPendingPayment] = useState<{
    id: string;
    method: PaymentProvider;
  } | null>(search.payment ? { id: search.payment, method: "card" } : null);
  const [done, setDone] = useState<{
    id: string;
    amount: number;
    to: string;
    currency: string;
    method: PaymentProvider;
    reference?: string;
  } | null>(null);
  const online = useOnlinePaymentStatus(pendingPayment?.id ?? null);
  const onlineStatus = online.data?.status;
  useEffect(() => {
    if (onlineStatus === "success") {
      void Promise.all([
        queryClient.invalidateQueries({ queryKey: ["expenses"] }),
        queryClient.invalidateQueries({ queryKey: ["payments"] }),
        queryClient.invalidateQueries({ queryKey: ["notifications"] }),
      ]);
    }
  }, [onlineStatus, queryClient]);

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
            // Restaurant bills are paid to the restaurant itself, through IntaSend or in cash.
            isRestaurant: Boolean(e.restaurant_id),
            amount: outstanding(p),
          };
        }),
    );
  const backTo = search.group ? `/groups/${search.group}` : "/home";
  const debt = debts.find((d) => d.participant.id === selected) ?? null;
  const options = useRestaurantPaymentOptions(debt?.isRestaurant ? debt.participant.id : null);
  const offered = options.data?.methods ?? [];
  // A restaurant bill outside a session still shows the restaurant, not the staff member.
  const payee = (debt?.isRestaurant && options.data?.restaurant_name) || debt?.to || "";
  const chosen: PaymentProvider | null =
    restaurantMethod && offered.includes(restaurantMethod)
      ? restaurantMethod
      : (offered[0] ?? null);

  const confirmation =
    done ??
    (onlineStatus === "success" && pendingPayment && online.data
      ? {
          id: pendingPayment.id,
          amount: online.data.amountCents,
          to: online.data.to ?? "the restaurant",
          currency: online.data.currency,
          method: online.data.method,
          reference: undefined,
          confirmed: true,
        }
      : null);
  if (confirmation)
    return <PaymentReceipt payment={confirmation} onDone={() => nav({ to: backTo })} />;

  if (pendingPayment) {
    const name = restaurantMethods[online.data?.method ?? pendingPayment.method].name;
    const isCard = (online.data?.method ?? pendingPayment.method) === "card";
    return (
      <MobileFrame showNav={false}>
        <TopBar back="/home" title={`${name} payment`} />
        <div className="px-6 py-8 text-center">
          {onlineStatus === "failed" || onlineStatus === "cancelled" ? (
            <>
              <h2 className="text-xl font-bold text-navy">Payment was not completed</h2>
              <p className="mt-2 text-sm text-muted-foreground">
                No money was taken and nothing was recorded. You can try again.
              </p>
              <button
                onClick={() => {
                  setPendingPayment(null);
                  if (search.payment) nav({ to: "/pay", search: { share: search.share } });
                }}
                className="mt-6 w-full h-14 rounded-2xl payro-gradient text-white font-semibold"
              >
                Back to bill
              </button>
            </>
          ) : (
            <>
              <div className="mx-auto h-16 w-16 rounded-full bg-emerald-50 flex items-center justify-center text-2xl font-bold text-emerald-700">
                {name.charAt(0)}
              </div>
              <h2 className="mt-5 text-xl font-bold text-navy">
                {isCard ? "Confirming your card payment" : "Check your phone"}
              </h2>
              <p className="mt-2 text-sm text-muted-foreground">
                {isCard
                  ? "We're waiting for the card payment to be confirmed. This usually takes a few seconds."
                  : `Approve the ${name} prompt on your phone and enter your PIN.`}
                {online.data?.amountCents
                  ? ` Amount: ${formatMoney(online.data.amountCents, online.data.currency)}${online.data.to ? ` to ${online.data.to}` : ""}.`
                  : ""}
              </p>
              <p className="mt-4 text-xs text-muted-foreground">Waiting for confirmation…</p>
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
  }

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
                <Avatar name={payee} seed={debt.expense.creator_id} className="h-8 w-8 text-xs" />
                <p className="text-sm text-navy">
                  to <span className="font-semibold">{payee}</span> · {debt.expense.merchant}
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
              <RestaurantPay
                debt={{ ...debt, to: payee }}
                loading={options.isLoading}
                error={options.error}
                offered={offered}
                chosen={chosen}
                onChoose={setRestaurantMethod}
                phoneNumber={phoneNumber}
                onPhone={setPhoneNumber}
                starting={startOnline.isPending}
                startError={startOnline.error}
                onPay={(m) =>
                  startOnline.mutate(
                    {
                      participantId: debt.participant.id,
                      method: m,
                      phoneNumber: m === "card" ? undefined : phoneNumber,
                      returnUrl:
                        m === "card"
                          ? `${window.location.origin}/pay?share=${debt.participant.id}`
                          : undefined,
                    },
                    {
                      onSuccess: ({ paymentId, checkoutUrl }) => {
                        if (checkoutUrl) window.location.assign(checkoutUrl);
                        else setPendingPayment({ id: paymentId, method: m });
                      },
                    },
                  )
                }
                onBack={() => nav({ to: backTo })}
              />
            ) : (
              <>
                <div className="mt-4 rounded-2xl bg-sky-50 border border-sky-100 p-3 flex gap-2 text-xs text-sky-900">
                  <Info className="h-4 w-4 shrink-0 mt-0.5" />
                  Send the money with your usual app, then record it here. Payro doesn't move money
                  between friends.
                </div>
                <p className="mt-6 text-xs uppercase tracking-wider text-muted-foreground font-semibold mb-3">
                  How did you pay?
                </p>
                <div className="space-y-2">
                  {methods.map((m) => (
                    <MethodRow
                      key={m.id}
                      on={method === m.id}
                      onClick={() => setMethod(m.id)}
                      {...m}
                    />
                  ))}
                </div>
                {method !== "cash" && (
                  <input
                    value={reference}
                    onChange={(e) => setReference(e.target.value.toUpperCase())}
                    placeholder="Transaction code (optional), e.g. SLK4H7XQ2P"
                    className="mt-3 w-full h-12 rounded-xl border border-border bg-surface px-3 text-sm font-medium outline-none focus:border-primary"
                  />
                )}
                <FieldError error={record.error} />
                <button
                  onClick={() =>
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
                    )
                  }
                  disabled={record.isPending}
                  className="mt-6 w-full h-14 rounded-2xl payro-gradient text-white font-semibold shadow-glow active:scale-[0.99] transition disabled:opacity-60"
                >
                  {record.isPending ? "Recording…" : "Record payment"}
                </button>
              </>
            )}
          </>
        )}
      </div>
    </MobileFrame>
  );
}

function MethodRow({
  on,
  onClick,
  name,
  sub,
  color,
  initial,
}: {
  on: boolean;
  onClick: () => void;
  name: string;
  sub: string;
  color: string;
  initial: string;
}) {
  return (
    <button
      onClick={onClick}
      aria-pressed={on}
      className={`w-full flex items-center gap-3 p-3 rounded-2xl border transition ${on ? "border-primary bg-accent" : "border-border bg-white"}`}
    >
      <div
        className={`h-11 w-11 rounded-xl ${color} flex items-center justify-center text-white font-bold`}
      >
        {initial}
      </div>
      <div className="flex-1 text-left">
        <p className="text-sm font-semibold text-navy">{name}</p>
        <p className="text-xs text-muted-foreground">{sub}</p>
      </div>
      <div
        className={`h-5 w-5 rounded-full border-2 ${on ? "border-primary bg-primary" : "border-border"} flex items-center justify-center`}
      >
        {on && <Check className="h-3 w-3 text-white" strokeWidth={3} />}
      </div>
    </button>
  );
}

/** Paying a restaurant: methods it takes for this bill's currency, then a prompt, a card page or cash. */
function RestaurantPay({
  debt,
  loading,
  error,
  offered,
  chosen,
  onChoose,
  phoneNumber,
  onPhone,
  starting,
  startError,
  onPay,
  onBack,
}: {
  debt: { to: string; amount: number; expense: { currency: string } };
  loading: boolean;
  error: unknown;
  offered: PaymentProvider[];
  chosen: PaymentProvider | null;
  onChoose: (m: PaymentProvider) => void;
  phoneNumber: string;
  onPhone: (v: string) => void;
  starting: boolean;
  startError: unknown;
  onPay: (m: OnlineMethod) => void;
  onBack: () => void;
}) {
  if (loading) return <Loading />;
  if (error) return <ErrorNote error={error} />;
  const onlineOnly = offered.filter((m) => m !== "cash");
  const phone = chosen ? PHONE_HINT[chosen] : undefined;
  const wholeOnly = chosen !== "card" && chosen !== "cash" && debt.amount % 100 !== 0;
  return (
    <>
      <div className="mt-4 rounded-2xl bg-emerald-50 border border-emerald-100 p-3 flex gap-2 text-xs text-emerald-900">
        <Info className="h-4 w-4 shrink-0 mt-0.5" />
        {onlineOnly.length
          ? `You pay ${debt.to} directly. Your share is marked paid as soon as the payment is confirmed.`
          : `${debt.to} doesn't take payments in the app yet. Pay at the counter and they'll mark your share paid.`}
      </div>
      <p className="mt-6 text-xs uppercase tracking-wider text-muted-foreground font-semibold mb-3">
        Pay with
      </p>
      <div className="space-y-2">
        {offered.map((id) => (
          <MethodRow
            key={id}
            on={chosen === id}
            onClick={() => onChoose(id)}
            {...restaurantMethods[id]}
          />
        ))}
      </div>
      {phone && (
        <>
          <label className="mt-3 block text-sm font-medium text-navy" htmlFor="pay-phone">
            {phone.label}
          </label>
          <input
            id="pay-phone"
            type="tel"
            value={phoneNumber}
            onChange={(e) => onPhone(e.target.value)}
            placeholder={phone.placeholder}
            autoComplete="tel"
            className="mt-2 w-full h-12 rounded-xl border border-border bg-surface px-3 text-sm font-medium outline-none focus:border-primary"
          />
        </>
      )}
      {wholeOnly && (
        <p className="mt-2 text-xs text-destructive">
          Mobile money takes whole amounts. Ask the restaurant to round this share, or pay by
          another method.
        </p>
      )}
      {chosen === "cash" ? (
        <>
          <div className="mt-4 rounded-2xl border border-border bg-white p-4 text-sm text-navy">
            Pay {formatMoney(debt.amount, debt.expense.currency)} at the counter and tell them your
            name. The restaurant marks your share paid in Payro, and you'll get a notification.
          </div>
          <button
            onClick={onBack}
            className="mt-6 w-full h-14 rounded-2xl border border-border bg-white font-semibold text-navy"
          >
            Done
          </button>
        </>
      ) : (
        chosen && (
          <>
            <FieldError error={startError} />
            <button
              onClick={() => onPay(chosen as OnlineMethod)}
              disabled={starting || wholeOnly || (Boolean(phone) && !phoneNumber.trim())}
              className="mt-6 w-full h-14 rounded-2xl payro-gradient text-white font-semibold shadow-glow active:scale-[0.99] transition disabled:opacity-60"
            >
              {starting
                ? "Starting payment…"
                : chosen === "card"
                  ? `Pay ${formatMoney(debt.amount, debt.expense.currency)} by card`
                  : `Send ${restaurantMethods[chosen].name} prompt`}
            </button>
          </>
        )
      )}
    </>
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
    /** Confirmed by the payment provider, not just recorded by hand. */
    confirmed?: boolean;
  };
  onDone: () => void;
}) {
  const setNote = useSetPaymentNote();
  const [note, setNoteText] = useState("");
  const [saved, setSaved] = useState(false);
  const [at] = useState(() => new Date());
  const confirmedByProvider = Boolean(payment.confirmed);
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
              ? `${METHOD_NAME[payment.method]} confirmed this payment. ${payment.to} has been notified.`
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
