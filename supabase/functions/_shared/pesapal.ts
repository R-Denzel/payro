// Pesapal API 3.0 helpers shared by pesapal-pay, pesapal-ipn and pesapal-connect.
// Docs: https://developer.pesapal.com/how-to-integrate/e-commerce/api-30-json/api-reference
// Each restaurant has its own Pesapal account. Secrets (Edge Function env):
//   PESAPAL_KEYS_SECRET  32 random bytes, base64. Encrypts the restaurants' consumer secrets.
//   PESAPAL_API_BASE     optional; https://cybqa.pesapal.com/pesapalv3/api for the sandbox.
import type { SupabaseClient } from "npm:@supabase/supabase-js@2";

const REQUEST_TIMEOUT_MS = 20_000;

function apiBase(): string {
  return (Deno.env.get("PESAPAL_API_BASE") ?? "https://pay.pesapal.com/v3/api").replace(/\/+$/, "");
}

export class PesapalError extends Error {
  constructor(
    message: string,
    readonly code: string | null = null,
  ) {
    super(message);
  }
}

// ------------------------------------------------------------------ stored secrets
function bytesToBase64(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes));
}
function base64ToBytes(text: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
}

async function encryptionKey(): Promise<CryptoKey> {
  const raw = base64ToBytes(Deno.env.get("PESAPAL_KEYS_SECRET") ?? "");
  if (raw.length !== 32) throw new Error("PESAPAL_KEYS_SECRET must be 32 bytes, base64 encoded");
  return await crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
}

/** AES-GCM, tied to the restaurant so one restaurant's value can't be copied to another. */
export async function encryptSecret(secret: string, restaurantId: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: new TextEncoder().encode(restaurantId) },
    await encryptionKey(),
    new TextEncoder().encode(secret),
  );
  return `v1.${bytesToBase64(iv)}.${bytesToBase64(new Uint8Array(data))}`;
}

export async function decryptSecret(stored: string, restaurantId: string): Promise<string> {
  const [version, iv, data] = stored.split(".");
  if (version !== "v1" || !iv || !data) throw new Error("Unknown Pesapal secret format");
  const plain = await crypto.subtle.decrypt(
    {
      name: "AES-GCM",
      iv: base64ToBytes(iv),
      additionalData: new TextEncoder().encode(restaurantId),
    },
    await encryptionKey(),
    base64ToBytes(data),
  );
  return new TextDecoder().decode(plain);
}

// ------------------------------------------------------------------ API calls
type Body = Record<string, unknown>;

/** Pesapal answers most failures with HTTP 200, `status: "500"` and an `error` object. */
async function call(path: string, init: { token?: string; body?: Body }): Promise<Body> {
  const res = await fetch(`${apiBase()}/${path}`, {
    method: init.body ? "POST" : "GET",
    headers: {
      Accept: "application/json",
      ...(init.body ? { "Content-Type": "application/json" } : {}),
      ...(init.token ? { Authorization: `Bearer ${init.token}` } : {}),
    },
    body: init.body ? JSON.stringify(init.body) : undefined,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  }).catch(() => null);
  if (!res) throw new PesapalError("Pesapal could not be reached");
  const body = (await res.json().catch(() => null)) as Body | null;
  if (!body || typeof body !== "object")
    throw new PesapalError(`Pesapal answered with HTTP ${res.status}`);
  const error = body.error as { code?: unknown; message?: unknown } | null | undefined;
  const code = typeof error?.code === "string" && error.code ? error.code : null;
  if (!res.ok || code || (body.status !== undefined && String(body.status) !== "200")) {
    throw new PesapalError(
      String(error?.message || body.message || `Pesapal answered with HTTP ${res.status}`),
      code,
    );
  }
  return body;
}

// Tokens last at most 5 minutes; keep one for 3 while this instance is warm.
const tokens = new Map<string, { token: string; until: number }>();

export async function requestToken(consumerKey: string, consumerSecret: string): Promise<string> {
  const body = await call("Auth/RequestToken", {
    body: { consumer_key: consumerKey, consumer_secret: consumerSecret },
  });
  if (typeof body.token !== "string" || !body.token)
    throw new PesapalError("Pesapal did not return a token");
  return body.token;
}

export async function registerIpn(token: string, url: string): Promise<string> {
  const body = await call("URLSetup/RegisterIPN", {
    token,
    body: { url, ipn_notification_type: "POST" },
  });
  if (typeof body.ipn_id !== "string" || !body.ipn_id)
    throw new PesapalError("Pesapal did not register the notification address");
  return body.ipn_id;
}

export type PesapalAccount = {
  id: string;
  restaurant_id: string;
  consumer_key: string;
  consumer_secret_encrypted: string;
  ipn_id: string;
};
export const ACCOUNT_COLUMNS = "id,restaurant_id,consumer_key,consumer_secret_encrypted,ipn_id";

export async function accountToken(account: PesapalAccount): Promise<string> {
  const cached = tokens.get(account.id);
  if (cached && cached.until > Date.now()) return cached.token;
  const secret = await decryptSecret(account.consumer_secret_encrypted, account.restaurant_id);
  const token = await requestToken(account.consumer_key, secret);
  tokens.set(account.id, { token, until: Date.now() + 3 * 60 * 1000 });
  return token;
}

export async function submitOrder(
  token: string,
  order: Body,
): Promise<{ trackingId: string; redirectUrl: string }> {
  const body = await call("Transactions/SubmitOrderRequest", { token, body: order });
  if (typeof body.order_tracking_id !== "string" || typeof body.redirect_url !== "string")
    throw new PesapalError("Pesapal did not return a payment page");
  return { trackingId: body.order_tracking_id, redirectUrl: body.redirect_url };
}

/** After this the guest can't pay the order any more. False if Pesapal refuses, e.g. it's paid. */
export async function cancelOrder(token: string, trackingId: string): Promise<boolean> {
  try {
    await call("Transactions/CancelOrder", { token, body: { order_tracking_id: trackingId } });
    return true;
  } catch {
    return false;
  }
}

export type Transaction = {
  state: "pending" | "completed" | "failed" | "reversed";
  reference: string | null;
  amountCents: number | null;
  currency: string | null;
  method: string | null;
  confirmationCode: string | null;
};

/** The only answer Payro trusts about whether money moved. Null when Pesapal can't be asked. */
export async function getTransaction(
  token: string,
  trackingId: string,
): Promise<Transaction | null> {
  const res = await fetch(
    `${apiBase()}/Transactions/GetTransactionStatus?orderTrackingId=${encodeURIComponent(trackingId)}`,
    {
      headers: { Accept: "application/json", Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    },
  ).catch(() => null);
  if (!res?.ok) return null;
  return parseTransaction(await res.json().catch(() => null));
}

/**
 * status_code: 0 not paid yet or invalid, 1 completed, 2 failed, 3 reversed.
 * An unpaid order also carries an `error`, so the code decides, not `error`.
 */
export function parseTransaction(body: unknown): Transaction | null {
  if (!body || typeof body !== "object") return null;
  const b = body as Body;
  const states = { 0: "pending", 1: "completed", 2: "failed", 3: "reversed" } as const;
  const code = typeof b.status_code === "number" ? b.status_code : Number.NaN;
  const state = states[code as keyof typeof states];
  if (!state) return null;
  const text = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);
  const amount = typeof b.amount === "number" ? b.amount : Number.NaN;
  return {
    state,
    reference: text(b.merchant_reference),
    amountCents: Number.isFinite(amount) && amount > 0 ? Math.round(amount * 100) : null,
    currency: text(b.currency)?.toUpperCase() ?? null,
    method: text(b.payment_method),
    confirmationCode: text(b.confirmation_code),
  };
}

/** Pesapal's payment_method ("MpesaKE", "MTNUG", "Visa"…) as Payro's provider. */
export function providerFrom(method: string | null): string | null {
  const m = (method ?? "").toUpperCase().replace(/[^A-Z]/g, "");
  if (m.includes("MPESA")) return "mpesa";
  if (m.includes("MTN")) return "mtn";
  if (m.includes("AIRTEL")) return "airtel";
  if (/VISA|MASTERCARD|AMEX|AMERICANEXPRESS|CARD/.test(m)) return "card";
  return null;
}

// ------------------------------------------------------------------ applying the answer
export type PesapalPayment = {
  id: string;
  status: string;
  pesapal_reference: string | null;
  pesapal_tracking_id: string | null;
  pesapal_account_id: string | null;
};
export const PAYMENT_COLUMNS = "id,status,pesapal_reference,pesapal_tracking_id,pesapal_account_id";

export async function loadAccount(
  admin: SupabaseClient,
  id: string,
): Promise<PesapalAccount | null> {
  const { data } = await admin
    .from("restaurant_pesapal_accounts")
    .select(ACCOUNT_COLUMNS)
    .eq("id", id)
    .maybeSingle();
  return data as PesapalAccount | null;
}

/**
 * Asks Pesapal about a payment and saves the answer. Returns the payment's status afterwards,
 * "review" when money arrived but couldn't be applied, or null when Pesapal gave no usable answer.
 */
export async function syncPayment(
  admin: SupabaseClient,
  payment: PesapalPayment,
): Promise<string | null> {
  if (!payment.pesapal_tracking_id || !payment.pesapal_reference || !payment.pesapal_account_id)
    return null;
  const account = await loadAccount(admin, payment.pesapal_account_id);
  if (!account) return null;
  const token = await accountToken(account);
  const tx = await getTransaction(token, payment.pesapal_tracking_id);
  if (!tx) return null;
  if (tx.state === "pending") return payment.status;
  if (tx.reference !== payment.pesapal_reference) {
    console.error("Pesapal reference does not match payment", payment.id);
    return null;
  }
  const refs = {
    _tracking_id: payment.pesapal_tracking_id,
    _reference: payment.pesapal_reference,
  };

  if (tx.state === "completed") {
    const { data, error } = await admin.rpc("complete_pesapal_payment", {
      ...refs,
      _value_cents: tx.amountCents,
      _currency: tx.currency,
      _confirmation_code: tx.confirmationCode,
      _provider: providerFrom(tx.method),
    });
    if (error) throw new Error(`Could not save the Pesapal payment: ${error.message}`);
    return data === "success" || data === "review" ? data : null;
  }
  if (tx.state === "reversed") {
    const { error } = await admin.rpc("reverse_pesapal_payment", refs);
    if (error) throw new Error(`Could not save the Pesapal reversal: ${error.message}`);
    return "cancelled";
  }
  if (payment.status !== "pending") return payment.status;
  // Failed: close the order at Pesapal too, so it can't be paid later alongside a new one.
  await cancelOrder(token, payment.pesapal_tracking_id);
  const { data: closed, error } = await admin
    .from("payments")
    .update({ status: "failed" })
    .eq("id", payment.id)
    .eq("status", "pending")
    .select("id");
  if (error) throw new Error(`Could not save the failed payment: ${error.message}`);
  if (closed?.length) return "failed";
  // Something else (an IPN) settled it in the meantime.
  const { data: now } = await admin.from("payments").select("status").eq("id", payment.id).single();
  return now?.status ?? null;
}
