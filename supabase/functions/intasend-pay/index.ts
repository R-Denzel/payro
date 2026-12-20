// Starts and checks IntaSend payments for restaurant bills.
//   POST { action: "start", participantId, method: "mpesa"|"card"|"mtn"|"airtel", phoneNumber?, returnUrl? }
//     → 202 { paymentId, status: "pending", checkoutUrl? }
//   POST { action: "check", paymentId } → { status }
// Money goes to the restaurant's own IntaSend wallet. Nothing counts as paid until IntaSend
// confirms it (webhook or the status check here).
import { createClient } from "npm:@supabase/supabase-js@2";
import { supabasePublishableKey, supabaseSecretKey } from "../_shared/supabase-keys.ts";
import {
  applyInvoice,
  fetchInvoice,
  intasendBase,
  mobileNumber,
  ONLINE_METHODS,
  type OnlineMethod,
} from "../_shared/intasend.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

const METHOD_CURRENCY: Record<OnlineMethod, string> = {
  mpesa: "KES",
  card: "KES",
  mtn: "UGX",
  airtel: "UGX",
};
const METHOD_NAME: Record<OnlineMethod, string> = {
  mpesa: "M-Pesa",
  card: "Card",
  mtn: "MTN MoMo",
  airtel: "Airtel Money",
};
// A prompt the guest never answered stops blocking a new one after this long.
const STALE_PENDING_MS = 5 * 60 * 1000;

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  const token = req.headers.get("Authorization")?.match(/^Bearer\s+(.+)$/i)?.[1];
  if (!token) return json({ error: "Sign in to pay." }, 401);

  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const anonKey = supabasePublishableKey();
  const serviceKey = supabaseSecretKey();
  const secretKey = Deno.env.get("INTASEND_SECRET_KEY");
  const publishableKey = Deno.env.get("INTASEND_PUBLISHABLE_KEY");
  if (!supabaseUrl || !anonKey || !serviceKey || !secretKey || !publishableKey) {
    return json({ error: "Online payments are not switched on yet. Pay at the counter." }, 503);
  }

  const userClient = createClient(supabaseUrl, anonKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { data: authData, error: authError } = await userClient.auth.getUser(token);
  if (authError || !authData.user)
    return json({ error: "Your sign in has expired. Sign in again." }, 401);
  const userId = authData.user.id;

  const admin = createClient(supabaseUrl, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return json({ error: "Invalid request." }, 400);
  }

  // ---------------------------------------------------------------- check
  if (body.action === "check") {
    if (typeof body.paymentId !== "string") return json({ error: "Invalid request." }, 400);
    const { data: payment } = await admin
      .from("payments")
      .select(
        "id,status,payer_id,amount_cents,currency,provider,intasend_api_ref,intasend_invoice_id,intasend_checkout_id,intasend_checkout_signature,expenses(restaurants(name))",
      )
      .eq("id", body.paymentId)
      .maybeSingle();
    if (!payment || payment.payer_id !== userId) return json({ error: "Payment not found." }, 404);
    const exp = Array.isArray(payment.expenses) ? payment.expenses[0] : payment.expenses;
    const rest = exp && (Array.isArray(exp.restaurants) ? exp.restaurants[0] : exp.restaurants);
    const reply = async (status: string) => {
      let provider = payment.provider;
      if (status === "success" && status !== payment.status) {
        const { data } = await admin
          .from("payments")
          .select("provider")
          .eq("id", payment.id)
          .single();
        provider = data?.provider ?? provider;
      }
      return json({
        status,
        amountCents: Number(payment.amount_cents),
        currency: payment.currency,
        method: provider,
        to: rest?.name ?? null,
      });
    };
    if (payment.status !== "pending" || !payment.intasend_api_ref)
      return await reply(payment.status);
    const invoice = payment.intasend_invoice_id
      ? await fetchInvoice({ invoice_id: payment.intasend_invoice_id })
      : payment.intasend_checkout_id && payment.intasend_checkout_signature
        ? await fetchInvoice({
            checkout_id: payment.intasend_checkout_id,
            signature: payment.intasend_checkout_signature,
          })
        : null;
    if (!invoice) return await reply("pending");
    try {
      return await reply(await applyInvoice(admin, payment, invoice));
    } catch (e) {
      console.error(e);
      return await reply("pending");
    }
  }

  // ---------------------------------------------------------------- start
  if (body.action !== "start") return json({ error: "Invalid request." }, 400);
  const method = body.method as OnlineMethod;
  if (typeof body.participantId !== "string" || !ONLINE_METHODS.includes(method)) {
    return json({ error: "Choose how you want to pay." }, 400);
  }

  const { data: participant, error: participantError } = await admin
    .from("expense_participants")
    .select(
      "id,user_id,amount_due_cents,amount_paid_cents,expenses!inner(id,merchant,currency,restaurant_id,restaurants(name,status,intasend_wallet_id,accepted_payment_methods))",
    )
    .eq("id", body.participantId)
    .eq("user_id", userId)
    .maybeSingle();
  if (participantError) return json({ error: "Could not load this bill. Please try again." }, 500);
  if (!participant) return json({ error: "This share is not assigned to your account." }, 403);

  const expense = Array.isArray(participant.expenses)
    ? participant.expenses[0]
    : participant.expenses;
  const restaurant =
    expense && (Array.isArray(expense.restaurants) ? expense.restaurants[0] : expense.restaurants);
  if (!expense?.restaurant_id || restaurant?.status !== "approved") {
    return json({ error: "Online payment is only available for restaurant bills." }, 400);
  }
  const walletId = String(restaurant.intasend_wallet_id ?? "").trim();
  if (!walletId)
    return json(
      { error: `${restaurant.name} doesn't take online payments yet. Pay at the counter.` },
      409,
    );
  const accepted: string[] = restaurant.accepted_payment_methods ?? [];
  const forCurrency = accepted.filter(
    (m) => m === "cash" || METHOD_CURRENCY[m as OnlineMethod] === expense.currency,
  );
  if (forCurrency.length > 0 && !forCurrency.includes(method)) {
    return json({ error: `${restaurant.name} doesn't accept ${METHOD_NAME[method]}.` }, 400);
  }
  if (expense.currency !== METHOD_CURRENCY[method]) {
    return json(
      { error: `${METHOD_NAME[method]} isn't available for ${expense.currency} bills.` },
      400,
    );
  }

  const amountCents = Number(participant.amount_due_cents) - Number(participant.amount_paid_cents);
  if (!Number.isSafeInteger(amountCents) || amountCents <= 0)
    return json({ error: "This share is already paid." }, 409);
  if (method !== "card" && amountCents % 100 !== 0) {
    return json(
      { error: "Mobile money takes whole amounts. Ask the restaurant to round this share." },
      400,
    );
  }
  if (expense.currency === "UGX" && (amountCents < 50000 || amountCents > 500000000)) {
    return json(
      { error: "Mobile money payments in Uganda must be between UGX 500 and UGX 5,000,000." },
      400,
    );
  }

  let phone: string | null = null;
  if (method !== "card") {
    phone =
      typeof body.phoneNumber === "string"
        ? mobileNumber(body.phoneNumber, method === "mpesa" ? "KE" : "UG")
        : null;
    if (!phone) {
      return json(
        {
          error:
            method === "mpesa"
              ? "Enter a Kenyan number, such as 0712 345 678."
              : "Enter a Ugandan number, such as 0772 123 456.",
        },
        400,
      );
    }
  }

  // One request at a time per share. A stale one is checked with IntaSend and closed first.
  const { data: existing } = await admin
    .from("payments")
    .select(
      "id,status,created_at,intasend_api_ref,intasend_invoice_id,intasend_checkout_id,intasend_checkout_signature",
    )
    .eq("participant_id", participant.id)
    .eq("status", "pending")
    .not("intasend_api_ref", "is", null)
    .maybeSingle();
  if (existing) {
    const invoice = existing.intasend_invoice_id
      ? await fetchInvoice({ invoice_id: existing.intasend_invoice_id })
      : existing.intasend_checkout_id && existing.intasend_checkout_signature
        ? await fetchInvoice({
            checkout_id: existing.intasend_checkout_id,
            signature: existing.intasend_checkout_signature,
          })
        : null;
    const status = invoice
      ? await applyInvoice(admin, existing, invoice).catch(() => "pending")
      : "pending";
    if (status === "success") return json({ error: "This share has just been paid." }, 409);
    if (status === "pending") {
      if (Date.now() - new Date(existing.created_at).getTime() < STALE_PENDING_MS) {
        return json(
          {
            error:
              "A payment for this share is already waiting. Finish it, or try again in a few minutes.",
          },
          409,
        );
      }
      await admin
        .from("payments")
        .update({ status: "cancelled" })
        .eq("id", existing.id)
        .eq("status", "pending");
    }
  }

  const apiRef = `PAYRO-${crypto.randomUUID()}`;
  const { data: payment, error: insertError } = await admin
    .from("payments")
    .insert({
      expense_id: expense.id,
      participant_id: participant.id,
      payer_id: userId,
      amount_cents: amountCents,
      currency: expense.currency,
      provider: method,
      idempotency_key: crypto.randomUUID(),
      intasend_api_ref: apiRef,
      status: "pending",
    })
    .select("id")
    .single();
  if (insertError || !payment) {
    if (insertError?.code === "23505")
      return json({ error: "A payment for this share is already waiting." }, 409);
    return json({ error: "Could not start the payment. Please try again." }, 500);
  }

  const fail = async (message: string) => {
    await admin
      .from("payments")
      .update({ status: "failed" })
      .eq("id", payment.id)
      .eq("status", "pending");
    return json({ error: message }, 502);
  };
  const amount = amountCents / 100;
  const fullName = String(authData.user.user_metadata?.full_name ?? "").trim();
  const [firstName, ...rest] = fullName.split(/\s+/);

  try {
    if (method === "card") {
      const returnUrl =
        typeof body.returnUrl === "string" && /^https:\/\//.test(body.returnUrl)
          ? body.returnUrl
          : undefined;
      const res = await fetch(`${intasendBase()}/checkout/`, {
        method: "POST",
        headers: {
          "X-IntaSend-Public-API-Key": publishableKey,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          amount,
          currency: expense.currency,
          api_ref: apiRef,
          wallet_id: walletId,
          redirect_url: returnUrl
            ? `${returnUrl}${returnUrl.includes("?") ? "&" : "?"}payment=${payment.id}`
            : undefined,
          email: authData.user.email ?? undefined,
          first_name: firstName || undefined,
          last_name: rest.join(" ") || undefined,
        }),
      });
      const result = await res.json().catch(() => null);
      if (!res.ok || !result?.url || !result?.id)
        return await fail("The card payment page could not be opened. Please try again.");
      await admin
        .from("payments")
        .update({
          intasend_checkout_id: String(result.id),
          intasend_checkout_signature: result.signature ?? null,
        })
        .eq("id", payment.id);
      return json(
        { paymentId: payment.id, status: "pending", checkoutUrl: String(result.url) },
        202,
      );
    }

    const endpoint = method === "mpesa" ? "payment/mpesa-stk-push/" : "payment/intasend-xb-push/";
    const res = await fetch(`${intasendBase()}/${endpoint}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${secretKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        amount,
        phone_number: phone,
        api_ref: apiRef,
        wallet_id: walletId,
        ...(method === "mpesa" ? {} : { currency: "UGX", country: "UG" }),
        first_name: firstName || undefined,
        last_name: rest.join(" ") || undefined,
      }),
    });
    const result = await res.json().catch(() => null);
    const invoiceId = result?.invoice?.invoice_id;
    if (!res.ok || !invoiceId) {
      return await fail(
        `${METHOD_NAME[method]} didn't accept the request. Check the number and try again.`,
      );
    }
    // The webhook may already have arrived; this only stores IntaSend's invoice id.
    await admin
      .from("payments")
      .update({ intasend_invoice_id: String(invoiceId) })
      .eq("id", payment.id);
    return json({ paymentId: payment.id, status: "pending" }, 202);
  } catch {
    return await fail("The payment service could not be reached. No money was taken.");
  }
});
