# supabase/manual

The SQL that used to be run by hand from this folder now lives in `supabase/migrations/`:

| Old manual file | Now in |
| --- | --- |
| `01_restaurant_session_bills.sql` | `20261020010000_restaurant_sessions.sql` |
| `02_restaurant_session_invites.sql` | `20261020010000_restaurant_sessions.sql` |
| `03_allow_pending_restaurant_sessions.sql` | `20261020010000_restaurant_sessions.sql` |
| `03_payhero_restaurant_payments.sql` | `20261022010000_payhero_restaurant_payments.sql` |
| `04_restaurant_receipt_items_and_guest_lookup.sql` | `20261020010000_restaurant_sessions.sql` (invites), `20261022020000_restaurant_guest_lookup_and_item_claims.sql` (phone lookup, item claims, receipt access); its `create_restaurant_bill_with_items` was already `20261022000000` |

Each function is in its final form. `record_payment` combines the lock order from
`20261021000000_expense_split_invites.sql` with the restaurant rules from the PayHero SQL
(before, whichever was run last won).

The folded migrations are idempotent (`if not exists`, `create or replace`, `drop ... if exists`),
so running them on a database where the manual SQL already ran is safe. On the existing
project the cleaner route is to record the pre-hospitality migrations as applied rather
than re-run them, for example:

```sh
supabase migration repair --status applied 20261013000000 20261013010000 20261013020000 \
  20261020000000 20261020010000 20261021000000 20261022000000 20261022010000 20261022020000
```

Check first with `00_inspect_payro_schema.sql` (read only) that the project really has these
objects, and try it on staging before production.

Still here: `00_inspect_payro_schema.sql` (read-only inspection) and `PAYHERO_SETUP.md`.
