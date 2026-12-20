import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import { MobileFrame, TopBar } from "@/components/payro/Frame";
import { Avatar, EmptyState, ErrorNote, FieldError, Loading } from "@/components/payro/States";
import { Check, LogOut, Receipt, Settings2, Store, Trash2, UserPlus, X } from "lucide-react";
import {
  balancesByPerson,
  currentUserId,
  personName,
  summarizeBalances,
  useAddMember,
  useExpenses,
  useDeleteGroup,
  useGroup,
  useLeaveGroup,
  usePayments,
  useRemoveGroupMember,
  useRestaurantSessions,
  useUpdateGroup,
  type Group,
} from "@/lib/data";
import { formatMoney, relativeDay, timeOfDay } from "@/lib/money";
import { requireProfileComplete } from "@/lib/route-guards";

export const Route = createFileRoute("/groups/$id")({
  ssr: false,
  beforeLoad: requireProfileComplete,
  component: GroupDetail,
});

function GroupDetail() {
  const { id } = Route.useParams();
  const me = currentUserId();
  const group = useGroup(id);
  const expenses = useExpenses();
  const restaurantSessions = useRestaurantSessions();
  const payments = usePayments();
  const removeMember = useRemoveGroupMember();
  const [adding, setAdding] = useState(false);
  const [info, setInfo] = useState(false);

  if (group.isLoading) {
    return (
      <MobileFrame>
        <TopBar back="/groups" title="Group" />
        <Loading />
      </MobileFrame>
    );
  }
  if (group.error || !group.data) {
    return (
      <MobileFrame>
        <TopBar back="/groups" title="Group" />
        <div className="px-5">
          <ErrorNote error={group.error ?? new Error("Group not found")} />
        </div>
      </MobileFrame>
    );
  }

  const g = group.data;
  // A restaurant session: the restaurant adds the bills and is paid directly; it isn't a member.
  const restaurant = restaurantSessions.data?.get(id) ?? null;
  const staff = new Set(restaurant?.staff_user_ids ?? []);
  const iAmStaff = staff.has(me);
  const members = restaurant
    ? g.group_members.filter((m) => !staff.has(m.user_id))
    : g.group_members;
  const isAdmin = g.group_members.some((m) => m.user_id === me && m.role === "admin");
  const groupExpenses = (expenses.data ?? []).filter((e) => e.group_id === id);
  const { net } = summarizeBalances(groupExpenses, me);
  const currency = restaurant?.currency ?? groupExpenses[0]?.currency;
  const people = balancesByPerson(groupExpenses, me);
  const totalDue = groupExpenses.reduce(
    (s, e) => s + e.expense_participants.reduce((a, p) => a + p.amount_due_cents, 0),
    0,
  );
  const totalPaid = groupExpenses.reduce(
    (s, e) => s + e.expense_participants.reduce((a, p) => a + p.amount_paid_cents, 0),
    0,
  );
  const progress = totalDue === 0 ? 100 : Math.round((totalPaid / totalDue) * 100);
  const openBills = groupExpenses.filter((e) => e.status === "open");
  const groupExpenseIds = new Set(groupExpenses.map((e) => e.id));
  const nameOf = (userId: string | null) =>
    userId === me
      ? "You"
      : (personName(g.group_members.find((m) => m.user_id === userId)?.profiles) ?? "Someone");
  // Recent activity: bills added and payments made in this group, newest first.
  const activity = [
    ...groupExpenses.map((e) => ({
      key: `e:${e.id}`,
      at: e.created_at,
      text: `${staff.has(e.creator_id) ? restaurant!.restaurant_name : nameOf(e.creator_id)} added ${e.merchant}`,
      amount: formatMoney(e.total_cents, e.currency),
      expenseId: e.id,
    })),
    ...(payments.data ?? [])
      .filter((p) => p.status === "success" && groupExpenseIds.has(p.expense_id))
      .map((p) => ({
        key: `p:${p.id}`,
        at: p.created_at,
        text: `${nameOf(p.payer_id)} paid · ${p.expenses?.merchant ?? "bill"}`,
        amount: formatMoney(p.amount_cents, p.currency),
        expenseId: p.expense_id,
      })),
  ]
    .sort((a, b) => b.at.localeCompare(a.at))
    .slice(0, 8);

  return (
    <MobileFrame>
      <TopBar
        back="/groups"
        title={`${g.emoji} ${g.name}`}
        subtitle={
          restaurant
            ? `${restaurant.restaurant_name} · ${members.length} guest${members.length === 1 ? "" : "s"}`
            : `${members.length} member${members.length === 1 ? "" : "s"}`
        }
        right={
          restaurant ? undefined : (
            <button
              onClick={() => setInfo((v) => !v)}
              aria-label="Group info"
              aria-expanded={info}
              className="h-10 w-10 rounded-full bg-surface flex items-center justify-center text-navy"
            >
              {info ? <X className="h-4 w-4" /> : <Settings2 className="h-4 w-4" />}
            </button>
          )
        }
      />

      <div className="px-5 pb-4">
        {info && <GroupInfo group={g} isAdmin={isAdmin} onClose={() => setInfo(false)} />}
        {g.description && !info && (
          <p className="mb-3 text-sm text-muted-foreground">{g.description}</p>
        )}
        <div className="rounded-3xl payro-gradient-dark p-5 relative overflow-hidden">
          <div className="absolute -right-8 -top-8 h-32 w-32 rounded-full bg-primary/40 blur-3xl" />
          <p className="text-white/60 text-xs uppercase tracking-wider">Your balance</p>
          <p className="mt-1 text-white text-3xl font-bold">
            {net === 0
              ? "Settled"
              : `${net > 0 ? "+" : "-"} ${formatMoney(Math.abs(net), currency)}`}
          </p>
          <p className="text-white/70 text-sm mt-0.5">
            {net > 0
              ? "owed to you"
              : net < 0
                ? restaurant
                  ? `your share, payable to ${restaurant.restaurant_name}`
                  : "you owe"
                : "Nothing outstanding"}
          </p>

          <div className="mt-5">
            <div className="flex items-center justify-between text-white/80 text-xs mb-1.5">
              <span>Settlement progress</span>
              <span>{progress}%</span>
            </div>
            <div className="h-2 rounded-full bg-white/10 overflow-hidden">
              <div
                className="h-full rounded-full bg-emerald-400"
                style={{ width: `${progress}%` }}
              />
            </div>
          </div>

          {restaurant ? (
            !iAmStaff && (
              <div className="mt-5">
                <Link
                  to="/pay"
                  search={{ group: id }}
                  className="w-full h-11 rounded-xl bg-white text-navy font-semibold text-sm flex items-center justify-center"
                >
                  Settle up
                </Link>
                <p className="mt-2 flex items-center gap-1.5 text-[11px] text-white/70">
                  <Store className="h-3.5 w-3.5" />
                  {restaurant.restaurant_name} adds the bill. You pay your share to the restaurant.
                </p>
              </div>
            )
          ) : (
            <div className="mt-5 flex gap-2">
              <Link
                to="/pay"
                search={{ group: id }}
                className="flex-1 h-11 rounded-xl bg-white text-navy font-semibold text-sm flex items-center justify-center"
              >
                Settle up
              </Link>
              <Link
                to="/expense/new"
                search={{ group: id }}
                className="flex-1 h-11 rounded-xl bg-white/10 text-white font-semibold text-sm flex items-center justify-center border border-white/20"
              >
                Add expense
              </Link>
            </div>
          )}
        </div>

        {openBills.length > 0 && (
          <div className="mt-6">
            <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground mb-3">
              Open bills
            </p>
            <div className="-mx-5 flex gap-3 overflow-x-auto px-5 pb-1 snap-x">
              {openBills.map((e) => {
                const due = e.expense_participants.reduce((a, p) => a + p.amount_due_cents, 0);
                const paid = e.expense_participants.reduce((a, p) => a + p.amount_paid_cents, 0);
                const mine = e.expense_participants.find((p) => p.user_id === me);
                return (
                  <Link
                    key={e.id}
                    to="/expense/$id"
                    params={{ id: e.id }}
                    className="w-44 shrink-0 snap-start rounded-2xl border border-border bg-white p-3"
                  >
                    <p className="truncate text-sm font-semibold text-navy">{e.merchant}</p>
                    <p className="text-[11px] text-muted-foreground">
                      {staff.has(e.creator_id) ? restaurant!.restaurant_name : nameOf(e.creator_id)}
                    </p>
                    <p className="mt-2 text-lg font-bold text-navy">
                      {formatMoney(e.total_cents, e.currency)}
                    </p>
                    <div className="mt-2 flex -space-x-2">
                      {e.expense_participants.slice(0, 5).map((p) => (
                        <Avatar
                          key={p.id}
                          name={p.profiles?.full_name ?? p.guest_name ?? "?"}
                          seed={p.user_id ?? p.id}
                          className="h-6 w-6 text-[9px] ring-2 ring-white"
                        />
                      ))}
                    </div>
                    <div className="mt-2 h-1 overflow-hidden rounded-full bg-surface">
                      <div
                        className="h-full rounded-full bg-primary"
                        style={{ width: `${due ? Math.round((paid / due) * 100) : 100}%` }}
                      />
                    </div>
                    {mine && mine.user_id !== e.creator_id && (
                      <p className="mt-1.5 text-[11px] font-semibold text-primary">
                        Your share {formatMoney(mine.amount_due_cents, e.currency)}
                      </p>
                    )}
                  </Link>
                );
              })}
            </div>
          </div>
        )}

        {activity.length > 0 && (
          <div className="mt-6">
            <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground mb-3">
              Recent activity
            </p>
            <div className="rounded-2xl border border-border bg-white divide-y divide-border">
              {activity.map((a) => (
                <Link
                  key={a.key}
                  to="/expense/$id"
                  params={{ id: a.expenseId }}
                  className="flex items-center gap-3 px-3 py-2.5"
                >
                  <span
                    className={`h-2 w-2 shrink-0 rounded-full ${a.key.startsWith("p:") ? "bg-success" : "bg-primary"}`}
                  />
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm text-navy">{a.text}</p>
                    <p className="text-[11px] text-muted-foreground">
                      {relativeDay(a.at)} · {timeOfDay(a.at)}
                    </p>
                  </div>
                  <span className="text-sm font-semibold text-navy">{a.amount}</span>
                </Link>
              ))}
            </div>
          </div>
        )}

        {/* Members */}
        <div className="mt-6">
          <div className="flex items-center justify-between mb-3">
            <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
              {restaurant ? "Guests" : "Members"}
            </p>
            {isAdmin && !restaurant && (
              <button
                onClick={() => setAdding((v) => !v)}
                className="text-xs text-primary font-semibold flex items-center gap-1"
              >
                <UserPlus className="h-3.5 w-3.5" /> Add
              </button>
            )}
          </div>
          {adding && <AddMember groupId={id} onDone={() => setAdding(false)} />}
          <FieldError error={removeMember.error} />
          <div className="space-y-2">
            {members.length === 0 && (
              <p className="text-xs text-muted-foreground">No guests have joined yet.</p>
            )}
            {members.map((m) => {
              const name = m.user_id === me ? "You" : (personName(m.profiles) ?? "Member");
              const bal = people.find((p) => p.key === m.user_id)?.net ?? 0;
              return (
                <div
                  key={m.user_id}
                  className="flex items-center gap-3 py-2.5 px-3 rounded-2xl bg-surface"
                >
                  <Avatar name={name} seed={m.user_id} />
                  <div className="flex-1">
                    <p className="text-sm font-semibold text-navy">{name}</p>
                    <p className="text-xs text-muted-foreground">
                      {restaurant ? "Guest" : m.role === "admin" ? "Admin" : "Member"}
                      {m.user_id !== me &&
                        !restaurant &&
                        (bal > 0 ? " · owes you" : bal < 0 ? " · you owe" : " · settled")}
                    </p>
                  </div>
                  {isAdmin && !restaurant && m.user_id !== me && bal === 0 && (
                    <button
                      onClick={() => removeMember.mutate({ groupId: id, userId: m.user_id })}
                      disabled={removeMember.isPending}
                      aria-label={`Remove ${name}`}
                      className="h-8 w-8 rounded-full flex items-center justify-center text-muted-foreground disabled:opacity-50"
                    >
                      <X className="h-4 w-4" />
                    </button>
                  )}
                  {m.user_id !== me && !restaurant && bal !== 0 && (
                    <span
                      className={`text-sm font-bold ${bal > 0 ? "text-success" : "text-destructive"}`}
                    >
                      {bal > 0 ? "+" : "-"}
                      {formatMoney(Math.abs(bal), currency)}
                    </span>
                  )}
                </div>
              );
            })}
          </div>
        </div>

        {/* Timeline */}
        <div className="mt-6">
          <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground mb-3">
            All bills
          </p>
          {groupExpenses.length === 0 ? (
            <EmptyState
              icon={<Receipt className="h-6 w-6" />}
              title={restaurant ? "No bill yet" : "No expenses in this group"}
              body={
                restaurant
                  ? `${restaurant.restaurant_name} will add the bill here.`
                  : "Add one manually or scan a receipt."
              }
            />
          ) : (
            <div className="relative pl-6">
              <div className="absolute left-[9px] top-2 bottom-2 w-px bg-border" />
              {groupExpenses.map((e) => {
                const settled = e.status === "settled";
                const payer = staff.has(e.creator_id)
                  ? restaurant!.restaurant_name
                  : e.creator_id === me
                    ? "You"
                    : (personName(e.creator) ?? "Someone");
                const myShare = e.expense_participants.find((p) => p.user_id === me);
                return (
                  <Link
                    key={e.id}
                    to="/expense/$id"
                    params={{ id: e.id }}
                    className="relative pb-4 block"
                  >
                    <div
                      className={`absolute -left-6 top-1 h-4 w-4 rounded-full ring-4 ring-background ${settled ? "bg-success" : "bg-primary"}`}
                    >
                      {settled && <Check className="h-3 w-3 text-white m-0.5" strokeWidth={3} />}
                    </div>
                    <div className="rounded-2xl bg-white border border-border p-3">
                      <div className="flex justify-between items-start">
                        <div>
                          <p className="text-sm font-semibold text-navy">{e.merchant}</p>
                          <p className="text-xs text-muted-foreground">
                            {restaurant
                              ? `Bill from ${payer} · ${formatMoney(e.total_cents, e.currency)}`
                              : `${payer} paid · ${formatMoney(e.total_cents, e.currency)}`}
                          </p>
                        </div>
                        <span className="text-[10px] font-semibold text-muted-foreground">
                          {relativeDay(e.created_at)}
                        </span>
                      </div>
                      <p className="mt-1.5 text-[11px] text-primary font-medium">
                        {settled
                          ? "Settled"
                          : `Split ${e.expense_participants.length} ways · ${e.split_mode === "items" ? "by item" : e.split_mode}${
                              restaurant && myShare
                                ? ` · your share ${formatMoney(myShare.amount_due_cents, e.currency)}`
                                : ""
                            }`}
                      </p>
                    </div>
                  </Link>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </MobileFrame>
  );
}

function AddMember({ groupId, onDone }: { groupId: string; onDone: () => void }) {
  const [phone, setPhone] = useState("");
  const add = useAddMember();
  const submit = () =>
    add.mutate(
      { groupId, phone },
      {
        onSuccess: () => {
          setPhone("");
          onDone();
        },
      },
    );
  return (
    <div className="mb-3 rounded-2xl border border-primary/30 bg-white p-3">
      <p className="text-xs text-muted-foreground">
        Enter the phone number they signed up to Payro with.
      </p>
      <div className="mt-2 flex gap-2">
        <div className="flex-1 flex items-center rounded-xl border border-border bg-surface h-11 px-3 gap-2">
          <span className="text-sm font-semibold text-muted-foreground">+254</span>
          <input
            autoFocus
            value={phone}
            onChange={(e) => setPhone(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && submit()}
            inputMode="tel"
            placeholder="712 345 678"
            className="flex-1 bg-transparent outline-none text-sm font-medium"
          />
        </div>
        <button
          onClick={submit}
          disabled={!phone.trim() || add.isPending}
          className="h-11 px-4 rounded-xl payro-gradient text-white text-sm font-semibold disabled:opacity-60"
        >
          {add.isPending ? "…" : "Add"}
        </button>
      </div>
      <FieldError error={add.error} />
    </div>
  );
}

const EMOJIS = ["👥", "🏖️", "🏠", "🍽️", "🎉", "✈️", "⚽", "💼", "🎓", "🛒"];

function GroupInfo({
  group,
  isAdmin,
  onClose,
}: {
  group: Group;
  isAdmin: boolean;
  onClose: () => void;
}) {
  const nav = useNavigate();
  const update = useUpdateGroup();
  const leave = useLeaveGroup();
  const del = useDeleteGroup();
  const [name, setName] = useState(group.name);
  const [emoji, setEmoji] = useState(group.emoji);
  const [description, setDescription] = useState(group.description ?? "");
  const [confirm, setConfirm] = useState<"leave" | "delete" | null>(null);
  const changed =
    name !== group.name || emoji !== group.emoji || description !== (group.description ?? "");

  return (
    <div className="mb-4 rounded-3xl border border-border bg-white p-4">
      <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
        Group info
      </p>
      {isAdmin ? (
        <>
          <div className="mt-3 flex flex-wrap gap-1.5">
            {EMOJIS.map((x) => (
              <button
                key={x}
                onClick={() => setEmoji(x)}
                aria-label={`Use ${x}`}
                className={`h-9 w-9 rounded-xl text-lg ${emoji === x ? "bg-accent ring-2 ring-primary" : "bg-surface"}`}
              >
                {x}
              </button>
            ))}
          </div>
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            aria-label="Group name"
            className="mt-3 h-11 w-full rounded-xl border border-border bg-surface px-3 text-sm font-semibold text-navy outline-none focus:border-primary"
          />
          <textarea
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder="What is this group for? (optional)"
            aria-label="Group description"
            rows={2}
            className="mt-2 w-full rounded-xl border border-border bg-surface px-3 py-2 text-sm text-navy outline-none focus:border-primary"
          />
          <button
            onClick={() =>
              update.mutate({ groupId: group.id, name, emoji, description }, { onSuccess: onClose })
            }
            disabled={!changed || !name.trim() || update.isPending}
            className="mt-2 h-10 w-full rounded-xl payro-gradient text-sm font-semibold text-white disabled:opacity-50"
          >
            {update.isPending ? "Saving…" : "Save"}
          </button>
          <FieldError error={update.error} />
        </>
      ) : (
        <p className="mt-2 text-sm text-navy">{group.description || "No description yet."}</p>
      )}

      <div className="mt-4 space-y-2 border-t border-border pt-3">
        {confirm ? (
          <>
            <p className="text-sm font-semibold text-navy">
              {confirm === "leave" ? "Leave this group?" : "Delete this group for everyone?"}
            </p>
            <p className="text-xs text-muted-foreground">
              {confirm === "leave"
                ? "You can only leave once you have nothing left to pay or collect here."
                : "Only possible when no bill is still open. Settled bills stay visible to the people on them."}
            </p>
            <div className="flex gap-2">
              <button
                onClick={() => setConfirm(null)}
                className="h-10 flex-1 rounded-xl border border-border text-sm font-semibold text-navy"
              >
                Cancel
              </button>
              <button
                onClick={() =>
                  (confirm === "leave" ? leave : del).mutate(group.id, {
                    onSuccess: () => nav({ to: "/groups" }),
                  })
                }
                disabled={leave.isPending || del.isPending}
                className="h-10 flex-1 rounded-xl bg-destructive text-sm font-semibold text-white disabled:opacity-60"
              >
                {confirm === "leave" ? "Leave" : "Delete"}
              </button>
            </div>
            <FieldError error={leave.error ?? del.error} />
          </>
        ) : (
          <>
            <button
              onClick={() => setConfirm("leave")}
              className="flex w-full items-center gap-2 text-sm font-semibold text-navy"
            >
              <LogOut className="h-4 w-4" /> Leave group
            </button>
            {isAdmin && (
              <button
                onClick={() => setConfirm("delete")}
                className="flex w-full items-center gap-2 text-sm font-semibold text-destructive"
              >
                <Trash2 className="h-4 w-4" /> Delete group
              </button>
            )}
          </>
        )}
      </div>
    </div>
  );
}
