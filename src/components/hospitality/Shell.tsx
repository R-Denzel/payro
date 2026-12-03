import { Link, useNavigate } from "@tanstack/react-router";
import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import {
  BarChart3,
  BookOpen,
  Boxes,
  LayoutDashboard,
  LogOut,
  Settings,
  Users,
  Utensils,
} from "lucide-react";
import { useWorkspace, type Outlet, type Role } from "@/lib/hospitality";
import { getSupabase } from "@/lib/supabase";
import { btn, card, ErrorLine } from "./ui";
import { useRpc } from "@/lib/hospitality";

type Ctx = {
  outlet: Outlet;
  outlets: Outlet[];
  setOutletId: (id: string) => void;
  roles: Role[];
  can: (...r: Role[]) => boolean;
};
const OutletCtx = createContext<Ctx | null>(null);
export function useOutlet() {
  const c = useContext(OutletCtx);
  if (!c) throw new Error("useOutlet must be used inside the Hospitality shell");
  return c;
}

const nav = [
  ["Overview", "/hospitality", LayoutDashboard],
  ["Guests & bills", "/hospitality/guests", Users],
  ["Stock & purchasing", "/hospitality/stock", Boxes],
  ["Menu & costing", "/hospitality/menu", BookOpen],
  ["Reports", "/hospitality/reports", BarChart3],
  ["Settings", "/hospitality/settings", Settings],
] as const;

export function HospitalityShell({ children }: { children: ReactNode }) {
  const ws = useWorkspace();
  const navigate = useNavigate();
  const [selected, setSelected] = useState<string>(() =>
    typeof window === "undefined" ? "" : (localStorage.getItem("hosp.outlet") ?? ""),
  );
  const ctx = useMemo<Ctx | null>(() => {
    const d = ws.data;
    if (!d || d.outlets.length === 0) return null;
    const outlet = d.outlets.find((o) => o.id === selected) ?? d.outlets[0];
    const roles = d.memberships
      .filter(
        (m) => m.org_id === outlet.org_id && (m.outlet_id === null || m.outlet_id === outlet.id),
      )
      .map((m) => m.role);
    return {
      outlet,
      outlets: d.outlets,
      roles,
      setOutletId: setSelected,
      can: (...r) => r.some((x) => roles.includes(x)),
    };
  }, [ws.data, selected]);
  useEffect(() => {
    if (ctx) localStorage.setItem("hosp.outlet", ctx.outlet.id);
  }, [ctx]);

  async function logout() {
    await getSupabase()?.auth.signOut();
    navigate({ to: "/restaurant/login" });
  }

  return (
    <div className="min-h-dvh bg-[#f5f5f0] text-[#17251d] md:flex">
      <aside className="flex w-full flex-col bg-[#153d2c] px-4 py-5 text-white md:fixed md:inset-y-0 md:w-64 md:px-5">
        <Link to="/hospitality" className="flex items-center gap-3 px-2 text-lg font-bold">
          <span className="grid h-10 w-10 place-items-center rounded-xl bg-white/10">
            <Utensils size={19} />
          </span>
          <span>
            Payro <small className="block text-xs font-medium text-emerald-200">Hospitality</small>
          </span>
        </Link>
        {ctx && (
          <div className="mt-6 rounded-2xl bg-white/10 p-3">
            <label className="text-xs text-emerald-100/70" htmlFor="outlet-switch">
              Outlet
            </label>
            <select
              id="outlet-switch"
              value={ctx.outlet.id}
              onChange={(e) => ctx.setOutletId(e.target.value)}
              className="mt-1 w-full rounded-lg bg-[#0f2c20] px-2 py-1.5 text-sm text-white"
            >
              {ctx.outlets.map((o) => (
                <option key={o.id} value={o.id}>
                  {o.name}
                </option>
              ))}
            </select>
            <p className="mt-2 text-xs capitalize text-emerald-100/70">
              {ctx.roles.join(", ") || "no role"}
            </p>
          </div>
        )}
        <nav className="mt-6 grid grid-cols-3 gap-1 sm:grid-cols-6 md:grid-cols-1">
          {nav.map(([label, to, Icon]) => (
            <Link
              key={to}
              to={to}
              activeOptions={{ exact: to === "/hospitality" }}
              activeProps={{ className: "bg-white/15 text-white" }}
              className="flex items-center gap-3 rounded-xl px-3 py-2.5 text-sm font-medium text-white/75 hover:bg-white/10 hover:text-white"
            >
              <Icon size={17} />
              <span className="hidden md:inline">{label}</span>
              <span className="md:hidden">{label.split(" ")[0]}</span>
            </Link>
          ))}
        </nav>
        <button
          onClick={logout}
          className="mt-auto hidden items-center gap-3 rounded-xl px-3 py-3 text-sm text-white/70 hover:bg-white/10 md:flex"
        >
          <LogOut size={17} />
          Log out
        </button>
      </aside>
      <main className="min-w-0 flex-1 px-4 pb-10 pt-6 sm:px-7 md:ml-64 md:px-9 md:pt-9">
        {ws.isLoading && <p className="text-slate-500">Loading…</p>}
        {ws.error && <ErrorLine error={ws.error} />}
        {ws.data && !ctx && <CreateOrganisation />}
        {ctx && <OutletCtx.Provider value={ctx}>{children}</OutletCtx.Provider>}
      </main>
    </div>
  );
}

function CreateOrganisation() {
  const create = useRpc("create_organisation");
  const [name, setName] = useState("");
  return (
    <div className={`${card} max-w-lg space-y-3`}>
      <h1 className="text-2xl font-semibold">Set up your business</h1>
      <p className="text-sm text-slate-600">
        Create your organisation. It starts with one outlet named after it; you can add more outlets
        later. Choosing a subscription plan is a separate step in Settings.
      </p>
      <input
        className="w-full rounded-xl border border-slate-300 px-3 py-2 text-sm"
        placeholder="Business name"
        value={name}
        onChange={(e) => setName(e.target.value)}
      />
      <ErrorLine error={create.error} />
      <button
        className={btn}
        disabled={name.trim().length < 2 || create.isPending}
        onClick={() => create.mutate({ _name: name })}
      >
        Create
      </button>
    </div>
  );
}
