import { createFileRoute } from "@tanstack/react-router";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { getSupabase } from "@/lib/supabase";
import { formatMoney } from "@/lib/money";
import { settlementLabel } from "@/lib/hospitality";

// Public guest page reached by QR. No account or app needed. The link is the credential.
export const Route = createFileRoute("/g/$token")({ ssr: false, component: GuestPage });

type View = {
  status: string;
  table: string | null;
  outlet: string;
  guests: { id: string; name: string }[];
  bill: null | {
    status: string;
    currency: string;
    subtotal_cents: number;
    discount_cents: number;
    service_cents: number;
    tax_cents: number;
    tip_cents: number;
    total_cents: number;
    paid_cents: number;
    lines: {
      id: string;
      name: string;
      qty: number;
      line_total_cents: number;
      claimed_by: string[];
    }[];
    allocations: {
      session_guest_id: string;
      amount_cents: number;
      paid_cents: number;
      outstanding_cents: number;
    }[];
  };
};

async function rpc<T>(fn: string, args: Record<string, unknown>): Promise<T> {
  const c = getSupabase();
  if (!c) throw new Error("This page cannot reach Payro right now.");
  const { data, error } = await c.rpc(fn, args);
  if (error) throw new Error(error.message);
  return data as T;
}

function GuestPage() {
  const { token } = Route.useParams();
  const qc = useQueryClient();
  const storeKey = `hosp.guest.${token}`;
  const [me, setMe] = useState<string>(() =>
    typeof window === "undefined" ? "" : (localStorage.getItem(storeKey) ?? ""),
  );
  const [name, setName] = useState("");
  const view = useQuery({
    queryKey: ["guest-view", token],
    queryFn: () => rpc<View | null>("guest_session_view", { _token: token }),
    refetchInterval: 5000,
  });
  const join = useMutation({
    mutationFn: () => rpc<string>("guest_join", { _token: token, _name: name }),
    onSuccess: (id) => {
      localStorage.setItem(storeKey, id);
      setMe(id);
      qc.invalidateQueries({ queryKey: ["guest-view", token] });
    },
  });
  const claim = useMutation({
    mutationFn: (ids: string[]) =>
      rpc("guest_claim_lines", { _token: token, _guest: me, _line_ids: ids }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["guest-view", token] }),
  });
  const v = view.data;
  const mine = v?.bill?.allocations.find((a) => a.session_guest_id === me);
  const myLines = v?.bill?.lines.filter((l) => l.claimed_by.includes(me)).map((l) => l.id) ?? [];
  const shell = (children: React.ReactNode) => (
    <main className="mx-auto min-h-dvh max-w-md bg-[#f5f5f0] px-4 py-6 text-[#17251d]">
      <p className="text-xs font-semibold uppercase tracking-wide text-emerald-800">Payro</p>
      {children}
    </main>
  );
  if (view.isLoading) return shell(<p className="mt-6 text-slate-500">Loading…</p>);
  if (view.error)
    return shell(
      <p role="alert" className="mt-6 text-red-700">
        {(view.error as Error).message}
      </p>,
    );
  if (!v)
    return shell(
      <p className="mt-6">This table link is not valid. Please ask staff for a new one.</p>,
    );
  const cur = v.bill?.currency ?? "KES";
  return shell(
    <div className="mt-2 space-y-5">
      <h1 className="text-2xl font-semibold">
        {v.outlet}
        {v.table ? ` · Table ${v.table}` : ""}
      </h1>
      {!me && v.status === "open" && (
        <section className="space-y-3 rounded-2xl bg-white p-4 shadow-sm">
          <p className="text-sm">Join this table to see the bill and choose what you had.</p>
          <input
            className="w-full rounded-xl border border-slate-300 px-3 py-2"
            placeholder="Your name"
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
          {join.error && (
            <p role="alert" className="text-sm text-red-700">
              {(join.error as Error).message}
            </p>
          )}
          <button
            className="w-full rounded-xl bg-emerald-700 py-2.5 font-semibold text-white disabled:opacity-50"
            disabled={!name.trim() || join.isPending}
            onClick={() => join.mutate()}
          >
            Join table
          </button>
        </section>
      )}
      {v.status !== "open" && (
        <p className="rounded-xl bg-amber-50 p-3 text-sm text-amber-900">
          This table session is closed.
        </p>
      )}
      {!v.bill ? (
        <p className="text-sm text-slate-600">
          The bill has not been created yet. Check back soon.
        </p>
      ) : (
        <section className="space-y-3 rounded-2xl bg-white p-4 shadow-sm">
          <h2 className="font-semibold">
            Bill ·{" "}
            {v.bill.status === "settled"
              ? "Settled"
              : settlementLabel(Number(v.bill.paid_cents), Number(v.bill.total_cents))}
          </h2>
          <ul className="divide-y divide-slate-100 text-sm">
            {v.bill.lines.map((l) => (
              <li key={l.id} className="flex items-center gap-3 py-2">
                {me && v.status === "open" && Number(v.bill!.paid_cents) === 0 && (
                  <input
                    type="checkbox"
                    aria-label={`I had ${l.name}`}
                    checked={myLines.includes(l.id)}
                    disabled={claim.isPending}
                    onChange={() =>
                      claim.mutate(
                        myLines.includes(l.id)
                          ? myLines.filter((x) => x !== l.id)
                          : [...myLines, l.id],
                      )
                    }
                  />
                )}
                <span className="flex-1">
                  {l.qty > 1 ? `${l.qty} × ` : ""}
                  {l.name}
                </span>
                <span>{formatMoney(Number(l.line_total_cents), cur)}</span>
              </li>
            ))}
          </ul>
          <div className="flex justify-between border-t pt-2 font-semibold">
            <span>Total</span>
            <span>{formatMoney(Number(v.bill.total_cents), cur)}</span>
          </div>
          {claim.error && (
            <p role="alert" className="text-sm text-red-700">
              {(claim.error as Error).message}
            </p>
          )}
          {mine ? (
            <div className="rounded-xl bg-emerald-50 p-3 text-sm">
              <p>
                Your share: <b>{formatMoney(Number(mine.amount_cents), cur)}</b>
              </p>
              <p>
                Left to pay: <b>{formatMoney(Number(mine.outstanding_cents), cur)}</b>
              </p>
              <p className="mt-1 text-xs text-slate-600">
                Pay staff directly. Your share updates here once they record it.
              </p>
            </div>
          ) : me ? (
            <p className="text-xs text-slate-600">
              Tick the items you had. Staff will confirm how the bill is shared.
            </p>
          ) : null}
        </section>
      )}
    </div>,
  );
}
