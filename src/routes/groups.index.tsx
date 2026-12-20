import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import { MobileFrame, TopBar } from "@/components/payro/Frame";
import { Avatar, EmptyState, ErrorNote, FieldError, Loading } from "@/components/payro/States";
import { Plus, Search, UserPlus, Users, X } from "lucide-react";
import {
  balancesByPerson,
  currentUserId,
  personName,
  summarizeBalances,
  useAddFriend,
  useCreateGroup,
  useExpenses,
  useFriends,
  useGroups,
  useRemoveFriend,
  useRestaurantSessions,
} from "@/lib/data";
import { getStoredSession } from "@/lib/auth-store";
import { formatMoney } from "@/lib/money";
import { requireProfileComplete } from "@/lib/route-guards";

export const Route = createFileRoute("/groups/")({
  ssr: false,
  beforeLoad: requireProfileComplete,
  validateSearch: (search: Record<string, unknown>): { tab?: "friends" } => ({
    tab: search.tab === "friends" ? "friends" : undefined,
  }),
  component: Groups,
});

const EMOJIS = ["👥", "🏡", "🚗", "🍔", "❤️", "💪", "✈️", "🎉", "💼", "⚽"];

function Groups() {
  const me = currentUserId();
  const groups = useGroups();
  const expenses = useExpenses();
  const sessions = useRestaurantSessions();
  const tab = Route.useSearch().tab ?? "groups";
  const nav = useNavigate();
  const [creating, setCreating] = useState(false);
  const [query, setQuery] = useState("");
  const totals = summarizeBalances(expenses.data ?? [], me);
  const currency = getStoredSession()?.currency ?? "KES";
  const q = query.trim().toLowerCase();
  const shownGroups = (groups.data ?? []).filter((g) => !q || g.name.toLowerCase().includes(q));

  return (
    <MobileFrame>
      <TopBar
        title={tab === "friends" ? "Friends" : "Groups"}
        subtitle={tab === "groups" && groups.data ? `${groups.data.length} groups` : undefined}
        right={
          tab === "friends" ? undefined : (
            <button
              onClick={() => setCreating(true)}
              className="h-10 px-3 rounded-full bg-surface border border-black/5 flex items-center gap-1 text-sm font-semibold text-primary"
            >
              <Plus className="h-4 w-4" /> New
            </button>
          )
        }
      />

      <div className="px-5 pb-4">
        <div className="grid grid-cols-2 gap-3 mb-4">
          <div className="rounded-2xl border border-border p-3 bg-emerald-50/50">
            <p className="text-xs text-muted-foreground">Total owed to you</p>
            <p className="mt-1 text-lg font-bold text-success">
              {formatMoney(totals.owedToMe, currency)}
            </p>
          </div>
          <div className="rounded-2xl border border-border p-3 bg-amber-50/50">
            <p className="text-xs text-muted-foreground">Total you owe</p>
            <p className="mt-1 text-lg font-bold text-navy">{formatMoney(totals.iOwe, currency)}</p>
          </div>
        </div>

        <div role="tablist" className="mb-3 grid grid-cols-2 gap-1 rounded-2xl bg-surface p-1">
          {(
            [
              ["groups", "Groups"],
              ["friends", "Friends"],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              role="tab"
              aria-selected={tab === key}
              onClick={() =>
                nav({
                  to: "/groups",
                  search: key === "friends" ? { tab: "friends" } : {},
                  replace: true,
                })
              }
              className={`h-10 rounded-xl text-sm font-semibold transition ${tab === key ? "bg-white text-primary shadow-sm" : "text-muted-foreground"}`}
            >
              {label}
            </button>
          ))}
        </div>
        <label className="mb-4 flex h-11 items-center gap-2 rounded-xl border border-border bg-white px-3">
          <Search className="h-4 w-4 text-muted-foreground" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={tab === "friends" ? "Search friends" : "Search groups"}
            className="flex-1 bg-transparent text-sm outline-none"
          />
        </label>

        {tab === "friends" ? (
          <FriendsList query={q} />
        ) : (
          <>
            {creating && <CreateGroup onClose={() => setCreating(false)} />}

            {groups.isLoading ? (
              <Loading />
            ) : groups.error ? (
              <ErrorNote error={groups.error} onRetry={() => groups.refetch()} />
            ) : groups.data!.length === 0 && !creating ? (
              <EmptyState
                icon={<Users className="h-6 w-6" />}
                title="No groups yet"
                body="Create a group for your flatmates, trips or regular lunch crew."
                action={
                  <button
                    onClick={() => setCreating(true)}
                    className="h-11 px-5 rounded-xl payro-gradient text-white text-sm font-semibold"
                  >
                    Create a group
                  </button>
                }
              />
            ) : (
              <div>
                <div className="grid grid-cols-2 gap-3">
                  {shownGroups.map((g) => {
                    const groupExpenses = (expenses.data ?? []).filter((e) => e.group_id === g.id);
                    const { net } = summarizeBalances(groupExpenses, me);
                    const session = sessions.data?.get(g.id);
                    const people = session
                      ? g.group_members.filter((m) => !session.staff_user_ids.includes(m.user_id))
                      : g.group_members;
                    const cur = session?.currency ?? groupExpenses[0]?.currency ?? currency;
                    return (
                      <Link
                        to="/groups/$id"
                        params={{ id: g.id }}
                        key={g.id}
                        className="flex flex-col rounded-2xl border border-black/5 p-3.5 bg-gradient-to-br from-emerald-50 to-white active:scale-[0.99] transition"
                      >
                        <div className="flex items-start justify-between">
                          <div className="h-11 w-11 rounded-2xl bg-white shadow-soft flex items-center justify-center text-xl">
                            {session ? "🍽️" : g.emoji}
                          </div>
                          <div className="flex -space-x-2">
                            {people.slice(0, 3).map((m) => (
                              <Avatar
                                key={m.user_id}
                                name={personName(m.profiles) ?? "?"}
                                seed={m.user_id}
                                className="h-6 w-6 text-[9px] ring-2 ring-white"
                              />
                            ))}
                            {people.length > 3 && (
                              <div className="h-6 w-6 rounded-full ring-2 ring-white bg-white text-navy text-[9px] font-bold flex items-center justify-center">
                                +{people.length - 3}
                              </div>
                            )}
                          </div>
                        </div>
                        <p className="mt-3 truncate text-sm font-semibold text-navy">{g.name}</p>
                        <p className="truncate text-[11px] text-muted-foreground">
                          {session
                            ? session.restaurant_name
                            : `${people.length} member${people.length === 1 ? "" : "s"}`}
                        </p>
                        <p
                          className={`mt-2 text-sm font-bold ${net > 0 ? "text-success" : net < 0 ? "text-destructive" : "text-muted-foreground"}`}
                        >
                          {net === 0
                            ? "Settled"
                            : `${net > 0 ? "+" : "-"}${formatMoney(Math.abs(net), cur)}`}
                        </p>
                      </Link>
                    );
                  })}
                </div>
                {/* People you have open balances with outside groups */}
                <PeopleOutsideGroups />
              </div>
            )}
          </>
        )}
      </div>
    </MobileFrame>
  );
}

function PeopleOutsideGroups() {
  const me = currentUserId();
  const expenses = useExpenses();
  const rows = balancesByPerson(
    (expenses.data ?? []).filter((e) => !e.group_id),
    me,
  ).filter((r) => r.net !== 0);
  if (rows.length === 0) return null;
  return (
    <div className="pt-3">
      <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground mb-2">
        Outside groups
      </p>
      <div className="rounded-2xl bg-white border border-border divide-y divide-border">
        {rows.map((r) => (
          <div key={r.key} className="flex items-center gap-3 p-3">
            <Avatar name={r.name} seed={r.key} className="h-9 w-9 text-xs" />
            <p className="flex-1 text-sm font-semibold text-navy">{r.name}</p>
            <span
              className={`text-sm font-bold ${r.net > 0 ? "text-success" : "text-destructive"}`}
            >
              {r.net > 0 ? "+" : "-"}
              {formatMoney(Math.abs(r.net), getStoredSession()?.currency ?? "KES")}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}

function CreateGroup({ onClose }: { onClose: () => void }) {
  const [name, setName] = useState("");
  const [emoji, setEmoji] = useState(EMOJIS[0]);
  const create = useCreateGroup();
  const nav = useNavigate();

  const submit = () => {
    if (!name.trim()) return;
    create.mutate(
      { name, emoji },
      { onSuccess: (g) => nav({ to: "/groups/$id", params: { id: g.id } }) },
    );
  };

  return (
    <div className="mb-4 rounded-2xl border border-primary/30 bg-white p-4">
      <div className="flex items-center justify-between">
        <p className="text-sm font-semibold text-navy">New group</p>
        <button onClick={onClose} aria-label="Close">
          <X className="h-4 w-4 text-muted-foreground" />
        </button>
      </div>
      <input
        autoFocus
        value={name}
        onChange={(e) => setName(e.target.value)}
        onKeyDown={(e) => e.key === "Enter" && submit()}
        maxLength={80}
        placeholder="e.g. Nairobi Flat"
        className="mt-3 w-full h-12 rounded-xl border border-border bg-surface px-3 text-sm font-medium outline-none focus:border-primary"
      />
      <div className="mt-3 flex flex-wrap gap-2">
        {EMOJIS.map((e) => (
          <button
            key={e}
            onClick={() => setEmoji(e)}
            className={`h-9 w-9 rounded-xl text-lg border ${emoji === e ? "border-primary bg-accent" : "border-border"}`}
          >
            {e}
          </button>
        ))}
      </div>
      <FieldError error={create.error} />
      <button
        onClick={submit}
        disabled={!name.trim() || create.isPending}
        className="mt-4 w-full h-11 rounded-xl payro-gradient text-white text-sm font-semibold disabled:opacity-60"
      >
        {create.isPending ? "Creating…" : "Create group"}
      </button>
    </div>
  );
}

function FriendsList({ query }: { query: string }) {
  const friends = useFriends();
  const add = useAddFriend();
  const remove = useRemoveFriend();
  const [phone, setPhone] = useState("");
  const currency = getStoredSession()?.currency ?? "KES";
  const rows = friends.data.filter(
    (f) => !query || f.name.toLowerCase().includes(query) || (f.phone ?? "").includes(query),
  );
  const submit = () => phone.trim() && add.mutate(phone, { onSuccess: () => setPhone("") });

  return (
    <div>
      <div className="rounded-2xl border border-primary/30 bg-white p-3">
        <p className="text-xs text-muted-foreground">
          Add a friend by the phone number they use on Payro (Kenya or Uganda).
        </p>
        <div className="mt-2 flex gap-2">
          <input
            value={phone}
            onChange={(e) => setPhone(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && submit()}
            inputMode="tel"
            placeholder="0712 345 678 or +256 772 123 456"
            className="h-11 min-w-0 flex-1 rounded-xl border border-border bg-surface px-3 text-sm outline-none focus:border-primary"
          />
          <button
            onClick={submit}
            disabled={!phone.trim() || add.isPending}
            aria-label="Add friend"
            className="flex h-11 w-11 items-center justify-center rounded-xl payro-gradient text-white disabled:opacity-60"
          >
            <UserPlus className="h-4 w-4" />
          </button>
        </div>
        <FieldError error={add.error} />
      </div>

      {friends.isLoading ? (
        <Loading />
      ) : rows.length === 0 ? (
        <p className="mt-6 text-center text-sm text-muted-foreground">
          {query ? "No friends match." : "People you add or split bills with show up here."}
        </p>
      ) : (
        <div className="mt-4 rounded-2xl border border-border bg-white divide-y divide-border">
          {rows.map((f) => (
            <div key={f.id} className="flex items-center gap-3 p-3">
              <Avatar name={f.name} seed={f.id} className="h-10 w-10 text-xs" />
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-semibold text-navy">{f.name}</p>
                <p className="text-[11px] text-muted-foreground">
                  {f.net > 0
                    ? `owes you ${formatMoney(f.net, currency)}`
                    : f.net < 0
                      ? `you owe ${formatMoney(-f.net, currency)}`
                      : f.phone
                        ? `+${f.phone}`
                        : "settled"}
                </p>
              </div>
              <Link
                to="/expense/new"
                search={{ friend: f.id }}
                className="h-8 rounded-lg bg-accent px-3 text-[11px] font-semibold text-primary flex items-center"
              >
                Split a bill
              </Link>
              {f.added && (
                <button
                  onClick={() => remove.mutate(f.id)}
                  disabled={remove.isPending}
                  aria-label={`Remove ${f.name} from friends`}
                  className="h-8 w-8 rounded-full flex items-center justify-center text-muted-foreground"
                >
                  <X className="h-4 w-4" />
                </button>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
