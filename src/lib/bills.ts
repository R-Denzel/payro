import { outstanding, type Expense } from "@/lib/data";

/** Shares I still owe on other people's (or a restaurant's) bills. */
export function debtsOf(expenses: Expense[], me: string) {
  return expenses.flatMap((e) =>
    e.expense_participants
      .filter((p) => p.user_id === me && e.creator_id !== me && outstanding(p) > 0)
      .map((p) => ({ expense: e, share: p, left: outstanding(p) })),
  );
}

/** Open bills I created that others still owe on. */
export function myOpenBills(expenses: Expense[], me: string) {
  return expenses
    .filter((e) => e.creator_id === me && e.status === "open")
    .map((e) => {
      const others = e.expense_participants.filter((p) => p.user_id !== me);
      const due = others.reduce((s, p) => s + p.amount_due_cents, 0);
      const paid = others.reduce(
        (s, p) => s + Math.min(p.amount_paid_cents, p.amount_due_cents),
        0,
      );
      return { expense: e, due, paid, unpaid: others.filter((p) => outstanding(p) > 0) };
    })
    .filter((b) => b.unpaid.length > 0);
}
