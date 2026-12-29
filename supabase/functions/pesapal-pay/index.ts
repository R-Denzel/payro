// Starts and checks Pesapal payments for restaurant bills.
//   POST { action: "start", participantId, returnUrl } → 202 { paymentId, checkoutUrl }
//   POST { action: "check", paymentId } → { status, checkoutUrl, … }
// The money goes to the restaurant's own Pesapal account. The guest picks M-Pesa, MTN, Airtel or
// card on Pesapal's page. Nothing counts as paid until Pesapal's status API says so.
import { createClient } from "npm:@supabase/supabase-js@2";
import { corsHeaders, json } from "../_shared/http.ts";
import {
  ACCOUNT_COLUMNS,
  accountToken,
  cancelOrder,
  loadAccount,
  PAYMENT_COLUMNS,
  type PesapalAccount,
  submitOrder,
  syncPayment,
} from "../_shared/pesapal.ts";
import { supabasePublishableKey, supabaseSecretKey } from "../_shared/supabase-keys.ts";

const ONLINE_CURRENCY: Record<string, string> = { KES: "KE", UGX: "UG" };
// Older open requests are replaced instead of reopened, in case Pesapal's page no longer works.
const REOPEN_FOR_MS = 24 * 60 * 60 * 1000;

const one = <T>(v: T | T[] | null | undefined): T | null => (Array.isArray(v) ? v[0] : v) ?? null;

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);
  const token = req.headers.get("Authorization")?.match(/^Bearer\s+(.+)$/i)?.[1];
  if (!token) return json({ error: "Sign in to pay." }, 401);

  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const anonKey = supabasePublishableKey();
  const serviceKey = supabaseSecretKey();
  if (!supabaseUrl || !anonKey || !serviceKey || !Deno.env.get("PESAPAL_KEYS_SECRET"))
    return json({ error: "Online payments are not switched on yet. Pay at the counter." }, 503);

  const options = { auth: { persistSession: false, autoRefreshToken: false } };
  const { data: auth, error: authError } = await createClient(
    supabaseUrl,
    anonKey,
    options,
  ).auth.getUser(token);
  if (authError || !auth.user)
    return json({ error: "Your sign in has expired. Sign in again." }, 401);
  const user = auth.user;
  const admin = createClient(supabaseUrl, serviceKey, options);

  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body) return json({ error: "Invalid request." }, 400);

  // ---------------------------------------------------------------- check
  if (body.action === "check") {
    if (typeof body.paymentId !== "string") return json({ error: "Invalid request." }, 400);
    const load = () =>
      admin
        .from("payments")
        .select(
          `${PAYMENT_COLUMNS},payer_id,amount_cents,currency,provider,pesapal_redirect_url,review_note,expenses(restaurants(name))`,
        )
        .eq("id", body.paymentId as string)
        .maybeSingle();
    let { data: payment } = await load();
    if (!payment || payment.payer_id !== user.id) return json({ error: "Payment not found." }, 404);
    if (payment.status === "pending") {
      try {
        const before = payment.status;
        const after = await syncPayment(admin, payment);
        if (after && after !== before) payment = (await load()).data ?? payment;
      } catch (e) {
        console.error(e);
      }
    }
    return json({
      status: payment.review_note ? "review" : payment.status,
      checkoutUrl: payment.status === "pending" ? payment.pesapal_redirect_url : null,
      amountCents: Number(payment.amount_cents),
      currency: payment.currency,
      method: payment.provider,
      to: one(one(payment.expenses)?.restaurants)?.name ?? null,
    });
  }

  // ---------------------------------------------------------------- start
  if (body.action !== "start" || typeof body.participantId !== "string")
    return json({ error: "Invalid request." }, 400);
  let returnUrl: URL;
  try {
    returnUrl = new URL(String(body.returnUrl));
    if (returnUrl.protocol !== "https:" && returnUrl.hostname !== "localhost") throw new Error();
  } catch {
    return json({ error: "Invalid request." }, 400);
  }

  const { data: participant, error: participantError } = await admin
    .from("expense_participants")
    .select(
      "id,amount_due_cents,amount_paid_cents,expenses!inner(id,merchant,currency,restaurant_id,restaurants(name,status))",
    )
    .eq("id", body.participantId)
    .eq("user_id", user.id)
    .maybeSingle();
  if (participantError) return json({ error: "Could not load this bill. Please try again." }, 500);
  if (!participant) return json({ error: "This share is not assigned to your account." }, 403);
  const expense = one(participant.expenses);
  const restaurant = one(expense?.restaurants);
  if (!expense?.restaurant_id || !restaurant || restaurant.status !== "approved")
    return json({ error: "Online payment is only available for restaurant bills." }, 400);

  const amountCents = Number(participant.amount_due_cents) - Number(participant.amount_paid_cents);
  if (!Number.isSafeInteger(amountCents) || amountCents <= 0)
    return json({ error: "This share is already paid." }, 409);

  // One open request per share: reopen it, or close it at Pesapal before making another, so the
  // guest can't pay the same share twice.
  const { data: open } = await admin
    .from("payments")
    .select(`${PAYMENT_COLUMNS},amount_cents,created_at,pesapal_redirect_url`)
    .eq("participant_id", participant.id)
    .eq("status", "pending")
    .not("pesapal_reference", "is", null)
    .maybeSingle();
  if (open?.pesapal_tracking_id) {
    const status = await syncPayment(admin, open).catch((e) => {
      console.error(e);
      return null;
    });
    if (status === "success") return json({ error: "This share has just been paid." }, 409);
    if (status === "review")
      return json(
        { error: "Pesapal received a payment that needs checking. Ask the restaurant first." },
        409,
      );
    if (status === "pending" || status === null) {
      const fresh = Date.now() - new Date(open.created_at).getTime() < REOPEN_FOR_MS;
      if (fresh && Number(open.amount_cents) === amountCents && open.pesapal_redirect_url)
        return json({ paymentId: open.id, checkoutUrl: open.pesapal_redirect_url }, 202);
      const oldAccount = open.pesapal_account_id
        ? await loadAccount(admin, open.pesapal_account_id)
        : null;
      const closed =
        oldAccount !== null &&
        (await accountToken(oldAccount)
          .then((t) => cancelOrder(t, open.pesapal_tracking_id!))
          .catch(() => false));
      if (!closed)
        return json(
          { error: "An earlier payment for this share is still open. Try again in a few minutes." },
          409,
        );
      await admin
        .from("payments")
        .update({ status: "cancelled" })
        .eq("id", open.id)
        .eq("status", "pending");
    }
  } else if (open) {
    // Another request is being created right now, or one died before reaching Pesapal's page.
    if (Date.now() - new Date(open.created_at).getTime() < 60_000)
      return json({ error: "Your payment page is opening. Try again in a minute." }, 409);
    await admin
      .from("payments")
      .update({ status: "cancelled" })
      .eq("id", open.id)
      .eq("status", "pending");
  }

  // Same rule the pay screen uses, asked as the guest.
  const guest = createClient(supabaseUrl, anonKey, {
    ...options,
    global: { headers: { Authorization: `Bearer ${token}` } },
  });
  const { data: offered, error: offeredError } = await guest.rpc("restaurant_payment_options", {
    _participant_id: participant.id,
  });
  if (offeredError) return json({ error: "Could not load this bill. Please try again." }, 500);
  const { data: account } = await admin
    .from("restaurant_pesapal_accounts")
    .select(ACCOUNT_COLUMNS)
    .eq("restaurant_id", expense.restaurant_id)
    .eq("active", true)
    .maybeSingle<PesapalAccount>();
  const country = ONLINE_CURRENCY[expense.currency];
  if (!offered?.[0]?.online || !account || !country)
    return json(
      {
        error: `${restaurant.name} doesn't take online payments for this bill. Pay at the counter.`,
      },
      409,
    );
  // Mobile money takes whole shillings, and Payro can't know which method the guest will pick.
  if (amountCents % 100 !== 0)
    return json(
      { error: "Online payments take whole amounts. Ask the restaurant to round this share." },
      400,
    );

  const { data: profile } = await admin
    .from("profiles")
    .select("full_name,phone")
    .eq("id", user.id)
    .maybeSingle();
  const phone = profile?.phone || user.phone || undefined;
  if (!user.email && !phone)
    return json({ error: "Add a phone number to your profile before paying online." }, 400);

  const reference = `PAYRO-${crypto.randomUUID()}`;
  const { data: payment, error: insertError } = await admin
    .from("payments")
    .insert({
      expense_id: expense.id,
      participant_id: participant.id,
      payer_id: user.id,
      amount_cents: amountCents,
      currency: expense.currency,
      provider: "online",
      idempotency_key: reference,
      pesapal_reference: reference,
      pesapal_account_id: account.id,
      status: "pending",
    })
    .select("id")
    .single();
  if (insertError || !payment) {
    if (insertError?.code === "23505")
      return json({ error: "Your payment page is already opening. Try again in a minute." }, 409);
    // Raised by the database when a bill is split by items and some aren't claimed yet.
    if (insertError?.message.includes("Every receipt item must be claimed"))
      return json({ error: "Every item on the bill has to be claimed before anyone pays." }, 409);
    return json({ error: "Could not start the payment. Please try again." }, 500);
  }

  returnUrl.searchParams.set("payment", payment.id);
  const [firstName, ...lastNames] = String(profile?.full_name ?? "")
    .trim()
    .split(/\s+/);
  try {
    const order = await submitOrder(await accountToken(account), {
      id: reference,
      currency: expense.currency,
      amount: amountCents / 100,
      description: `${restaurant.name}: ${expense.merchant}`.slice(0, 100),
      callback_url: returnUrl.toString(),
      cancellation_url: returnUrl.toString(),
      notification_id: account.ipn_id,
      billing_address: {
        email_address: user.email || undefined,
        phone_number: phone,
        country_code: country,
        first_name: firstName || undefined,
        last_name: lastNames.join(" ") || undefined,
      },
    });
    const { error } = await admin
      .from("payments")
      .update({ pesapal_tracking_id: order.trackingId, pesapal_redirect_url: order.redirectUrl })
      .eq("id", payment.id);
    // Without the tracking id Payro could never confirm it, so don't let the guest pay.
    if (error) throw new Error(error.message);
    return json({ paymentId: payment.id, checkoutUrl: order.redirectUrl }, 202);
  } catch (e) {
    console.error("Pesapal order failed:", e instanceof Error ? e.message : e);
    await admin
      .from("payments")
      .update({ status: "failed" })
      .eq("id", payment.id)
      .eq("status", "pending");
    return json({ error: "Pesapal's payment page could not be opened. Please try again." }, 502);
  }
});
