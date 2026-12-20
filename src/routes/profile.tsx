import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import { MobileFrame, TopBar } from "@/components/payro/Frame";
import { Avatar, FieldError } from "@/components/payro/States";
import { useQueryClient } from "@tanstack/react-query";
import {
  BarChart3,
  Bell,
  ChevronRight,
  FileText,
  Globe,
  LogOut,
  Pencil,
  QrCode,
  Scale,
  Shield,
  Trash2,
  Users,
} from "lucide-react";
import {
  currentUserId,
  useExpenses,
  useGroups,
  usePayments,
  useProfile,
  useUpdateProfile,
  useDeleteAccount,
} from "@/lib/data";
import { requireProfileComplete } from "@/lib/route-guards";
import { signOut } from "@/lib/supabase-auth";

export const Route = createFileRoute("/profile")({
  ssr: false,
  beforeLoad: requireProfileComplete,
  component: Profile,
});

function formatPhone(digits: string | null | undefined) {
  if (!digits) return "";
  return `+${digits.replace(/^(\d{3})(\d{3})(\d{3})(\d{3})$/, "$1 $2 $3 $4")}`;
}

function Profile() {
  const me = currentUserId();
  const profile = useProfile();
  const groups = useGroups();
  const expenses = useExpenses();
  const payments = usePayments();
  const update = useUpdateProfile();
  const qc = useQueryClient();
  const nav = useNavigate();
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState("");

  const p = profile.data;
  const items = [
    [
      { icon: Bell, label: "Notifications", to: "/notifications" },
      { icon: Scale, label: "Balances", to: "/wallet" },
      { icon: BarChart3, label: "Spending insights", to: "/analytics" },
      { icon: QrCode, label: "My QR code", to: "/qr" },
      { icon: Users, label: "Friends", to: "/groups", search: { tab: "friends" as const } },
    ],
    [
      { icon: Shield, label: "Privacy policy", to: "/privacy" },
      { icon: FileText, label: "Terms of use", to: "/terms" },
    ],
  ];

  const logout = async () => {
    await signOut();
    qc.clear();
    nav({ to: "/auth" });
  };

  return (
    <MobileFrame>
      <TopBar title="Profile" />

      <div className="px-5 pb-4">
        <div className="rounded-3xl payro-gradient-dark p-5 relative overflow-hidden">
          <div className="absolute -right-6 -top-6 h-32 w-32 rounded-full bg-primary/40 blur-3xl" />
          <div className="flex items-center gap-4">
            <Avatar
              name={p?.full_name ?? ""}
              seed={me}
              className="h-16 w-16 text-xl rounded-2xl ring-4 ring-white/10"
            />
            <div className="flex-1 min-w-0">
              {editing ? (
                <div className="flex gap-2">
                  <input
                    autoFocus
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    className="flex-1 min-w-0 h-9 rounded-lg bg-white/10 border border-white/20 px-2 text-white text-sm outline-none"
                  />
                  <button
                    onClick={() =>
                      update.mutate({ full_name: name }, { onSuccess: () => setEditing(false) })
                    }
                    disabled={name.trim().length < 2 || update.isPending}
                    className="h-9 px-3 rounded-lg bg-white text-navy text-xs font-semibold disabled:opacity-60"
                  >
                    Save
                  </button>
                </div>
              ) : (
                <button
                  onClick={() => {
                    setName(p?.full_name ?? "");
                    setEditing(true);
                  }}
                  className="flex items-center gap-2 text-white text-lg font-bold"
                >
                  {p?.full_name || "…"}
                  <Pencil className="h-3.5 w-3.5 text-white/60" />
                </button>
              )}
              <p className="text-white/70 text-xs">{formatPhone(p?.phone)}</p>
              <div className="mt-1 inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full bg-emerald-500/20 border border-emerald-400/30">
                <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" />
                <span className="text-emerald-300 text-[10px] font-semibold">PHONE VERIFIED</span>
              </div>
            </div>
          </div>
          <div className="mt-5 grid grid-cols-3 gap-2 text-center">
            <div>
              <p className="text-white text-lg font-bold">{expenses.data?.length ?? "–"}</p>
              <p className="text-white/60 text-[10px] uppercase">Expenses</p>
            </div>
            <div>
              <p className="text-white text-lg font-bold">{groups.data?.length ?? "–"}</p>
              <p className="text-white/60 text-[10px] uppercase">Groups</p>
            </div>
            <div>
              <p className="text-white text-lg font-bold">{payments.data?.length ?? "–"}</p>
              <p className="text-white/60 text-[10px] uppercase">Payments</p>
            </div>
          </div>
        </div>
        <FieldError error={update.error} />

        {items.map((section, si) => (
          <div
            key={si}
            className="mt-4 rounded-2xl bg-white border border-border divide-y divide-border overflow-hidden"
          >
            {section.map((it, i) => (
              <Link
                to={it.to}
                search={"search" in it ? it.search : undefined}
                key={i}
                className="flex items-center gap-3 p-4 active:bg-surface"
              >
                <div className="h-9 w-9 rounded-xl flex items-center justify-center bg-surface text-navy">
                  <it.icon className="h-4.5 w-4.5" />
                </div>
                <div className="flex-1">
                  <p className="text-sm font-semibold text-navy">{it.label}</p>
                </div>
                <ChevronRight className="h-4 w-4 text-muted-foreground" />
              </Link>
            ))}
          </div>
        ))}

        <div className="mt-4 rounded-2xl bg-white border border-border p-4 flex items-center gap-3">
          <div className="h-9 w-9 rounded-xl flex items-center justify-center bg-surface text-navy">
            <Globe className="h-4.5 w-4.5" />
          </div>
          <label htmlFor="profile-currency" className="flex-1">
            <p className="text-sm font-semibold text-navy">Country & currency</p>
            <p className="text-xs text-muted-foreground">Used for new expenses and requests</p>
          </label>
          <select
            id="profile-currency"
            value={p?.currency === "UGX" ? "UGX" : "KES"}
            disabled={!p || update.isPending}
            onChange={(e) => {
              const currency = e.target.value;
              update.mutate({ currency, country: currency === "UGX" ? "UG" : "KE" });
            }}
            className="h-9 rounded-lg border border-border bg-white px-2 text-sm text-navy"
          >
            <option value="KES">Kenya · KES</option>
            <option value="UGX">Uganda · UGX</option>
          </select>
        </div>

        <button
          onClick={logout}
          className="mt-4 w-full flex items-center gap-3 p-4 rounded-2xl bg-white border border-border"
        >
          <div className="h-9 w-9 rounded-xl flex items-center justify-center bg-red-50 text-destructive">
            <LogOut className="h-4.5 w-4.5" />
          </div>
          <p className="flex-1 text-left text-sm font-semibold text-destructive">Sign out</p>
        </button>

        <DeleteAccount />

        <p className="mt-6 mb-2 text-center text-xs text-muted-foreground">
          Payro v1.0 · Made with 💚 for Africa
        </p>
      </div>
    </MobileFrame>
  );
}

function DeleteAccount() {
  const del = useDeleteAccount();
  const qc = useQueryClient();
  const nav = useNavigate();
  const [open, setOpen] = useState(false);
  const [typed, setTyped] = useState("");
  return (
    <div className="mt-4 rounded-2xl border border-border bg-white p-4">
      {open ? (
        <>
          <p className="text-sm font-semibold text-navy">Delete your Payro account?</p>
          <p className="mt-1 text-xs leading-5 text-muted-foreground">
            Your name, phone number, friends and notifications are removed and you can't sign in
            again. Bills other people rely on keep an entry named "Deleted user". You need to settle
            all open bills first. This can't be undone.
          </p>
          <input
            value={typed}
            onChange={(e) => setTyped(e.target.value)}
            placeholder="Type DELETE to confirm"
            aria-label="Type DELETE to confirm"
            className="mt-3 h-11 w-full rounded-xl border border-border bg-surface px-3 text-sm outline-none focus:border-destructive"
          />
          <div className="mt-3 flex gap-2">
            <button
              onClick={() => {
                setOpen(false);
                setTyped("");
              }}
              className="h-10 flex-1 rounded-xl border border-border text-sm font-semibold text-navy"
            >
              Cancel
            </button>
            <button
              disabled={typed !== "DELETE" || del.isPending}
              onClick={() =>
                del.mutate(undefined, {
                  onSuccess: async () => {
                    await signOut();
                    qc.clear();
                    nav({ to: "/auth" });
                  },
                })
              }
              className="h-10 flex-1 rounded-xl bg-destructive text-sm font-semibold text-white disabled:opacity-50"
            >
              {del.isPending ? "Deleting…" : "Delete account"}
            </button>
          </div>
          <FieldError error={del.error} />
        </>
      ) : (
        <button onClick={() => setOpen(true)} className="flex w-full items-center gap-3 text-left">
          <div className="h-9 w-9 rounded-xl flex items-center justify-center bg-red-50 text-destructive">
            <Trash2 className="h-4.5 w-4.5" />
          </div>
          <p className="flex-1 text-sm font-semibold text-destructive">Delete account</p>
        </button>
      )}
    </div>
  );
}
