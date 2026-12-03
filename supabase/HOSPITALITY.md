# Payro Hospitality (phases 1-4)

Migrations (additive only; no existing table is altered or dropped, apart from two new columns on `bill_lines`):

| File | What it adds |
|---|---|
| `20261101000000_hospitality_foundation.sql` | organisations, properties, outlets, memberships and roles, plans and per-outlet subscriptions, append-only audit log, idempotency keys, additive/reversible link to legacy `restaurants` |
| `20261102000000_hospitality_guests_bills.sql` | guests, groups, table sessions, bills, allocations (equal / items / custom), payments, refunds, QR guest RPCs |
| `20261103000000_hospitality_inventory.sql` | suppliers, ingredients, locations, purchase orders, goods received, batches, append-only stock ledger, counts, wastage, reorder and expiry views |
| `20261104000000_hospitality_recipes_costing.sql` | menu items, versioned recipes and sub-recipes, costing, profitability, theoretical consumption, variance, Morning Briefing |
| `20261105000000_backfill_legacy_restaurants.sql` | one-time, re-runnable backfill: every approved legacy restaurant with an owner or manager gets an organisation, outlet (linked by `legacy_restaurant_id`) and copied members. Legacy tables and flows are untouched. Undo with `undo_legacy_restaurant_backfill()` (service role; removes only organisations nobody has used yet). Restaurants approved later still adopt via `adopt_legacy_restaurant`. |

## Rules the schema enforces

- A bill is what is owed; allocations say how it is shared; payments are actual settlement. Creating an allocation never marks anything paid.
- M-Pesa payments can only be confirmed by the service role (`confirm_bill_payment`). Staff can record cash, card or other payments they received. Nothing is wired to PayHero for hospitality bills yet.
- Stock balances come only from `stock_movements` (append-only). Issues and transfers cannot take stock below zero.
- Recipe versions are never edited; bill lines keep the version in force at the time of sale.
- Cost is `null` (shown as "Cost unknown") when an ingredient has no known cost. "Contribution after ingredient costs" is not net profit.
- Billing: choosing a plan records the choice per outlet only. No charge or invoice exists yet.

## Testing without touching a real database

```
npm run test:db
```

Runs every migration (including the existing ones) in an in-memory Postgres (PGlite) with a minimal stand-in for Supabase `auth` and `storage`, then runs the SQL behaviour tests in `supabase/tests/`. It never connects to a real project.

## Schema drift (resolved)

The SQL that used to be applied by hand from `supabase/manual/` (restaurant sessions, invites, PayHero tables and RPCs) is now in `supabase/migrations/` (`20261020010000`, `20261022010000`, `20261022020000`), so a fresh database built only from `migrations/` matches production. See `supabase/manual/README.md` for how to record them as applied on the existing project.

## Applying to a real project

Not done. Review first, then run the four files in order against a staging project before production.
