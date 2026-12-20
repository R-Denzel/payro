import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { MobileFrame, TopBar } from "@/components/payro/Frame";
import { ExpenseSplitInvite } from "@/components/payro/ExpenseSplitInvite";
import { Avatar, ErrorNote, FieldError, Loading } from "@/components/payro/States";
import { BellRing, Check, Pencil, Trash2, X } from "lucide-react";
import {
  MpesaNumberPrompt,
  ShareRequestPanel,
  usePayoutNumber,
} from "@/components/payro/RequestMoney";
import {
  canEditExpense,
  currentUserId,
  claimExpenseItem,
  useDeleteExpense,
  useSendReminder,
  outstanding,
  participantName,
  personName,
  useExpense,
  useReceiptUrl,
  useCreatePaymentRequest,
  useRecordPayment,
} from "@/lib/data";
import { formatMoney, relativeDay, timeOfDay } from "@/lib/money";
import { requireProfileComplete } from "@/lib/route-guards";
import { getSupabase } from "@/lib/supabase";

export const Route = createFileRoute("/expense/$id")({
  ssr: false,
  beforeLoad: requireProfileComplete,
  component: ExpenseDetail,
});

function ExpenseDetail() {
  const { id } = Route.useParams();
  const client = useQueryClient();
  const me = currentUserId();
  const expense = useExpense(id);
  const receipt = useReceiptUrl(expense.data?.receipt_url ?? null);
  const record = useRecordPayment();
  const createRequest = useCreatePaymentRequest();
  const payout = usePayoutNumber();
  const [sheet, setSheet] = useState<{
    token: string;
    name: string;
    amount: number;
    phone: string | null;
  } | null>(null);
  const nav = useNavigate();
  const remind = useSendReminder();
  const remove = useDeleteExpense();
  const [reminded, setReminded] = useState<Set<string>>(new Set());
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [claimBusy, setClaimBusy] = useState<string | null>(null);
  const [claimError, setClaimError] = useState("");

  if (expense.isLoading)
    return (
      <MobileFrame showNav={false}>
        <TopBar back="/home" title="Expense" />
        <Loading />
      </MobileFrame>
    );
  if (expense.error || !expense.data)
    return (
      <MobileFrame showNav={false}>
        <TopBar back="/home" title="Expense" />
        <div className="px-5">
          <ErrorNote error={expense.error ?? new Error("Not found")} />
        </div>
      </MobileFrame>
    );

  const e = expense.data;
  const iAmCreator = e.creator_id === me;
  const paidBy = iAmCreator ? "You" : (personName(e.creator) ?? "Someone");
  const unpaidOthers = e.expense_participants.filter(
    (p) => p.user_id !== e.creator_id && outstanding(p) > 0,
  );
  const nameOf = (participantId: string) => {
    const p = e.expense_participants.find((x) => x.id === participantId);
    return p ? participantName(p, me) : "?";
  };
  const myParticipant = e.expense_participants.find((participant) => participant.user_id === me);

  async function toggleItemClaim(itemId: string, claimed: boolean) {
    setClaimBusy(itemId);
    setClaimError("");
    try {
      if (e.restaurant_id) {
        const supabase = getSupabase();
        if (!supabase) throw new Error("Supabase is not configured.");
        const { error } = await supabase.rpc("claim_restaurant_bill_item", {
          _item_id: itemId,
          _claim: !claimed,
        });
        if (error) throw new Error(error.message);
      } else {
        await claimExpenseItem(itemId, !claimed);
      }
      await client.invalidateQueries({ queryKey: ["expense", id] });
      await client.invalidateQueries({ queryKey: ["expenses"] });
    } catch (error) {
      setClaimError(
        error instanceof Error ? error.message : "Could not update your item selection.",
      );
    } finally {
      setClaimBusy(null);
    }
  }

  return (
    <MobileFrame showNav={false}>
      <TopBar
        back={e.group_id ? `/groups/${e.group_id}` : "/home"}
        title={e.merchant}
        subtitle={`${e.groups ? `${e.groups.emoji} ${e.groups.name} · ` : ""}${relativeDay(e.created_at)} ${timeOfDay(e.created_at)}`}
        right={
          canEditExpense(e, me) ? (
            <Link
              to="/expense/new"
              search={{ edit: e.id }}
              aria-label="Edit expense"
              className="h-10 w-10 rounded-full bg-surface flex items-center justify-center text-navy"
            >
              <Pencil className="h-4 w-4" />
            </Link>
          ) : undefined
        }
      />
      <div className="px-5 pb-6">
        <div className="rounded-3xl payro-gradient-dark p-5 text-white">
          <p className="text-white/60 text-xs uppercase tracking-wider">{e.category}</p>
          <p className="mt-1 text-3xl font-bold">{formatMoney(e.total_cents, e.currency)}</p>
          <p className="text-white/70 text-sm mt-0.5">
            {paidBy} paid · split{" "}
            {e.split_mode === "items"
              ? "by item"
              : e.split_mode === "custom"
                ? "by shares"
                : "equally"}
          </p>
          {e.status === "settled" && (
            <span className="mt-3 inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-emerald-500/20 border border-emerald-400/30 text-emerald-300 text-[10px] font-semibold">
              <Check className="h-3 w-3" /> SETTLED
            </span>
          )}
        </div>

        <p className="mt-6 mb-3 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
          Who owes what
        </p>
        {iAmCreator && unpaidOthers.length > 0 && !payout.isLoading && !payout.number && (
          <div className="mb-3">
            <MpesaNumberPrompt />
          </div>
        )}
        <div className="space-y-2">
          {e.expense_participants.map((p) => {
            const left = outstanding(p);
            const name = participantName(p, me);
            const isCreatorRow = p.user_id === e.creator_id;
            const canMarkPaid = left > 0 && (iAmCreator || p.user_id === me);
            return (
              <div
                key={p.id}
                className="flex items-center gap-3 py-2.5 px-3 rounded-2xl bg-surface"
              >
                <Avatar name={name === "You" ? "Me" : name} seed={p.user_id ?? p.id} />
                <div className="flex-1 min-w-0">
                  <p className="text-sm font-semibold text-navy truncate">{name}</p>
                  <p className="text-xs text-muted-foreground">
                    {isCreatorRow
                      ? "Paid the bill"
                      : left === 0
                        ? "Paid"
                        : p.amount_paid_cents > 0
                          ? `Paid ${formatMoney(p.amount_paid_cents, e.currency)} · ${formatMoney(left, e.currency)} left`
                          : "Pending"}
                  </p>
                </div>
                <div className="text-right">
                  <p className="text-sm font-bold text-navy">
                    {formatMoney(p.amount_due_cents, e.currency)}
                  </p>
                  {canMarkPaid &&
                    !isCreatorRow &&
                    (p.user_id === me ? (
                      <Link
                        to="/pay"
                        search={{ share: p.id }}
                        className="text-[11px] font-semibold text-primary"
                      >
                        Pay my share
                      </Link>
                    ) : (
                      <div className="flex items-center justify-end gap-3">
                        {p.user_id && (
                          <button
                            onClick={() =>
                              remind.mutate(p.id, {
                                onSuccess: () => setReminded((r) => new Set(r).add(p.id)),
                              })
                            }
                            disabled={remind.isPending || reminded.has(p.id)}
                            className="inline-flex items-center gap-1 text-[11px] font-semibold text-amber-700 disabled:opacity-60"
                          >
                            <BellRing className="h-3 w-3" />
                            {reminded.has(p.id) || p.status === "reminded" ? "Reminded" : "Remind"}
                          </button>
                        )}
                        <button
                          onClick={() => record.mutate({ participantId: p.id, provider: "cash" })}
                          disabled={record.isPending}
                          className="text-[11px] font-semibold text-muted-foreground disabled:opacity-50"
                        >
                          Mark paid
                        </button>
                        <button
                          onClick={() =>
                            createRequest.mutate(p.id, {
                              onSuccess: (token) =>
                                setSheet({ token, name, amount: left, phone: p.guest_phone }),
                            })
                          }
                          disabled={createRequest.isPending || !payout.number}
                          className="text-[11px] font-semibold text-primary disabled:opacity-50"
                        >
                          {createRequest.isPending && createRequest.variables === p.id
                            ? "…"
                            : "Request"}
                        </button>
                      </div>
                    ))}
                  {left === 0 && !isCreatorRow && (
                    <p className="text-[11px] font-semibold text-success">✓ Paid</p>
                  )}
                </div>
              </div>
            );
          })}
        </div>
        <FieldError error={record.error ?? createRequest.error ?? remind.error} />

        {e.expense_items.length > 0 && (
          <>
            <p className="mt-6 mb-3 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
              Items
            </p>
            <div className="rounded-2xl bg-white border border-border divide-y divide-border">
              {myParticipant && (
                <p className="px-3 pt-3 text-xs text-muted-foreground">
                  Select the items you had. Your share updates as items are claimed.
                </p>
              )}
              {e.expense_items.map((item) => (
                <div key={item.id} className="p-3">
                  <div className="flex justify-between text-sm">
                    <span className="text-navy">
                      {item.qty > 1 ? `${item.qty}× ` : ""}
                      {item.name}
                    </span>
                    <span className="font-semibold text-navy">
                      {formatMoney(item.price_cents, e.currency)}
                    </span>
                  </div>
                  {item.item_claims.length > 0 && (
                    <p className="text-[11px] text-muted-foreground mt-0.5">
                      {item.item_claims.map((c) => nameOf(c.participant_id)).join(", ")}
                    </p>
                  )}
                  {myParticipant && e.status === "open" && (
                    <button
                      type="button"
                      onClick={() =>
                        toggleItemClaim(
                          item.id,
                          item.item_claims.some(
                            (claim) => claim.participant_id === myParticipant.id,
                          ),
                        )
                      }
                      disabled={claimBusy !== null}
                      className="mt-2 rounded-full bg-emerald-50 px-3 py-1 text-xs font-semibold text-emerald-900 disabled:opacity-50"
                    >
                      {claimBusy === item.id
                        ? "Saving…"
                        : item.item_claims.some(
                              (claim) => claim.participant_id === myParticipant.id,
                            )
                          ? "Remove my selection"
                          : "I had this"}
                    </button>
                  )}
                </div>
              ))}
              {(e.service_cents > 0 || e.tax_cents > 0) && (
                <div className="p-3 text-xs text-muted-foreground space-y-0.5">
                  {e.service_cents > 0 && (
                    <div className="flex justify-between">
                      <span>Service charge</span>
                      <span>{formatMoney(e.service_cents, e.currency)}</span>
                    </div>
                  )}
                  {e.tax_cents > 0 && (
                    <div className="flex justify-between">
                      <span>Tax</span>
                      <span>{formatMoney(e.tax_cents, e.currency)}</span>
                    </div>
                  )}
                </div>
              )}
            </div>
            {claimError && (
              <p role="alert" className="mt-2 text-sm text-red-700">
                {claimError}
              </p>
            )}
          </>
        )}

        {iAmCreator &&
          !e.restaurant_id &&
          e.split_mode === "items" &&
          e.status === "open" &&
          e.expense_items.length > 0 && <ExpenseSplitInvite expenseId={e.id} />}

        {canEditExpense(e, me) && (
          <div className="mt-6 rounded-2xl border border-border p-4">
            {confirmDelete ? (
              <>
                <p className="text-sm font-semibold text-navy">Delete this expense?</p>
                <p className="mt-1 text-xs text-muted-foreground">
                  Everyone on it stops owing their share. This can't be undone.
                </p>
                <div className="mt-3 flex gap-2">
                  <button
                    onClick={() => setConfirmDelete(false)}
                    className="h-10 flex-1 rounded-xl border border-border text-sm font-semibold text-navy"
                  >
                    Keep it
                  </button>
                  <button
                    onClick={() =>
                      remove.mutate(e.id, {
                        onSuccess: () =>
                          nav({ to: e.group_id ? `/groups/${e.group_id}` : "/home" }),
                      })
                    }
                    disabled={remove.isPending}
                    className="h-10 flex-1 rounded-xl bg-destructive text-sm font-semibold text-white disabled:opacity-60"
                  >
                    {remove.isPending ? "Deleting…" : "Delete"}
                  </button>
                </div>
                <FieldError error={remove.error} />
              </>
            ) : (
              <button
                onClick={() => setConfirmDelete(true)}
                className="flex w-full items-center gap-2 text-sm font-semibold text-destructive"
              >
                <Trash2 className="h-4 w-4" /> Delete expense
              </button>
            )}
            <p className="mt-2 text-[11px] text-muted-foreground">
              You can edit or delete this until someone pays towards it.
            </p>
          </div>
        )}

        {receipt.data && (
          <a href={receipt.data} target="_blank" rel="noreferrer" className="block mt-6">
            <img
              src={receipt.data}
              alt="Receipt"
              className="w-full max-h-80 object-contain rounded-2xl border border-border bg-surface"
            />
          </a>
        )}
      </div>

      {sheet && (
        <div
          className="fixed inset-0 z-50 bg-black/40 flex items-end lg:items-center justify-center animate-fade-in"
          onClick={() => setSheet(null)}
        >
          <div
            onClick={(ev) => ev.stopPropagation()}
            className="w-full max-w-[520px] rounded-t-3xl lg:rounded-3xl bg-white p-6 pb-[calc(env(safe-area-inset-bottom)_+_1.5rem)]"
          >
            <div className="flex items-center justify-between mb-4">
              <h2 className="text-lg font-bold text-navy">Request from {sheet.name}</h2>
              <button
                onClick={() => setSheet(null)}
                aria-label="Close"
                className="h-9 w-9 rounded-full bg-surface flex items-center justify-center"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <ShareRequestPanel
              token={sheet.token}
              name={sheet.name}
              amountCents={sheet.amount}
              currency={e.currency}
              reason={e.merchant}
              phone={sheet.phone}
            />
          </div>
        </div>
      )}
    </MobileFrame>
  );
}
