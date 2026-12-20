// IntaSend helpers shared by intasend-pay and intasend-webhook.
// Docs: https://developers.intasend.com (collections, checkout, webhooks).
// Secrets (Edge Function env): INTASEND_SECRET_KEY, INTASEND_PUBLISHABLE_KEY,
// INTASEND_WEBHOOK_CHALLENGE, and optionally INTASEND_API_BASE (sandbox vs live host).
import type { SupabaseClient } from "npm:@supabase/supabase-js@2";

export type OnlineMethod = "mpesa" | "card" | "mtn" | "airtel";
export const ONLINE_METHODS: OnlineMethod[] = ["mpesa", "card", "mtn", "airtel"];

export function intasendBase(): string {
  return (Deno.env.get("INTASEND_API_BASE") ?? "https://api.intasend.com/api/v1").replace(
    /\/+$/,
    "",
  );
}

export type IntaSendInvoice = {
  invoice_id?: string;
  state?: string;
  api_ref?: string | null;
  value?: string | number;
  currency?: string;
  provider?: string;
  mpesa_reference?: string | null;
  provider_ref?: string | null;
  failed_reason?: string | null;
};

/** Asks IntaSend for the invoice's current state. This, not a webhook body, is what we trust. */
export async function fetchInvoice(
  query: { invoice_id: string } | { checkout_id: string; signature: string },
): Promise<IntaSendInvoice | null> {
  const secret = Deno.env.get("INTASEND_SECRET_KEY");
  if (!secret) return null;
  const res = await fetch(`${intasendBase()}/payment/status/`, {
    method: "POST",
    headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json" },
    body: JSON.stringify(query),
  }).catch(() => null);
  if (!res?.ok) return null;
  const body = await res.json().catch(() => null);
  const invoice = (body?.invoice ?? body) as IntaSendInvoice | null;
  return invoice && typeof invoice === "object" ? invoice : null;
}

/** Network the money actually came from, as IntaSend reports it. */
export function providerFrom(invoice: IntaSendInvoice): OnlineMethod | null {
  const p = (invoice.provider ?? "").toUpperCase();
  if (p.includes("MPESA") || p.includes("M-PESA")) return "mpesa";
  if (p.includes("CARD")) return "card";
  if (p.includes("MTN")) return "mtn";
  if (p.includes("AIRTEL")) return "airtel";
  return null;
}

/** Major units as IntaSend sends them ("1500.00") to integer cents. */
export function toCents(value: unknown): number | null {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.round(n * 100);
}

/** Kenyan (254…) or Ugandan (256…) mobile number in the digits-only form IntaSend wants. */
export function mobileNumber(raw: string, country: "KE" | "UG"): string | null {
  const d = raw.replace(/[\s()+-]/g, "");
  if (country === "KE") {
    const m = d.match(/^(?:254|0)?([17]\d{8})$/);
    return m ? `254${m[1]}` : null;
  }
  const m = d.match(/^(?:256|0)?(7\d{8})$/);
  return m ? `256${m[1]}` : null;
}

type PendingPayment = {
  id: string;
  status: string;
  intasend_api_ref: string | null;
};

/**
 * Applies IntaSend's verdict to a pending payment.
 * COMPLETE → complete_intasend_payment (checks amount and currency); FAILED/CANCELED → closed.
 * Returns the payment's status afterwards.
 */
export async function applyInvoice(
  admin: SupabaseClient,
  payment: PendingPayment,
  invoice: IntaSendInvoice,
): Promise<string> {
  if (payment.status !== "pending" || !payment.intasend_api_ref) return payment.status;
  if (invoice.api_ref && invoice.api_ref !== payment.intasend_api_ref) return payment.status;
  const state = (invoice.state ?? "").toUpperCase();

  if (state === "COMPLETE") {
    const cents = toCents(invoice.value);
    if (!invoice.invoice_id || cents === null || !invoice.currency) return payment.status;
    const { data, error } = await admin.rpc("complete_intasend_payment", {
      _api_ref: payment.intasend_api_ref,
      _invoice_id: invoice.invoice_id,
      _value_cents: cents,
      _currency: invoice.currency,
      _provider_ref: invoice.mpesa_reference || invoice.provider_ref || null,
      _provider: providerFrom(invoice),
    });
    if (error) throw new Error(`Could not save the IntaSend payment: ${error.message}`);
    if (!data)
      console.error("IntaSend invoice did not match payment", payment.id, invoice.invoice_id);
    return data ? "success" : payment.status;
  }

  if (state === "FAILED" || state === "CANCELED" || state === "CANCELLED") {
    const next = state === "FAILED" ? "failed" : "cancelled";
    await admin
      .from("payments")
      .update({ status: next, intasend_invoice_id: invoice.invoice_id ?? null })
      .eq("id", payment.id)
      .eq("status", "pending");
    return next;
  }
  return "pending";
}
