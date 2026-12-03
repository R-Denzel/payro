# Payro: remaining work

Last updated: 2026-12-03, against `main` at `9125743`.

This replaces the earlier list, which described Payro as a clickable prototype with mock data. That is no longer true: the consumer app and the restaurant portal read and write Supabase, M-Pesa runs through PayHero, and the database layer for **Payro Hospitality** (phases 1 to 4) is built and tested in memory. What follows is what is left, the decisions that block parts of it, and the order we suggest.

For background read `AGENTS.md`, `supabase/HOSPITALITY.md` and `supabase/manual/PAYHERO_SETUP.md`.

## Where things stand

| Area | State |
|---|---|
| Consumer app (groups, expenses, splits, payments, requests, notifications, receipt scan) | Wired to Supabase through `src/lib/data.ts`. M-Pesa via PayHero edge functions. Receipt scanning via Anthropic (`src/lib/receipt-scan.server.ts`). |
| Restaurant portal (`/restaurant/*`) | Working, but part of its schema lives only in `supabase/manual/*.sql` (see schema drift below). |
| Hospitality database (phases 1 to 4) | Four additive migrations `20261101…` to `20261104…`. 48 SQL tests pass in PGlite (`npm run test:db`). **Never applied to a real Supabase project.** |
| Hospitality app (`/hospitality/*`, QR page `/g/:token`) | Pages built and smoke-loaded against a stub server only. Forms not click-tested end to end with real data. |
| Hospitality payments | Staff can record cash, card or other. **No PayHero / M-Pesa hook yet.** |
| Billing (plans per outlet) | Plan choice is recorded per outlet. No charging or invoicing exists. |

## Open decisions (waiting on Dee)

These need an answer before the related work can start. Nothing below assumes an answer.

1. **Moving `restaurants` into outlets.**
   Today the link is additive and reversible (`adopt_legacy_restaurant` / `unlink_legacy_restaurant`); legacy tables are untouched.
   Options: keep both side by side for now and adopt restaurants one at a time; or plan a full data migration of `restaurants`, `restaurant_members` and restaurant sessions into organisations, outlets and hospitality bills, then retire the old portal.
   Blocks: retiring `/restaurant/*`, and any work that assumes a single source of truth for restaurant data.

2. **Where Payro POS lives.**
   Options: same repo (shares types, migrations and helpers directly; one deploy); or a separate repo built on shared APIs (cleaner boundary, needs a stable API contract and versioning first).
   Blocks: Phase 5 (POS).

3. **When hotels get folios and room references.**
   Options: in the first hospitality release alongside restaurants; or after restaurants are live on real data.
   Hotel plans (Essential / Professional / Enterprise) already exist in the schema; folios, room charges and room-number references on bills do not.
   Blocks: any hotel-specific schema or UI.

Settled and not up for change: **payments honesty**. Never fake payment confirmation, stock consumption or profit. Unfinished features show as "not operational" (`NotOperational` in `src/components/hospitality/ui.tsx`). Unknown cost shows as "Cost unknown", never zero. "Contribution after ingredient costs" is not net profit.

## Remaining work, in suggested order

### 1. Staging rollout of the hospitality migrations
- Create or pick a **staging** Supabase project (never the real one that `.env.local` points at).
- Apply all migrations in order; fix anything real Postgres rejects that PGlite accepted.
- Generate Supabase types and replace hand-written types where they differ.
- Click-test the Hospitality UI end to end with real data: outlets, guests, table sessions, bills and allocations, POs and goods received, stock counts and wastage, recipes and costing, Morning Briefing.
- Re-check `/groups/:id` against real data (it was only checked against an empty stub, which crashed).
- Ask before applying anything to production.

### 2. Schema drift
- `supabase/manual/*.sql` (restaurant sessions, invites, PayHero tables and RPCs) were applied by hand and are not in `migrations/`. A fresh database built from `migrations/` lacks them.
- Compare them with `20261021…` and `20261022…`, which may overlap, then fold what is missing into new idempotent migrations.
- Add PGlite tests covering the folded-in objects.

### 3. Legacy restaurant migration
- Depends on **decision 1**.
- Whatever the choice, it must be reversible on staging first and covered by SQL tests.

### 4. M-Pesa for hospitality bills
- Call PayHero from hospitality bills and confirm through `confirm_bill_payment` from the PayHero callback (service role only).
- Idempotent callback handling; pending, success and failed states shown honestly; refunds stay separate from payments.
- Until this lands, M-Pesa stays "not operational" in hospitality.

### 5. Hotels: folios and room references
- Depends on **decision 3**. Timing either alongside step 1 to 4 or after restaurants are live.

### 6. Phase 5: Payro POS
- Depends on **decision 2**. Out of scope until Dee says go.

### 7. Phase 6: Payro Connect
- Integration events that are idempotent and auditable (reuse `audit_log` and idempotency keys). Out of scope until Dee says go.

### 8. Phase 7: billing and invoicing
- Charge per outlet; Connect billed per business. Invoices, payment of subscriptions, plan changes and limits. Out of scope until Dee says go.

### 9. Consumer app hardening (carried over from the old list, not yet audited against the current code)
- Debt simplification and settle-up that creates real payments.
- Airtel Money / MTN MoMo after M-Pesa is solid.
- Realtime updates and push notifications.
- KYC tiers, velocity limits, fraud rules.
- Loading, empty and error states; accessibility; EN/SW/FR localisation.
- E2E tests (auth to group to expense to settle), error monitoring, CI and a staging environment.

## Before calling anything done

Run and report plainly what passed and what was not checked:

```
npm run test:db
npx vitest run
npx tsc --noEmit -p .
npx eslint
npx vite build
```

## Working notes
- `src/routeTree.gen.ts` is generated by `vite build` / `dev`. On merge conflicts take either side, then rebuild.
- Run `npx eslint --fix` last; it and the Prettier CLI disagree slightly.
- On Windows shells, backslashes in regexes passed through bash/node get eaten. Edit SQL and regex with an editor and run `npm run test:db`.
- Design reference: Stitch project (dark green sidebar, cream canvas, emerald accent): https://stitch.google.com/projects/13479095826894318095
