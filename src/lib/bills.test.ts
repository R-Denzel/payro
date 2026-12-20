import { describe, expect, it } from "vitest";
import { debtsOf, myOpenBills } from "./bills";
import type { Expense, Participant } from "./data";

const part = (id: string, user: string | null, due: number, paid = 0): Participant => ({
  id,
  expense_id: "e",
  user_id: user,
  guest_name: user ? null : "Guest",
  guest_phone: null,
  share_weight: 1,
  amount_due_cents: due,
  amount_paid_cents: paid,
  status: paid >= due ? "paid" : "pending",
  profiles: null,
});
const bill = (id: string, creator: string, parts: Participant[]): Expense => ({
  id,
  group_id: null,
  restaurant_id: null,
  creator_id: creator,
  merchant: id,
  category: "Food",
  currency: "KES",
  subtotal_cents: 0,
  service_cents: 0,
  tax_cents: 0,
  total_cents: parts.reduce((s, p) => s + p.amount_due_cents, 0),
  split_mode: "equal",
  status: "open",
  receipt_url: null,
  created_at: "2026-12-21T00:00:00Z",
  creator: null,
  groups: null,
  expense_participants: parts,
});

describe("bills", () => {
  const list = [
    bill("lunch", "ann", [part("a1", "ann", 500, 500), part("a2", "me", 500), part("a3", "bob", 500, 500)]),
    bill("taxi", "me", [part("b1", "me", 300, 300), part("b2", "ann", 300, 100), part("b3", null, 300)]),
    bill("paid", "me", [part("c1", "me", 300, 300), part("c2", "bob", 300, 300)]),
  ];

  it("lists what I still owe on other people's bills", () => {
    expect(debtsOf(list, "me").map((d) => [d.expense.id, d.left])).toEqual([["lunch", 500]]);
  });

  it("lists my open bills with what's been collected", () => {
    const bills = myOpenBills(list, "me");
    expect(bills.map((b) => [b.expense.id, b.paid, b.due, b.unpaid.length])).toEqual([
      ["taxi", 100, 600, 2],
    ]);
  });
});
