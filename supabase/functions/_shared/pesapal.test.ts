import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  decryptSecret,
  encryptSecret,
  parseTransaction,
  providerFrom,
  syncPayment,
} from "./pesapal";

const env: Record<string, string> = {
  PESAPAL_KEYS_SECRET: btoa("k".repeat(32)),
  PESAPAL_API_BASE: "https://pesapal.test/api",
};
const payment = {
  id: "p1",
  status: "pending",
  pesapal_reference: "PAYRO-1",
  pesapal_tracking_id: "T1",
  pesapal_account_id: "a1",
};
let accountId = 0;

/** Pesapal answering with `status`, and a database that records what it is asked to save. */
async function run(status: object, rpcResult: unknown = "success") {
  const calls: string[] = [];
  vi.stubGlobal("fetch", async (url: string) => {
    calls.push(url.replace("https://pesapal.test/api/", "").split("?")[0]);
    if (url.includes("RequestToken")) return Response.json({ token: "tok", status: "200" });
    if (url.includes("CancelOrder")) return Response.json({ status: "200" });
    return Response.json(status);
  });
  const account = {
    id: `a${++accountId}`, // tokens are cached per account
    restaurant_id: "r1",
    consumer_key: "key",
    consumer_secret_encrypted: await encryptSecret("secret", "r1"),
    ipn_id: "ipn",
  };
  const rpc = vi.fn(async (..._args: unknown[]) => ({ data: rpcResult, error: null }));
  const updates: unknown[] = [];
  const admin = {
    rpc,
    from: (table: string) => {
      const query = {
        select: () => query,
        eq: () => query,
        update: (v: unknown) => (updates.push(v), query),
        maybeSingle: async () => ({ data: account }),
        then: (done: (r: unknown) => void) => done({ data: [{ id: "p1" }], error: null }),
      };
      expect(["payments", "restaurant_pesapal_accounts"]).toContain(table);
      return query;
    },
  } as unknown as SupabaseClient;
  const result = await syncPayment(admin as never, payment);
  return { result, rpc, updates, calls };
}

beforeEach(() => vi.stubGlobal("Deno", { env: { get: (k: string) => env[k] } }));
afterEach(() => vi.unstubAllGlobals());

const paid = {
  status_code: 1,
  amount: 1500,
  currency: "KES",
  merchant_reference: "PAYRO-1",
  payment_method: "MpesaKE",
  confirmation_code: "SLK4H7",
};

describe("stored secrets", () => {
  it("round-trips, and only for the same restaurant", async () => {
    const stored = await encryptSecret("s3cret", "r1");
    expect(stored).not.toContain("s3cret");
    expect(await decryptSecret(stored, "r1")).toBe("s3cret");
    await expect(decryptSecret(stored, "r2")).rejects.toThrow();
  });
});

describe("reading Pesapal's answer", () => {
  it("treats an unpaid order as pending even though it carries an error", () => {
    const tx = parseTransaction({ status_code: 0, status: "500", error: { code: "pending" } });
    expect(tx?.state).toBe("pending");
  });
  it("has no opinion when there is no status code", () => {
    expect(parseTransaction({ error: { message: "down" } })).toBeNull();
    expect(parseTransaction(null)).toBeNull();
  });
  it("maps payment methods", () => {
    expect(["MpesaKE", "MTNUG", "Airtel Money", "Visa", "Bank"].map(providerFrom)).toEqual([
      "mpesa",
      "mtn",
      "airtel",
      "card",
      null,
    ]);
  });
});

describe("syncPayment", () => {
  it("completes a paid order with Pesapal's own amount", async () => {
    const { result, rpc } = await run(paid);
    expect(result).toBe("success");
    expect(rpc).toHaveBeenCalledWith("complete_pesapal_payment", {
      _tracking_id: "T1",
      _reference: "PAYRO-1",
      _value_cents: 150000,
      _currency: "KES",
      _confirmation_code: "SLK4H7",
      _provider: "mpesa",
    });
  });
  it("leaves an unpaid order pending", async () => {
    const { result, rpc, updates } = await run({ status_code: 0, error: { code: "x" } });
    expect(result).toBe("pending");
    expect(rpc).not.toHaveBeenCalled();
    expect(updates).toEqual([]);
  });
  it("ignores an answer about another order", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { result, rpc } = await run({ ...paid, merchant_reference: "PAYRO-2" });
    expect(result).toBeNull();
    expect(rpc).not.toHaveBeenCalled();
  });
  it("closes a failed order at Pesapal before marking it failed", async () => {
    const { result, updates, calls } = await run({ ...paid, status_code: 2 });
    expect(result).toBe("failed");
    expect(calls).toContain("Transactions/CancelOrder");
    expect(updates).toEqual([{ status: "failed" }]);
  });
  it("records a reversal", async () => {
    const { result, rpc } = await run({ ...paid, status_code: 3 }, true);
    expect(result).toBe("cancelled");
    expect(rpc.mock.calls[0][0]).toBe("reverse_pesapal_payment");
  });
});
