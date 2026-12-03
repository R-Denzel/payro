# Payro Hospitality (phases 1-4)

Migrations (additive only; no existing table is altered or dropped, apart from two new columns on `bill_lines`):

| File | What it adds |
|---|---|
| `20261101000000_hospitality_foundation.sql` | organisations, properties, outlets, memberships and roles, plans and per-outlet subscriptions, append-only audit log, idempotency keys, additive/reversible link to legacy `restaurants` |
| `20261102000000_hospitality_guests_bills.sql` | guests, groups, table sessions, bills, allocations (equal / items / custom), payments, refunds, QR guest RPCs |
| `20261103000000_hospitality_inventory.sql` | suppliers, ingredients, locations, purchase orders, goods received, batches, append-only stock ledger, counts, wastage, reorder and expiry views |
| `20261104000000_hospitality_recipes_costing.sql` | menu items, versioned recipes and sub-recipes, costing, profitability, theoretical consumption, variance, Morning Briefing |
| `20261105000000_hospitality_mpesa.sql` | M-Pesa (PayHero STK Push) for bills: `outlets.payhero_channel_id`, PayHero references on `bill_payments`, `request_bill_mpesa` (staff), `complete_bill_mpesa_payment` (callback, service role only) |

## Rules the schema enforces

- A bill is what is owed; allocations say how it is shared; payments are actual settlement. Creating an allocation never marks anything paid.
- M-Pesa payments can only be confirmed by the PayHero callback (service role, `complete_bill_mpesa_payment`). Staff send a prompt from the bill page (Edge Function `payhero-bill-initiate`); it stays `pending` and counts as nothing paid until the callback confirms the exact amount with a receipt. Staff can no longer type in an M-Pesa payment by hand. Cash, card or other payments staff received are recorded as before.
- A prompt is "live" for 3 minutes: while live it blocks a second prompt for the same person (or whole bill), reserves its amount against what is owed, and blocks voiding the bill. After that a callback can still confirm it, because the money really moved; any overpayment then shows and is refunded.
- An outlet gets M-Pesa only after Payro sets `outlets.payhero_channel_id` (staff cannot set it). Until then the bill page says M-Pesa is not operational for that outlet.
- Stock balances come only from `stock_movements` (append-only). Issues and transfers cannot take stock below zero.
- Recipe versions are never edited; bill lines keep the version in force at the time of sale.
- Cost is `null` (shown as "Cost unknown") when an ingredient has no known cost. "Contribution after ingredient costs" is not net profit.
- Billing: choosing a plan records the choice per outlet only. No charge or invoice exists yet.

## Testing without touching a real database

```
npm run test:db
```

Runs every migration (including the existing ones) in an in-memory Postgres (PGlite) with a minimal stand-in for Supabase `auth` and `storage`, then runs the SQL behaviour tests in `supabase/tests/`. It never connects to a real project.

## Important: schema drift

`supabase/manual/*.sql` (restaurant sessions, invites, PayHero tables and RPCs) were applied by hand and are **not** in `supabase/migrations/`. The new migrations do not depend on them, but a fresh database built only from `migrations/` will not have those tables. Decide separately whether to fold the manual files into migrations.

## Applying to a real project

Not done. Review first, then run the four files in order against a staging project before production.
