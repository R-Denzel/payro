// IntaSend collection_event webhook. IntaSend doesn't sign webhooks, so:
//   1. the body's `challenge` must equal INTASEND_WEBHOOK_CHALLENGE (set in the IntaSend dashboard), and
//   2. the invoice is fetched again from IntaSend's status API; only that answer is used.
// IntaSend doesn't retry failed deliveries, so the app also checks pending payments itself.
import { createClient } from "npm:@supabase/supabase-js@2";
import { supabaseSecretKey } from "../_shared/supabase-keys.ts";
import { applyInvoice, fetchInvoice } from "../_shared/intasend.ts";

function sameSecret(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return new Response("Method not allowed", { status: 405 });

  const challenge = Deno.env.get("INTASEND_WEBHOOK_CHALLENGE");
  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const serviceKey = supabaseSecretKey();
  if (!challenge || !supabaseUrl || !serviceKey)
    return new Response("Not configured", { status: 503 });

  let payload: Record<string, unknown>;
  try {
    payload = await req.json();
  } catch {
    return new Response("Invalid JSON", { status: 400 });
  }
  if (typeof payload.challenge !== "string" || !sameSecret(payload.challenge, challenge)) {
    return new Response("Unauthorized", { status: 401 });
  }
  // Other topics (payouts etc.) aren't ours to handle; acknowledge so IntaSend doesn't count failures.
  if (payload.topic && payload.topic !== "collection_event")
    return new Response("Ignored", { status: 200 });

  const invoiceId = typeof payload.invoice_id === "string" ? payload.invoice_id : null;
  const apiRef = typeof payload.api_ref === "string" ? payload.api_ref : null;
  if (!invoiceId || !apiRef?.startsWith("PAYRO-")) return new Response("Ignored", { status: 200 });

  const admin = createClient(supabaseUrl, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { data: payment } = await admin
    .from("payments")
    .select("id,status,intasend_api_ref")
    .eq("intasend_api_ref", apiRef)
    .maybeSingle();
  if (!payment) return new Response("Unknown payment", { status: 200 });
  if (payment.status !== "pending") return new Response("Already handled", { status: 200 });

  const invoice = await fetchInvoice({ invoice_id: invoiceId });
  if (!invoice) return new Response("Could not verify with IntaSend", { status: 502 });
  if (invoice.api_ref && invoice.api_ref !== apiRef)
    return new Response("Invoice does not match", { status: 200 });

  try {
    const status = await applyInvoice(admin, payment, invoice);
    return new Response(`Payment ${status}`, { status: 200 });
  } catch (e) {
    console.error(e);
    return new Response("Could not save", { status: 500 });
  }
});
