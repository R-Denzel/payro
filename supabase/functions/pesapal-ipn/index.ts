// Pesapal payment notifications (IPN). They are unsigned and don't say whether money moved, so the
// notification only tells Payro which payment to look up; Pesapal's status API gives the answer.
import { createClient } from "npm:@supabase/supabase-js@2";
import { supabaseSecretKey } from "../_shared/supabase-keys.ts";
import { PAYMENT_COLUMNS, syncPayment } from "../_shared/pesapal.ts";

Deno.serve(async (req) => {
  if (req.method !== "POST" && req.method !== "GET")
    return new Response("Method not allowed", { status: 405 });
  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const serviceKey = supabaseSecretKey();
  if (!supabaseUrl || !serviceKey) return new Response("Not configured", { status: 503 });

  const params: Record<string, unknown> =
    req.method === "GET"
      ? Object.fromEntries(new URL(req.url).searchParams)
      : ((await req.json().catch(() => null)) ?? {});
  const trackingId = params.OrderTrackingId;
  // Pesapal expects its notification echoed back with 200 (handled) or 500 (received, not handled).
  const answer = (status: 200 | 500) =>
    Response.json({
      orderNotificationType: params.OrderNotificationType ?? "IPNCHANGE",
      orderTrackingId: trackingId ?? null,
      orderMerchantReference: params.OrderMerchantReference ?? null,
      status,
    });
  if (typeof trackingId !== "string" || !trackingId || trackingId.length > 100)
    return new Response("Invalid notification", { status: 400 });

  const admin = createClient(supabaseUrl, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { data: payment, error } = await admin
    .from("payments")
    .select(PAYMENT_COLUMNS)
    .eq("pesapal_tracking_id", trackingId)
    .maybeSingle();
  if (error) return answer(500);
  if (!payment) return answer(200);
  try {
    return answer((await syncPayment(admin, payment)) === null ? 500 : 200);
  } catch (e) {
    console.error(e);
    return answer(500);
  }
});
