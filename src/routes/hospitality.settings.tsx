import { createFileRoute } from "@tanstack/react-router";
import { useState } from "react";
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
import { formatMoney } from "@/lib/money";
import { useRows, useRpc, useRpcQuery, type Role } from "@/lib/hospitality";

export const Route = createFileRoute("/hospitality/settings")({ component: Settings });

const ROLES: Role[] = ["owner", "manager", "finance", "procurement", "chef", "staff", "viewer"];
type Plan = {
  code: string;
  segment: string;
  name: string;
  monthly_price_cents: number;
  price_is_minimum: boolean;
  max_outlets: number | null;
  max_stock_locations: number | null;
  max_users: number | null;
  max_pos_terminals: number | null;
};

function Settings() {
  const { outlet, org, can } = useOutletOrg();
  const addMember = useRpc("add_org_member_by_phone");
  const removeMember = useRpc("remove_org_member");
  const addOutlet = useRpc("add_outlet");
  const setPlan = useRpc("set_outlet_plan");
  const [m, setM] = useState({ phone: "", role: "staff" as Role, scoped: false });
  const [name, setName] = useState("");
  const members = useRpcQuery<
    {
      member_id: string;
      user_id: string;
      full_name: string | null;
      phone: string | null;
      role: Role;
      outlet_id: string | null;
    }[]
  >(["members", org], "list_org_members", { _org: org });
  const plans = useRows<Plan>(["plans"], (c) =>
    c.from("plans").select("*").order("monthly_price_cents"),
  );
  const sub = useRows<{ plan_code: string; status: string }>(["sub", outlet.id], (c) =>
    c
      .from("outlet_subscriptions")
      .select("plan_code,status")
      .eq("outlet_id", outlet.id)
      .in("status", ["trialing", "active", "past_due"]),
  );
  const audit = useRows<{ id: number; action: string; entity: string; at: string }>(
    ["audit", org],
    (c) =>
      c
        .from("audit_log")
        .select("id,action,entity,at")
        .eq("org_id", org)
        .order("at", { ascending: false })
        .limit(15),
  );
  const isOwner = can("owner");
  return (
    <Page title="Settings" subtitle={`${outlet.name}`}>
      <section className={`${card} space-y-3`}>
        <h2 className="font-semibold">Plan for this outlet</h2>
        <p className="text-sm text-slate-600">
          Each outlet has its own plan and is billed per outlet. Current:{" "}
          <b>
            {sub.data?.[0]
              ? `${sub.data[0].plan_code.replace(/_/g, " ")} (${sub.data[0].status})`
              : "none selected"}
          </b>
          .
        </p>
        <NotOperational title="Payment and invoicing">
          Choosing a plan records the choice only. Nothing is charged and no invoice is produced
          yet.
        </NotOperational>
        <div className="grid gap-3 md:grid-cols-3">
          {plans.data?.map((p) => (
            <div key={p.code} className="rounded-xl border border-slate-200 p-4 text-sm">
              <p className="font-semibold">{p.name}</p>
              <p>
                {formatMoney(Number(p.monthly_price_cents))}
                {p.price_is_minimum ? "+" : ""} / month
              </p>
              <p className="mt-1 text-xs text-slate-500">
                Outlets {p.max_outlets ?? "negotiated"} · stock locations{" "}
                {p.max_stock_locations ?? "multiple"} · users {p.max_users ?? "agreed"}
              </p>
              {isOwner && (
                <button
                  className={`${btnGhost} mt-3`}
                  disabled={sub.data?.[0]?.plan_code === p.code || setPlan.isPending}
                  onClick={() => setPlan.mutate({ _outlet: outlet.id, _plan: p.code })}
                >
                  {sub.data?.[0]?.plan_code === p.code ? "Selected" : "Select"}
                </button>
              )}
            </div>
          ))}
        </div>
        <ErrorLine error={setPlan.error} />
      </section>

      <section className={`${card} space-y-3`}>
        <h2 className="font-semibold">Team and roles</h2>
        {can("owner", "manager") ? (
          <>
            <div className="flex flex-wrap items-end gap-3">
              <Field label="Phone number on their Payro account">
                <input
                  className={input}
                  value={m.phone}
                  onChange={(e) => setM({ ...m, phone: e.target.value })}
                  placeholder="07…"
                />
              </Field>
              <Field label="Role">
                <select
                  className={input}
                  value={m.role}
                  onChange={(e) => setM({ ...m, role: e.target.value as Role })}
                >
                  {ROLES.filter((r) => r !== "owner" || isOwner).map((r) => (
                    <option key={r}>{r}</option>
                  ))}
                </select>
              </Field>
              <label className="flex items-center gap-2 pb-2 text-sm">
                <input
                  type="checkbox"
                  checked={m.scoped}
                  onChange={(e) => setM({ ...m, scoped: e.target.checked })}
                />{" "}
                Only this outlet
              </label>
              <button
                className={btn}
                disabled={!m.phone.trim() || addMember.isPending}
                onClick={() =>
                  addMember.mutate(
                    {
                      _org: org,
                      _phone: m.phone,
                      _role: m.role,
                      _outlet: m.scoped ? outlet.id : null,
                    },
                    { onSuccess: () => setM({ ...m, phone: "" }) },
                  )
                }
              >
                Add
              </button>
            </div>
            <ErrorLine error={addMember.error ?? removeMember.error} />
            {members.data?.length ? (
              <Table head={["Name", "Phone", "Role", "Scope", ""]}>
                {members.data.map((x) => (
                  <tr key={x.member_id}>
                    <td className={td}>{x.full_name || "—"}</td>
                    <td className={td}>{x.phone ?? "—"}</td>
                    <td className={td}>{x.role}</td>
                    <td className={td}>{x.outlet_id ? "One outlet" : "All outlets"}</td>
                    <td className={td}>
                      <button
                        className={btnGhost}
                        onClick={() => removeMember.mutate({ _member: x.member_id })}
                      >
                        Remove
                      </button>
                    </td>
                  </tr>
                ))}
              </Table>
            ) : (
              <Empty>No members listed.</Empty>
            )}
          </>
        ) : (
          <p className="text-sm text-slate-600">Only owners and managers can manage the team.</p>
        )}
      </section>

      {can("owner", "manager") && (
        <section className={`${card} space-y-3`}>
          <h2 className="font-semibold">Add an outlet</h2>
          <p className="text-xs text-slate-500">
            A new outlet needs its own plan before you can rely on plan limits for it.
          </p>
          <div className="flex gap-2">
            <input
              className={`${input} max-w-xs`}
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="Outlet name"
            />
            <button
              className={btn}
              disabled={!name.trim() || addOutlet.isPending}
              onClick={() =>
                addOutlet.mutate({ _org: org, _name: name }, { onSuccess: () => setName("") })
              }
            >
              Add outlet
            </button>
          </div>
          <ErrorLine error={addOutlet.error} />
        </section>
      )}

      <section className={`${card} space-y-2`}>
        <h2 className="font-semibold">Recent activity</h2>
        {audit.data?.length ? (
          <ul className="space-y-1 text-sm">
            {audit.data.map((a) => (
              <li key={a.id}>
                {new Date(a.at).toLocaleString("en-KE")} · {a.action} {a.entity.replace(/_/g, " ")}
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-sm text-slate-500">
            Nothing recorded yet, or you do not have access to the audit log.
          </p>
        )}
      </section>
    </Page>
  );
}

function useOutletOrg() {
  const o = useOutlet();
  return { ...o, org: o.outlet.org_id };
}
