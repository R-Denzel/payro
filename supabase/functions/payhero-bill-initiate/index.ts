// Staff send an M-Pesa STK Push (via PayHero) for a Payro Hospitality bill.
// The bill payment stays 'pending' until payhero-callback confirms it through the service role.
import { createClient } from "npm:@supabase/supabase-js@2";
import { supabasePublishableKey, supabaseSecretKey } from "../_shared/supabase-keys.ts";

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

type RequestResult = {
  payment_id: string;
  status: "pending" | "confirmed" | "failed";
  amount_cents: number;
  external_reference: string | null;
  channel_id: number | null;
  replay: boolean;
};

// Database errors written for staff (see request_bill_mpesa); anything else gets a generic message.
const STAFF_ERRORS = [
  "not allowed",
  "bill is not open",
  "M-Pesa is not set up for this outlet yet",
  "M-Pesa prompts are only available for KES bills",
  "enter an amount",
  "M-Pesa prompts take whole shillings",
  "allocation does not belong to this bill",
  "an M-Pesa prompt is already waiting",
  "amount exceeds what",
  "unknown bill",
];

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  const authorization = req.headers.get("Authorization");
  if (!authorization?.match(/^Bearer\s+.+$/i))
    return json({ error: "Sign in to send an M-Pesa prompt." }, 401);

  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const anonKey = supabasePublishableKey();
  const serviceKey = supabaseSecretKey();
  const payheroAuthorization = Deno.env.get("PAYHERO_AUTHORIZATION");
  const callbackSecret = Deno.env.get("PAYHERO_CALLBACK_SECRET");
  if (!supabaseUrl || !anonKey || !serviceKey || !payheroAuthorization || !callbackSecret) {
    return json({ error: "PayHero payments are not configured yet." }, 503);
  }

  let body: {
    billId?: unknown;
    allocationId?: unknown;
    amountCents?: unknown;
    phoneNumber?: unknown;
    idempotencyKey?: unknown;
  };
  try {
    body = await req.json();
  } catch {
    return json({ error: "Invalid request." }, 400);
  }
  const { billId, allocationId, amountCents, phoneNumber, idempotencyKey } = body;
  if (
    typeof billId !== "string" ||
    (allocationId != null && typeof allocationId !== "string") ||
    typeof amountCents !== "number" ||
    !Number.isSafeInteger(amountCents) ||
    typeof phoneNumber !== "string" ||
    typeof idempotencyKey !== "string" ||
    idempotencyKey.length < 8 ||
    idempotencyKey.length > 200
  ) {
    return json({ error: "Enter the amount and the guest's M-Pesa number." }, 400);
  }

  const kenyaPhone = phoneNumber.replace(/[\s()-]/g, "").match(/^(?:\+?254|0)?([17]\d{8})$/)?.[1];
  if (!kenyaPhone)
    return json({ error: "Enter a valid Kenyan mobile number, such as 0712345678." }, 400);
  const localPhone = `0${kenyaPhone}`;

  // Runs as the signed-in staff member, so the database checks their outlet role.
  const userClient = createClient(supabaseUrl, anonKey, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { headers: { Authorization: authorization } },
  });
  const { data: userData, error: authError } = await userClient.auth.getUser();
  if (authError || !userData.user)
    return json({ error: "Your sign in has expired. Sign in again." }, 401);

  const { data, error } = await userClient.rpc("request_bill_mpesa", {
    _bill: billId,
    _amount_cents: amountCents,
    _key: idempotencyKey,
    _allocation: allocationId ?? null,
    _phone: localPhone,
  });
  if (error) {
    const known = STAFF_ERRORS.some((m) => error.message.startsWith(m));
    const status = error.message === "not allowed" ? 403 : 409;
    return json(
      { error: known ? error.message : "Could not start the M-Pesa payment. Please try again." },
      known ? status : 500,
    );
  }
  const request = data as RequestResult;

  // A retry of a request we already handled: never send a second prompt.
  if (request.replay) return json({ paymentId: request.payment_id, status: request.status }, 200);

  const admin = createClient(supabaseUrl, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const markFailed = () =>
    admin
      .from("bill_payments")
      .update({ status: "failed" })
      .eq("id", request.payment_id)
      .eq("status", "pending");

  const callbackUrl = `${supabaseUrl}/functions/v1/payhero-callback?token=${encodeURIComponent(callbackSecret)}`;
  let providerResponse: Response;
  try {
    providerResponse = await fetch("https://backend.payhero.co.ke/api/v2/payments", {
      method: "POST",
      headers: { Authorization: payheroAuthorization, "Content-Type": "application/json" },
      body: JSON.stringify({
        amount: request.amount_cents / 100,
        phone_number: localPhone,
        channel_id: Number(request.channel_id),
        provider: "m-pesa",
        external_reference: request.external_reference,
        callback_url: callbackUrl,
      }),
    });
  } catch {
    await markFailed();
    return json({ error: "PayHero could not be reached. No payment prompt was sent." }, 502);
  }

  const result = await providerResponse.json().catch(() => null);
  const checkoutRequestId = result?.CheckoutRequestID ?? result?.checkout_request_id ?? null;
  if (!providerResponse.ok || result?.success === false || !checkoutRequestId) {
    await markFailed();
    return json(
      { error: "PayHero did not accept the payment request. Check the number and try again." },
      502,
    );
  }

  // The callback may already have arrived; this only stores PayHero's request ID.
  await admin
    .from("bill_payments")
    .update({ payhero_checkout_request_id: String(checkoutRequestId) })
    .eq("id", request.payment_id)
    .is("payhero_checkout_request_id", null);

  return json({ paymentId: request.payment_id, status: "pending" }, 202);
});
