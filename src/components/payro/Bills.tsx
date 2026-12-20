import { useState } from "react";
import { Link } from "@tanstack/react-router";
import { BellRing, Check, ChevronRight } from "lucide-react";
import { Avatar } from "@/components/payro/States";
import {
  personName,
  useRestaurantSessions,
  useSendReminder,
  type Expense,
  type Participant,
} from "@/lib/data";
import { formatMoney } from "@/lib/money";
import { debtsOf, myOpenBills } from "@/lib/bills";

export function NeedToPayList({
  expenses,
  me,
  limit,
}: {
  expenses: Expense[];
  me: string;
  limit?: number;
}) {
  const sessions = useRestaurantSessions();
  const debts = debtsOf(expenses, me).slice(0, limit);
  if (!debts.length)
    return (
      <p className="rounded-2xl bg-surface px-4 py-3 text-xs text-muted-foreground">
        You don't owe anything right now.
      </p>
    );
  return (
    <div className="space-y-2">
      {debts.map(({ expense: e, share, left }) => {
        const session = e.group_id ? sessions.data?.get(e.group_id) : undefined;
        const to =
          (session?.staff_user_ids.includes(e.creator_id) ? session.restaurant_name : null) ??
          personName(e.creator) ??
          "Someone";
        return (
          <div
            key={share.id}
            className="flex items-center gap-3 rounded-2xl border border-border bg-white p-3"
          >
            <Avatar name={to} seed={e.creator_id} />
            <Link to="/expense/$id" params={{ id: e.id }} className="min-w-0 flex-1">
              <p className="truncate text-sm font-semibold text-navy">{e.merchant}</p>
              <p className="truncate text-xs text-muted-foreground">
                to {to}
                {share.status === "reminded" && " · reminded"}
              </p>
            </Link>
            <div className="text-right">
              <p className="text-sm font-bold text-destructive">{formatMoney(left, e.currency)}</p>
              <Link
                to="/pay"
                search={{ share: share.id }}
                className="mt-1 inline-flex h-7 items-center rounded-lg payro-gradient px-3 text-[11px] font-semibold text-white"
              >
                Pay
              </Link>
            </div>
          </div>
        );
      })}
    </div>
  );
}

export function MyBillsList({
  expenses,
  me,
  limit,
}: {
  expenses: Expense[];
  me: string;
  limit?: number;
}) {
  const bills = myOpenBills(expenses, me).slice(0, limit);
  if (!bills.length)
    return (
      <p className="rounded-2xl bg-surface px-4 py-3 text-xs text-muted-foreground">
        Nobody owes you on open bills.
      </p>
    );
  return (
    <div className="space-y-2">
      {bills.map(({ expense: e, due, paid, unpaid }) => {
        const pct = due === 0 ? 100 : Math.round((paid / due) * 100);
        return (
          <div key={e.id} className="rounded-2xl border border-border bg-white p-3">
            <div className="flex items-center gap-3">
              <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-accent text-sm font-bold text-primary">
                {e.groups?.emoji ?? e.merchant[0]}
              </div>
              <Link to="/expense/$id" params={{ id: e.id }} className="min-w-0 flex-1">
                <p className="truncate text-sm font-semibold text-navy">{e.merchant}</p>
                <p className="text-xs text-muted-foreground">
                  {formatMoney(paid, e.currency)} of {formatMoney(due, e.currency)} collected ·{" "}
                  {unpaid.length} to pay
                </p>
              </Link>
              <RemindAllButton expense={e} unpaid={unpaid} />
            </div>
            <div className="mt-2.5 h-1.5 overflow-hidden rounded-full bg-surface">
              <div className="h-full rounded-full bg-primary" style={{ width: `${pct}%` }} />
            </div>
          </div>
        );
      })}
    </div>
  );
}

function RemindAllButton({ expense, unpaid }: { expense: Expense; unpaid: Participant[] }) {
  const send = useSendReminder();
  const [state, setState] = useState<"idle" | "busy" | "done">("idle");
  const [note, setNote] = useState("");
  const members = unpaid.filter((p) => p.user_id);
  if (!members.length)
    return (
      <Link to="/expense/$id" params={{ id: expense.id }} className="text-muted-foreground">
        <ChevronRight className="h-4 w-4" />
      </Link>
    );
  return (
    <div className="text-right">
      <button
        type="button"
        disabled={state !== "idle"}
        onClick={async () => {
          setState("busy");
          let sent = 0;
          let last = "";
          for (const p of members) {
            try {
              await send.mutateAsync(p.id);
              sent += 1;
            } catch (error) {
              last = error instanceof Error ? error.message : "";
            }
          }
          setNote(sent ? `Reminded ${sent}` : last || "Not sent");
          setState("done");
        }}
        className="inline-flex h-8 items-center gap-1 rounded-lg border border-primary/30 px-2.5 text-[11px] font-semibold text-primary disabled:opacity-60"
      >
        {state === "done" ? (
          <Check className="h-3.5 w-3.5" />
        ) : (
          <BellRing className="h-3.5 w-3.5" />
        )}
        {state === "busy" ? "Sending…" : state === "done" ? "Sent" : "Remind"}
      </button>
      {note && (
        <p className="mt-1 max-w-28 text-[10px] leading-tight text-muted-foreground">{note}</p>
      )}
    </div>
  );
}
