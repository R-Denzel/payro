import { createFileRoute, Link } from "@tanstack/react-router";
import { useState } from "react";
import { useOutlet } from "@/components/hospitality/Shell";
import {
  Empty,
  ErrorLine,
  Field,
  Page,
  Table,
  Tabs,
  btn,
  btnGhost,
  card,
  input,
  td,
} from "@/components/hospitality/ui";
import { formatMoney } from "@/lib/money";
import { useRows, useRpc, useWrite } from "@/lib/hospitality";

export const Route = createFileRoute("/hospitality/guests")({ component: Guests });

type Tab = "sessions" | "guests" | "groups";
function Guests() {
  const [tab, setTab] = useState<Tab>("sessions");
  return (
    <Page
      title="Guests & bills"
      subtitle="Table sessions, guest profiles and groups. A bill is what is owed; how it is shared and what is paid are tracked separately."
    >
      <Tabs
        value={tab}
        onChange={setTab}
        tabs={[
          ["sessions", "Table sessions"],
          ["guests", "Guest profiles"],
          ["groups", "Groups"],
        ]}
      />
      {tab === "sessions" && <Sessions />}
      {tab === "guests" && <GuestList />}
      {tab === "groups" && <Groups />}
    </Page>
  );
}

function Sessions() {
  const { outlet, can } = useOutlet();
  const open = useRpc<string>("open_guest_session");
  const [table, setTable] = useState("");
  const rows = useRows<{
    id: string;
    table_label: string | null;
    status: string;
    opened_at: string;
  }>(["sessions", outlet.id], (c) =>
    c
      .from("guest_sessions")
      .select("id,table_label,status,opened_at")
      .eq("outlet_id", outlet.id)
      .order("opened_at", { ascending: false })
      .limit(50),
  );
  const bills = useRows<{ id: string; session_id: string; total_cents: number; status: string }>(
    ["bills", outlet.id],
    (c) =>
      c.from("outlet_bills").select("id,session_id,total_cents,status").eq("outlet_id", outlet.id),
  );
  return (
    <div className="space-y-4">
      {can("owner", "manager", "staff") && (
        <div className={`${card} flex flex-wrap items-end gap-3`}>
          <div className="w-48">
            <Field label="Table or label">
              <input
                className={input}
                value={table}
                onChange={(e) => setTable(e.target.value)}
                placeholder="e.g. T4"
              />
            </Field>
          </div>
          <button
            className={btn}
            disabled={open.isPending}
            onClick={() =>
              open.mutate(
                { _outlet: outlet.id, _table: table || null },
                { onSuccess: () => setTable("") },
              )
            }
          >
            Open session
          </button>
          <ErrorLine error={open.error} />
        </div>
      )}
      <div className={card}>
        {rows.data?.length === 0 ? (
          <Empty>No table sessions yet.</Empty>
        ) : (
          <Table head={["Table", "Opened", "Status", "Bill", ""]}>
            {rows.data?.map((s) => {
              const b = bills.data?.find((x) => x.session_id === s.id);
              return (
                <tr key={s.id}>
                  <td className={td}>{s.table_label ?? "Unlabelled"}</td>
                  <td className={td}>{new Date(s.opened_at).toLocaleString("en-KE")}</td>
                  <td className={td}>{s.status}</td>
                  <td className={td}>
                    {b ? `${formatMoney(Number(b.total_cents))} (${b.status})` : "No bill"}
                  </td>
                  <td className={td}>
                    <Link
                      to="/hospitality/sessions/$id"
                      params={{ id: s.id }}
                      className="font-medium text-emerald-800 underline"
                    >
                      Open
                    </Link>
                  </td>
                </tr>
              );
            })}
          </Table>
        )}
      </div>
    </div>
  );
}

function GuestList() {
  const { outlet } = useOutlet();
  const write = useWrite();
  const [f, setF] = useState({ name: "", phone: "" });
  const guests = useRows<{ id: string; full_name: string; phone: string | null }>(
    ["guests", outlet.org_id],
    (c) =>
      c.from("guests").select("id,full_name,phone").eq("org_id", outlet.org_id).order("full_name"),
  );
  return (
    <div className="space-y-4">
      <div className={`${card} flex flex-wrap items-end gap-3`}>
        <div className="w-56">
          <Field label="Name">
            <input
              className={input}
              value={f.name}
              onChange={(e) => setF({ ...f, name: e.target.value })}
            />
          </Field>
        </div>
        <div className="w-48">
          <Field label="Phone (optional)">
            <input
              className={input}
              value={f.phone}
              onChange={(e) => setF({ ...f, phone: e.target.value })}
            />
          </Field>
        </div>
        <button
          className={btn}
          disabled={!f.name.trim() || write.isPending}
          onClick={() =>
            write.mutate(
              (c) =>
                c.from("guests").insert({
                  org_id: outlet.org_id,
                  full_name: f.name.trim(),
                  phone: f.phone.trim() || null,
                }),
              { onSuccess: () => setF({ name: "", phone: "" }) },
            )
          }
        >
          Add guest
        </button>
        <ErrorLine error={write.error} />
      </div>
      <div className={card}>
        {guests.data?.length === 0 ? (
          <Empty>No guest profiles yet.</Empty>
        ) : (
          <Table head={["Name", "Phone", ""]}>
            {guests.data?.map((g) => (
              <tr key={g.id}>
                <td className={td}>{g.full_name}</td>
                <td className={td}>{g.phone ?? "—"}</td>
                <td className={td}>
                  <button
                    className={btnGhost}
                    onClick={() => write.mutate((c) => c.from("guests").delete().eq("id", g.id))}
                  >
                    Remove
                  </button>
                </td>
              </tr>
            ))}
          </Table>
        )}
      </div>
    </div>
  );
}

function Groups() {
  const { outlet } = useOutlet();
  const write = useWrite();
  const [name, setName] = useState("");
  const [pick, setPick] = useState<Record<string, string>>({});
  const groups = useRows<{ id: string; name: string }>(["groups", outlet.org_id], (c) =>
    c.from("guest_groups").select("id,name").eq("org_id", outlet.org_id).order("name"),
  );
  const members = useRows<{ group_id: string; guest_id: string }>(
    ["gmembers", outlet.org_id],
    (c) => c.from("guest_group_members").select("group_id,guest_id"),
  );
  const guests = useRows<{ id: string; full_name: string }>(["guests-min", outlet.org_id], (c) =>
    c.from("guests").select("id,full_name").eq("org_id", outlet.org_id).order("full_name"),
  );
  const nameOf = (id: string) => guests.data?.find((g) => g.id === id)?.full_name ?? "Guest";
  return (
    <div className="space-y-4">
      <div className={`${card} flex flex-wrap items-end gap-3`}>
        <div className="w-64">
          <Field label="New group">
            <input
              className={input}
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="e.g. Wanjiru wedding party"
            />
          </Field>
        </div>
        <button
          className={btn}
          disabled={!name.trim() || write.isPending}
          onClick={() =>
            write.mutate(
              (c) => c.from("guest_groups").insert({ org_id: outlet.org_id, name: name.trim() }),
              { onSuccess: () => setName("") },
            )
          }
        >
          Create group
        </button>
        <ErrorLine error={write.error} />
      </div>
      {groups.data?.length === 0 && <Empty>No groups yet.</Empty>}
      {groups.data?.map((g) => (
        <div key={g.id} className={card}>
          <h3 className="font-semibold">{g.name}</h3>
          <ul className="mt-2 flex flex-wrap gap-2 text-sm">
            {members.data
              ?.filter((m) => m.group_id === g.id)
              .map((m) => (
                <li key={m.guest_id} className="rounded-full bg-emerald-50 px-3 py-1">
                  {nameOf(m.guest_id)}
                  <button
                    aria-label="Remove from group"
                    className="ml-2 text-slate-500"
                    onClick={() =>
                      write.mutate((c) =>
                        c
                          .from("guest_group_members")
                          .delete()
                          .eq("group_id", g.id)
                          .eq("guest_id", m.guest_id),
                      )
                    }
                  >
                    ×
                  </button>
                </li>
              ))}
          </ul>
          <div className="mt-3 flex gap-2">
            <select
              className={`${input} max-w-xs`}
              value={pick[g.id] ?? ""}
              onChange={(e) => setPick({ ...pick, [g.id]: e.target.value })}
            >
              <option value="">Add a guest…</option>
              {guests.data?.map((x) => (
                <option key={x.id} value={x.id}>
                  {x.full_name}
                </option>
              ))}
            </select>
            <button
              className={btnGhost}
              disabled={!pick[g.id]}
              onClick={() =>
                write.mutate((c) =>
                  c.from("guest_group_members").insert({ group_id: g.id, guest_id: pick[g.id] }),
                )
              }
            >
              Add
            </button>
          </div>
        </div>
      ))}
    </div>
  );
}
