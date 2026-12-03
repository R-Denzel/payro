// Payro Hospitality: helpers and data access. Money is integer cents (bills) or numeric cents-per-unit (costs).
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { redirect } from "@tanstack/react-router";
import { getSupabase } from "./supabase";

// ---------- pure helpers (unit-tested) ----------
export type BaseUnit = "g" | "ml" | "each";
export type InputUnit = "kg" | "g" | "l" | "ml" | "each";

const TO_BASE: Record<InputUnit, number> = { kg: 1000, g: 1, l: 1000, ml: 1, each: 1 };

/** Convert what a person typed (e.g. 2.5 kg) to the ingredient's base unit (2500 g). Null if invalid. */
export function toBaseQty(input: string, unit: InputUnit): number | null {
  const n = Number(input.replace(/,/g, "").trim());
  if (!input.trim() || !Number.isFinite(n) || n < 0) return null;
  return Math.round(n * TO_BASE[unit] * 1000) / 1000;
}

/** Show a base quantity in a readable unit: 2500 g -> "2.5 kg". */
export function formatQty(base: number, unit: BaseUnit): string {
  const v = (n: number) =>
    Number(n.toFixed(3)).toLocaleString("en-KE", { maximumFractionDigits: 3 });
  if (unit === "g") return Math.abs(base) >= 1000 ? `${v(base / 1000)} kg` : `${v(base)} g`;
  if (unit === "ml") return Math.abs(base) >= 1000 ? `${v(base / 1000)} L` : `${v(base)} ml`;
  return `${v(base)}`;
}

/** Cost per base unit (cents) from a pack price in cents: KES 250 (25000) for 1000 g -> 25 cents per g. */
export function costPerBaseUnit(packPriceCents: number, packQtyBase: number): number | null {
  if (!(packQtyBase > 0) || !(packPriceCents >= 0)) return null;
  return packPriceCents / packQtyBase;
}

/** Money that may be fractional cents (costs): "KES 12.34" or "KES 0.56". Null means unknown, never shown as zero. */
export function formatCost(cents: number | null | undefined, currency = "KES"): string {
  if (cents == null) return "Cost unknown";
  const v = cents / 100;
  return `${currency} ${v.toLocaleString("en-KE", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export const CONTRIBUTION_LABEL = "Contribution after ingredient costs";
export const CONTRIBUTION_NOTE =
  "Selling price (excluding tax) minus ingredient cost only. Not net profit: labour, rent, utilities, waste and overheads are not included.";

/** Plain-English label for derived bill/payment state. */
export function settlementLabel(paid: number, total: number): string {
  if (total <= 0) return "No amount";
  if (paid <= 0) return "Unpaid";
  if (paid >= total) return "Paid in full";
  return "Partly paid";
}

// ---------- types ----------
export type Outlet = {
  id: string;
  org_id: string;
  name: string;
  kind: string;
  legacy_restaurant_id: string | null;
  /** Set by Payro once the outlet's Till/Paybill is verified with PayHero. Null = no M-Pesa prompts. */
  payhero_channel_id: number | null;
};
export type Role = "owner" | "manager" | "finance" | "procurement" | "chef" | "staff" | "viewer";
export type Membership = { org_id: string; role: Role; outlet_id: string | null };

// ---------- access ----------
export async function requireHospitalityUser() {
  const c = getSupabase();
  const user = c ? (await c.auth.getUser()).data.user : null;
  if (!user) throw redirect({ to: "/restaurant/login" });
  return user;
}

export function sb() {
  const c = getSupabase();
  if (!c) throw new Error("Payro is not connected to its database in this environment.");
  return c;
}

function unwrap<T>(r: { data: T | null; error: { message: string } | null }): T {
  if (r.error) throw new Error(r.error.message);
  return r.data as T;
}

// ---------- queries ----------
export function useWorkspace() {
  return useQuery({
    queryKey: ["hosp", "workspace"],
    queryFn: async () => {
      const c = sb();
      const [{ data: u }, outlets, members] = await Promise.all([
        c.auth.getUser(),
        c
          .from("outlets")
          .select("id,org_id,name,kind,legacy_restaurant_id,payhero_channel_id")
          .order("name"),
        c.from("org_members").select("org_id,role,outlet_id"),
      ]);
      return {
        userId: u.user?.id ?? "",
        outlets: unwrap(outlets) as Outlet[],
        memberships: unwrap(members) as Membership[],
      };
    },
  });
}

export function useRows<T = Record<string, unknown>>(
  key: unknown[],
  load: (
    c: ReturnType<typeof sb>,
  ) => PromiseLike<{ data: T[] | null; error: { message: string } | null }>,
  enabled = true,
) {
  return useQuery({
    queryKey: ["hosp", ...key],
    enabled,
    queryFn: async () => unwrap(await load(sb())) ?? [],
  });
}

export function useRpcQuery<T = unknown>(
  key: unknown[],
  fn: string,
  args: Record<string, unknown>,
  enabled = true,
) {
  return useQuery({
    queryKey: ["hosp", ...key],
    enabled,
    queryFn: async () => unwrap(await sb().rpc(fn, args)) as T,
  });
}

/** Run an RPC and refresh everything under "hosp" afterwards. */
export function useRpc<R = unknown>(fn: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (args: Record<string, unknown>) => unwrap(await sb().rpc(fn, args)) as R,
    onSuccess: () => qc.invalidateQueries({ queryKey: ["hosp"] }),
  });
}

/** Insert/update/delete on a table, then refresh. */
export function useWrite() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (
      run: (c: ReturnType<typeof sb>) => PromiseLike<{ error: { message: string } | null }>,
    ) => {
      const r = await run(sb());
      if (r.error) throw new Error(r.error.message);
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: ["hosp"] }),
  });
}

/** Ask PayHero to send an M-Pesa prompt for a bill. The payment stays pending until M-Pesa confirms it. */
export function useSendMpesaPrompt() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (input: {
      billId: string;
      allocationId: string | null;
      amountCents: number;
      phoneNumber: string;
      idempotencyKey: string;
    }) => {
      const { data, error } = await sb().functions.invoke("payhero-bill-initiate", { body: input });
      if (error) {
        let detail = error.message;
        const ctx = (error as { context?: unknown }).context;
        if (ctx instanceof Response) {
          const payload = await ctx
            .clone()
            .json()
            .catch(() => null);
          if (payload?.error) detail = String(payload.error);
        }
        throw new Error(detail || "Could not send the M-Pesa prompt.");
      }
      if (!data?.paymentId) throw new Error("PayHero did not return a payment request.");
      return data as { paymentId: string; status: string };
    },
    onSettled: () => qc.invalidateQueries({ queryKey: ["hosp"] }),
  });
}

/** Plain-English status for a bill payment row. */
export function paymentStatusLabel(method: string, status: string): string {
  if (status === "confirmed") return method === "mpesa" ? "Confirmed by M-Pesa" : "Received";
  if (status === "failed") return method === "mpesa" ? "Not paid (cancelled or failed)" : "Failed";
  return method === "mpesa" ? "Waiting for the guest to approve" : "Pending";
}

export function newKey(prefix = "k") {
  return `${prefix}-${crypto.randomUUID()}`;
}

/** How many base units one of the typed unit is (kg -> 1000). */
export function unitFactor(unit: InputUnit): number {
  return TO_BASE[unit];
}
/** The units a person can type for an ingredient stored in `base`. */
export function inputUnitsFor(base: BaseUnit): InputUnit[] {
  return base === "g" ? ["kg", "g"] : base === "ml" ? ["l", "ml"] : ["each"];
}
