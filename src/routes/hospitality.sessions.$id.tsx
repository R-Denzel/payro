import { createFileRoute, Link } from "@tanstack/react-router";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import QRCode from "qrcode";
import { useOutlet } from "@/components/hospitality/Shell";
import {
  Empty,
  ErrorLine,
  Field,
  NotOperational,
  Page,
  Table,
  btn,
  btnGhost,
  card,
  input,
  td,
} from "@/components/hospitality/ui";
import { formatMoney, parseMoney } from "@/lib/money";
import { toMsisdn } from "@/lib/mpesa";
import {
  newKey,
  paymentStatusLabel,
  settlementLabel,
  useRows,
  useRpc,
  useSendMpesaPrompt,
} from "@/lib/hospitality";

export const Route = createFileRoute("/hospitality/sessions/$id")({ component: SessionPage });

type Session = { id: string; table_label: string | null; status: string; join_token: string };
type Guest = { id: string; display_name: string; joined_via: string; phone: string | null };
type Bill = {
  id: string;
  status: string;
  subtotal_cents: number;
  discount_cents: number;
  service_cents: number;
  tax_cents: number;
  tip_cents: number;
  total_cents: number;
};
type Line = { id: string; name: string; qty: number; line_total_cents: number };
type Claim = { line_id: string; session_guest_id: string };
type Alloc = {
  allocation_id: string;
  session_guest_id: string;
  amount_cents: number;
  paid_cents: number;
  outstanding_cents: number;
};
type Payment = {
  id: string;
  method: string;
  status: string;
  amount_cents: number;
  allocation_id: string | null;
  created_at: string;
  provider_ref: string | null;
};

function SessionPage() {
  const { id } = Route.useParams();
  const { can } = useOutlet();
  const session = useRows<Session>(["session", id], (c) =>
    c.from("guest_sessions").select("id,table_label,status,join_token").eq("id", id),
  );
  const guests = useRows<Guest>(["sguests", id], (c) =>
    c
      .from("session_guests")
      .select("id,display_name,joined_via,phone")
      .eq("session_id", id)
      .order("joined_at"),
  );
  const bills = useRows<Bill>(["sbill", id], (c) =>
    c
      .from("outlet_bills")
      .select(
        "id,status,subtotal_cents,discount_cents,service_cents,tax_cents,tip_cents,total_cents",
      )
      .eq("session_id", id)
      .neq("status", "void")
      .order("created_at", { ascending: false })
      .limit(1),
  );
  const s = session.data?.[0];
  const bill = bills.data?.[0];
  const closeSession = useRpc("close_guest_session");
  if (session.isLoading) return <p className="text-slate-500">Loading…</p>;
  if (!s)
    return (
      <Page title="Session not found">
        <Link to="/hospitality/guests" className="underline">
          Back to guests
        </Link>
      </Page>
    );
  const canStaff = can("owner", "manager", "staff");
  return (
    <Page
      title={`Table ${s.table_label ?? "(no label)"}`}
      subtitle={s.status === "open" ? "Open session" : "Closed session"}
      actions={
        canStaff && s.status === "open" ? (
          <button className={btnGhost} onClick={() => closeSession.mutate({ _session: s.id })}>
            Close session
          </button>
        ) : undefined
      }
    >
      <ErrorLine error={closeSession.error} />
      <Share token={s.join_token} open={s.status === "open"} />
      <GuestsCard
        sessionId={s.id}
        guests={guests.data ?? []}
        canStaff={canStaff}
        open={s.status === "open"}
      />
      {bill ? (
        <BillCard bill={bill} session={s} guests={guests.data ?? []} canStaff={canStaff} />
      ) : canStaff ? (
        <NewBill sessionId={s.id} />
      ) : (
        <Empty>No bill yet.</Empty>
      )}
    </Page>
  );
}

function Share({ token, open }: { token: string; open: boolean }) {
  const url = typeof window === "undefined" ? "" : `${window.location.origin}/g/${token}`;
  const [img, setImg] = useState("");
  useEffect(() => {
    if (url)
      QRCode.toDataURL(url, { margin: 1, width: 220 })
        .then(setImg)
        .catch(() => setImg(""));
  }, [url]);
  return (
    <section className={`${card} flex flex-wrap items-center gap-5`}>
      {img && <img src={img} alt="QR code for guests to join this table" className="h-40 w-40" />}
      <div className="min-w-0 flex-1 space-y-2 text-sm">
        <h2 className="font-semibold">Guest QR page</h2>
        <p className="text-slate-600">
          Guests scan this to join the table, see the bill and pick what they had. No app or account
          is needed. Paying happens with staff; online payment is not available here yet.
        </p>
        {open ? (
          <p className="break-all rounded-lg bg-slate-50 px-3 py-2 font-mono text-xs">{url}</p>
        ) : (
          <p className="text-amber-800">
            This session is closed, so the QR page no longer accepts new guests.
          </p>
        )}
        {open && (
          <button className={btnGhost} onClick={() => navigator.clipboard?.writeText(url)}>
            Copy link
          </button>
        )}
      </div>
    </section>
  );
}

function GuestsCard({
  sessionId,
  guests,
  canStaff,
  open,
}: {
  sessionId: string;
  guests: Guest[];
  canStaff: boolean;
  open: boolean;
}) {
  const add = useRpc("add_session_guest");
  const [name, setName] = useState("");
  return (
    <section className={`${card} space-y-3`}>
      <h2 className="font-semibold">People at the table ({guests.length})</h2>
      <ul className="flex flex-wrap gap-2 text-sm">
        {guests.map((g) => (
          <li key={g.id} className="rounded-full bg-emerald-50 px-3 py-1">
            {g.display_name}
            {g.joined_via === "qr" ? " · joined by QR" : ""}
          </li>
        ))}
        {guests.length === 0 && <li className="text-slate-500">No one yet.</li>}
      </ul>
      {canStaff && open && (
        <div className="flex gap-2">
          <input
            className={`${input} max-w-xs`}
            placeholder="Add a name"
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
          <button
            className={btnGhost}
            disabled={!name.trim() || add.isPending}
            onClick={() =>
              add.mutate({ _session: sessionId, _name: name }, { onSuccess: () => setName("") })
            }
          >
            Add
          </button>
        </div>
      )}
      <ErrorLine error={add.error} />
    </section>
  );
}

type Draft = { name: string; qty: string; price: string; menu_item_id?: string };
function NewBill({ sessionId }: { sessionId: string }) {
  const { outlet } = useOutlet();
  const create = useRpc("create_outlet_bill");
  const menu = useRows<{ id: string; name: string; price_cents: number }>(
    ["menu-min", outlet.org_id],
    (c) =>
      c
        .from("menu_items")
        .select("id,name,price_cents")
        .eq("org_id", outlet.org_id)
        .eq("active", true)
        .order("name"),
  );
  const [lines, setLines] = useState<Draft[]>([{ name: "", qty: "1", price: "" }]);
  const [ch, setCh] = useState({ discount: "", service: "", tax: "", tip: "" });
  const parsed = lines
    .filter((l) => l.name.trim() && parseMoney(l.price) != null)
    .map((l) => ({
      name: l.name.trim(),
      qty: Math.max(1, Math.round(Number(l.qty) || 1)),
      unit_price_cents: parseMoney(l.price)!,
      menu_item_id: l.menu_item_id ?? null,
    }));
  const sub = parsed.reduce((a, l) => a + l.qty * l.unit_price_cents, 0);
  const c = {
    d: parseMoney(ch.discount) ?? 0,
    s: parseMoney(ch.service) ?? 0,
    t: parseMoney(ch.tax) ?? 0,
    p: parseMoney(ch.tip) ?? 0,
  };
  const total = sub - c.d + c.s + c.t + c.p;
  const set = (i: number, patch: Partial<Draft>) =>
    setLines(lines.map((l, j) => (j === i ? { ...l, ...patch } : l)));
  return (
    <section className={`${card} space-y-4`}>
      <h2 className="font-semibold">Create the bill</h2>
      {lines.map((l, i) => (
        <div key={i} className="flex flex-wrap items-end gap-2">
          <div className="w-52">
            <Field label={i === 0 ? "Menu item (optional)" : ""}>
              <select
                className={input}
                value={l.menu_item_id ?? ""}
                onChange={(e) => {
                  const m = menu.data?.find((x) => x.id === e.target.value);
                  set(
                    i,
                    m
                      ? { menu_item_id: m.id, name: m.name, price: String(m.price_cents / 100) }
                      : { menu_item_id: undefined },
                  );
                }}
              >
                <option value="">Custom item</option>
                {menu.data?.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.name}
                  </option>
                ))}
              </select>
            </Field>
          </div>
          <div className="w-48">
            <Field label={i === 0 ? "Name" : ""}>
              <input
                className={input}
                value={l.name}
                onChange={(e) => set(i, { name: e.target.value })}
              />
            </Field>
          </div>
          <div className="w-20">
            <Field label={i === 0 ? "Qty" : ""}>
              <input
                className={input}
                inputMode="numeric"
                value={l.qty}
                onChange={(e) => set(i, { qty: e.target.value })}
              />
            </Field>
          </div>
          <div className="w-32">
            <Field label={i === 0 ? "Unit price (KES)" : ""}>
              <input
                className={input}
                inputMode="decimal"
                value={l.price}
                onChange={(e) => set(i, { price: e.target.value })}
              />
            </Field>
          </div>
          {lines.length > 1 && (
            <button className={btnGhost} onClick={() => setLines(lines.filter((_, j) => j !== i))}>
              Remove
            </button>
          )}
        </div>
      ))}
      <button
        className={btnGhost}
        onClick={() => setLines([...lines, { name: "", qty: "1", price: "" }])}
      >
        Add line
      </button>
      <div className="grid gap-3 sm:grid-cols-4">
        {(["discount", "service", "tax", "tip"] as const).map((k) => (
          <Field key={k} label={`${k[0].toUpperCase()}${k.slice(1)} (KES)`}>
            <input
              className={input}
              inputMode="decimal"
              value={ch[k]}
              onChange={(e) => setCh({ ...ch, [k]: e.target.value })}
            />
          </Field>
        ))}
      </div>
      <p className="text-sm">
        Subtotal {formatMoney(sub)} · <b>Total {formatMoney(Math.max(0, total))}</b>
      </p>
      <ErrorLine error={create.error} />
      <button
        className={btn}
        disabled={parsed.length === 0 || c.d > sub || create.isPending}
        onClick={() =>
          create.mutate({
            _session: sessionId,
            _lines: parsed,
            _discount_cents: c.d,
            _service_cents: c.s,
            _tax_cents: c.t,
            _tip_cents: c.p,
          })
        }
      >
        Create bill
      </button>
    </section>
  );
}

function BillCard({
  bill,
  session,
  guests,
  canStaff,
}: {
  bill: Bill;
  session: Session;
  guests: Guest[];
  canStaff: boolean;
}) {
  const { can } = useOutlet();
  const lines = useRows<Line>(["slines", bill.id], (c) =>
    c
      .from("bill_lines")
      .select("id,name,qty,line_total_cents")
      .eq("bill_id", bill.id)
      .order("name"),
  );
  const claims = useRows<Claim>(["sclaims", bill.id], (c) =>
    c.from("bill_line_claims").select("line_id,session_guest_id"),
  );
  const allocs = useRows<Alloc>(["sallocs", bill.id], (c) =>
    c
      .from("allocation_settlement")
      .select("allocation_id,session_guest_id,amount_cents,paid_cents,outstanding_cents")
      .eq("bill_id", bill.id),
  );
  const settle = useRows<{ paid_cents: number; outstanding_cents: number }>(
    ["ssettle", bill.id],
    (c) => c.from("bill_settlement").select("paid_cents,outstanding_cents").eq("bill_id", bill.id),
  );
  const pays = useRows<Payment>(["spays", bill.id], (c) =>
    c
      .from("bill_payments")
      .select("id,method,status,amount_cents,allocation_id,created_at,provider_ref")
      .eq("bill_id", bill.id)
      .order("created_at"),
  );
  // While a guest is approving an M-Pesa prompt, refresh until the callback confirms or fails it.
  const waiting = pays.data?.some((p) => p.method === "mpesa" && p.status === "pending") ?? false;
  const qc = useQueryClient();
  useEffect(() => {
    if (!waiting) return;
    const timer = window.setInterval(() => qc.invalidateQueries({ queryKey: ["hosp"] }), 4000);
    return () => window.clearInterval(timer);
  }, [waiting, qc]);
  const allocate = useRpc("allocate_bill");
  const claim = useRpc("guest_claim_lines");
  const voidBill = useRpc("void_bill");
  const paid = Number(settle.data?.[0]?.paid_cents ?? 0);
  const nameOf = (gid: string) => guests.find((g) => g.id === gid)?.display_name ?? "Guest";
  const [custom, setCustom] = useState<Record<string, string>>({});
  const customRows = guests
    .map((g) => ({ session_guest_id: g.id, amount_cents: parseMoney(custom[g.id] ?? "") ?? 0 }))
    .filter((r) => r.amount_cents > 0);
  const customSum = customRows.reduce((a, r) => a + r.amount_cents, 0);
  const locked = paid > 0 || bill.status !== "open";
  const claimedBy = useMemo(
    () => (lid: string) =>
      new Set(claims.data?.filter((c) => c.line_id === lid).map((c) => c.session_guest_id)),
    [claims.data],
  );
  const toggle = (gid: string, lid: string) => {
    const mine = (lines.data ?? []).filter((l) => claimedBy(l.id).has(gid)).map((l) => l.id);
    const next = mine.includes(lid) ? mine.filter((x) => x !== lid) : [...mine, lid];
    claim.mutate({ _token: session.join_token, _guest: gid, _line_ids: next });
  };
  return (
    <>
      <section className={`${card} space-y-3`}>
        <div className="flex items-center justify-between">
          <h2 className="font-semibold">Bill</h2>
          <span className="rounded-full bg-slate-100 px-3 py-1 text-xs font-medium">
            {bill.status === "settled"
              ? "Settled"
              : settlementLabel(paid, Number(bill.total_cents))}
          </span>
        </div>
        <Table head={["Item", "Qty", "Amount"]}>
          {lines.data?.map((l) => (
            <tr key={l.id}>
              <td className={td}>{l.name}</td>
              <td className={td}>{l.qty}</td>
              <td className={td}>{formatMoney(Number(l.line_total_cents))}</td>
            </tr>
          ))}
        </Table>
        <dl className="ml-auto max-w-xs space-y-1 text-sm">
          <Row k="Subtotal" v={bill.subtotal_cents} />
          {Number(bill.discount_cents) > 0 && <Row k="Discount" v={-Number(bill.discount_cents)} />}
          {Number(bill.service_cents) > 0 && <Row k="Service" v={bill.service_cents} />}
          {Number(bill.tax_cents) > 0 && <Row k="Tax" v={bill.tax_cents} />}
          {Number(bill.tip_cents) > 0 && <Row k="Tip" v={bill.tip_cents} />}
          <Row k="Total" v={bill.total_cents} bold />
          <Row k="Paid (confirmed)" v={paid} />
          <Row
            k="Outstanding"
            v={Number(settle.data?.[0]?.outstanding_cents ?? bill.total_cents)}
            bold
          />
        </dl>
        {canStaff && bill.status === "open" && paid === 0 && can("owner", "manager") && (
          <button className={btnGhost} onClick={() => voidBill.mutate({ _bill: bill.id })}>
            Void bill
          </button>
        )}
        <ErrorLine error={voidBill.error} />
      </section>

      <section className={`${card} space-y-3`}>
        <h2 className="font-semibold">Who owes what</h2>
        <p className="text-xs text-slate-500">
          Sharing the bill only says how much each person owes. It does not mark anything as paid.
        </p>
        {canStaff && !locked && (
          <div className="space-y-3">
            <div className="flex flex-wrap gap-2">
              <button
                className={btnGhost}
                disabled={guests.length === 0}
                onClick={() => allocate.mutate({ _bill: bill.id, _mode: "equal" })}
              >
                Split equally
              </button>
              <button
                className={btnGhost}
                disabled={guests.length === 0}
                onClick={() => allocate.mutate({ _bill: bill.id, _mode: "items" })}
              >
                Split by items (use ticks below)
              </button>
            </div>
            <details className="rounded-xl border border-slate-200 p-3">
              <summary className="cursor-pointer text-sm font-medium">Custom amounts</summary>
              <div className="mt-3 grid gap-2 sm:grid-cols-3">
                {guests.map((g) => (
                  <Field key={g.id} label={g.display_name}>
                    <input
                      className={input}
                      inputMode="decimal"
                      value={custom[g.id] ?? ""}
                      onChange={(e) => setCustom({ ...custom, [g.id]: e.target.value })}
                    />
                  </Field>
                ))}
              </div>
              <p className="mt-2 text-xs text-slate-600">
                Entered {formatMoney(customSum)} of {formatMoney(Number(bill.total_cents))}. Amounts
                must add up exactly.
              </p>
              <button
                className={`${btn} mt-2`}
                disabled={customSum !== Number(bill.total_cents)}
                onClick={() =>
                  allocate.mutate({ _bill: bill.id, _mode: "custom", _custom: customRows })
                }
              >
                Save custom split
              </button>
            </details>
          </div>
        )}
        <ErrorLine error={allocate.error ?? claim.error} />
        {guests.length > 0 && (lines.data?.length ?? 0) > 0 && !locked && (
          <div className="overflow-x-auto">
            <table className="text-sm">
              <thead>
                <tr>
                  <th className="px-2 text-left font-medium">Who had what</th>
                  {guests.map((g) => (
                    <th key={g.id} className="px-2 font-medium">
                      {g.display_name}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {lines.data?.map((l) => (
                  <tr key={l.id}>
                    <td className="px-2 py-1">{l.name}</td>
                    {guests.map((g) => (
                      <td key={g.id} className="px-2 text-center">
                        <input
                          type="checkbox"
                          aria-label={`${g.display_name} had ${l.name}`}
                          checked={claimedBy(l.id).has(g.id)}
                          disabled={!canStaff || session.status !== "open"}
                          onChange={() => toggle(g.id, l.id)}
                        />
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {allocs.data?.length ? (
          <Table head={["Person", "Owes", "Paid", "Left"]}>
            {allocs.data.map((a) => (
              <tr key={a.allocation_id}>
                <td className={td}>{nameOf(a.session_guest_id)}</td>
                <td className={td}>{formatMoney(Number(a.amount_cents))}</td>
                <td className={td}>{formatMoney(Number(a.paid_cents))}</td>
                <td className={td}>{formatMoney(Number(a.outstanding_cents))}</td>
              </tr>
            ))}
          </Table>
        ) : (
          <Empty>Not shared out yet.</Empty>
        )}
      </section>

      <Payments
        bill={bill}
        allocs={allocs.data ?? []}
        pays={pays.data ?? []}
        guests={guests}
        outstanding={Number(settle.data?.[0]?.outstanding_cents ?? bill.total_cents)}
        nameOf={nameOf}
        canStaff={canStaff}
      />
    </>
  );
}

function Row({ k, v, bold }: { k: string; v: number | string; bold?: boolean }) {
  return (
    <div className={`flex justify-between ${bold ? "font-semibold" : ""}`}>
      <dt>{k}</dt>
      <dd>{formatMoney(Number(v))}</dd>
    </div>
  );
}

function Payments({
  bill,
  allocs,
  pays,
  guests,
  outstanding,
  nameOf,
  canStaff,
}: {
  bill: Bill;
  allocs: Alloc[];
  pays: Payment[];
  guests: Guest[];
  outstanding: number;
  nameOf: (g: string) => string;
  canStaff: boolean;
}) {
  const { can, outlet } = useOutlet();
  const rec = useRpc("record_bill_payment");
  const refund = useRpc("refund_bill_payment");
  const [f, setF] = useState({ method: "cash", amount: "", alloc: "", key: newKey("pay") });
  return (
    <section className={`${card} space-y-3`}>
      <h2 className="font-semibold">Payments</h2>
      {canStaff &&
        bill.status === "open" &&
        (outlet.payhero_channel_id ? (
          <MpesaPrompt
            bill={bill}
            allocs={allocs}
            guests={guests}
            outstanding={outstanding}
            nameOf={nameOf}
          />
        ) : (
          <NotOperational title="M-Pesa for this outlet">
            Payro has not connected this outlet's Till or Paybill to M-Pesa yet, so M-Pesa prompts
            cannot be sent. Record payments you have received below.
          </NotOperational>
        ))}
      {canStaff && bill.status === "open" && (
        <div className="flex flex-wrap items-end gap-3">
          <Field label="Method">
            <select
              className={input}
              value={f.method}
              onChange={(e) => setF({ ...f, method: e.target.value })}
            >
              <option value="cash">Cash</option>
              <option value="card">Card machine</option>
              <option value="other">Other</option>
            </select>
          </Field>
          <Field label="For">
            <select
              className={input}
              value={f.alloc}
              onChange={(e) => {
                const a = allocs.find((x) => x.allocation_id === e.target.value);
                setF({
                  ...f,
                  alloc: e.target.value,
                  amount: a ? String(Number(a.outstanding_cents) / 100) : f.amount,
                });
              }}
            >
              <option value="">Whole bill</option>
              {allocs.map((a) => (
                <option key={a.allocation_id} value={a.allocation_id}>
                  {nameOf(a.session_guest_id)}
                </option>
              ))}
            </select>
          </Field>
          <div className="w-36">
            <Field label="Amount received (KES)">
              <input
                className={input}
                inputMode="decimal"
                value={f.amount}
                onChange={(e) => setF({ ...f, amount: e.target.value })}
              />
            </Field>
          </div>
          <button
            className={btn}
            disabled={!parseMoney(f.amount) || rec.isPending}
            onClick={() =>
              rec.mutate(
                {
                  _bill: bill.id,
                  _method: f.method,
                  _amount_cents: parseMoney(f.amount),
                  _key: f.key,
                  _allocation: f.alloc || null,
                },
                {
                  onSuccess: () =>
                    setF({ method: "cash", amount: "", alloc: "", key: newKey("pay") }),
                },
              )
            }
          >
            Record cash/card payment
          </button>
        </div>
      )}
      <ErrorLine error={rec.error ?? refund.error} />
      {pays.length === 0 ? (
        <Empty>No payments recorded.</Empty>
      ) : (
        <Table head={["When", "Method", "Amount", "Status", ""]}>
          {pays.map((p) => (
            <tr key={p.id}>
              <td className={td}>{new Date(p.created_at).toLocaleString("en-KE")}</td>
              <td className={td}>{METHOD_LABEL[p.method] ?? p.method}</td>
              <td className={td}>{formatMoney(Number(p.amount_cents))}</td>
              <td className={td}>
                {paymentStatusLabel(p.method, p.status)}
                {p.method === "mpesa" && p.provider_ref && (
                  <span className="block text-xs text-slate-500">Receipt {p.provider_ref}</span>
                )}
              </td>
              <td className={td}>
                {p.status === "confirmed" && can("owner", "manager", "finance") && (
                  <button
                    className={btnGhost}
                    onClick={() => {
                      const a = parseMoney(
                        window.prompt(
                          "Refund amount (KES)",
                          String(Number(p.amount_cents) / 100),
                        ) ?? "",
                      );
                      if (a)
                        refund.mutate({
                          _payment: p.id,
                          _amount_cents: a,
                          _reason: window.prompt("Reason") || null,
                        });
                    }}
                  >
                    Refund
                  </button>
                )}
              </td>
            </tr>
          ))}
        </Table>
      )}
    </section>
  );
}

const METHOD_LABEL: Record<string, string> = {
  cash: "Cash",
  card: "Card machine",
  mpesa: "M-Pesa",
  other: "Other",
};

/** Staff send an M-Pesa prompt to the guest's phone. Nothing counts as paid until M-Pesa confirms. */
function MpesaPrompt({
  bill,
  allocs,
  guests,
  outstanding,
  nameOf,
}: {
  bill: Bill;
  allocs: Alloc[];
  guests: Guest[];
  outstanding: number;
  nameOf: (g: string) => string;
}) {
  const send = useSendMpesaPrompt();
  const blank = () => ({
    alloc: "",
    amount: outstanding > 0 ? String(Math.floor(outstanding / 100)) : "",
    phone: "",
    key: newKey("mpesa"),
  });
  const [f, setF] = useState(blank);
  const cents = parseMoney(f.amount);
  const whole = cents !== null && cents > 0 && cents % 100 === 0;
  return (
    <div className="space-y-2 rounded-xl border border-emerald-200 bg-emerald-50/50 p-3">
      <p className="text-sm font-medium">Send an M-Pesa prompt</p>
      <p className="text-xs text-slate-600">
        The guest gets a prompt on their phone and enters their M-Pesa PIN. It counts as paid only
        after M-Pesa confirms it.
      </p>
      <div className="flex flex-wrap items-end gap-3">
        <Field label="For">
          <select
            className={input}
            value={f.alloc}
            onChange={(e) => {
              const a = allocs.find((x) => x.allocation_id === e.target.value);
              const g = a && guests.find((x) => x.id === a.session_guest_id);
              setF({
                ...f,
                alloc: e.target.value,
                amount: a
                  ? String(Math.floor(Math.max(0, Number(a.outstanding_cents)) / 100))
                  : f.amount,
                phone: g?.phone ?? f.phone,
              });
            }}
          >
            <option value="">Whole bill</option>
            {allocs.map((a) => (
              <option key={a.allocation_id} value={a.allocation_id}>
                {nameOf(a.session_guest_id)}
              </option>
            ))}
          </select>
        </Field>
        <div className="w-40">
          <Field label="Guest's M-Pesa number">
            <input
              className={input}
              inputMode="tel"
              placeholder="0712 345 678"
              value={f.phone}
              onChange={(e) => setF({ ...f, phone: e.target.value })}
            />
          </Field>
        </div>
        <div className="w-32">
          <Field label="Amount (KES)">
            <input
              className={input}
              inputMode="numeric"
              value={f.amount}
              onChange={(e) => setF({ ...f, amount: e.target.value })}
            />
          </Field>
        </div>
        <button
          className={btn}
          disabled={!whole || !toMsisdn(f.phone) || send.isPending}
          onClick={() =>
            send.mutate(
              {
                billId: bill.id,
                allocationId: f.alloc || null,
                amountCents: cents ?? 0,
                phoneNumber: f.phone,
                idempotencyKey: f.key,
              },
              {
                onSuccess: () => setF(blank()),
                // A refused prompt is final; a corrected retry must be a new request.
                onError: () => setF((cur) => ({ ...cur, key: newKey("mpesa") })),
              },
            )
          }
        >
          {send.isPending ? "Sending…" : "Send M-Pesa prompt"}
        </button>
      </div>
      {cents !== null && cents > 0 && !whole && (
        <p className="text-xs text-amber-700">M-Pesa prompts take whole shillings.</p>
      )}
      <ErrorLine error={send.error} />
    </div>
  );
}
