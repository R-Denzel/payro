import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { getStoredSession, persistSession } from "./auth-store";
import { getSupabase } from "./supabase";
import { uid } from "./utils";

// ---------------------------------------------------------------------------
// Types (mirror supabase/migrations)
// ---------------------------------------------------------------------------
export type Profile = {
  id: string;
  full_name: string;
  phone: string | null;
  mpesa_number: string | null;
  avatar_url: string | null;
  country: string;
  currency: string;
};

export type ProfileLite = Pick<Profile, "id" | "full_name" | "phone">;

export type GroupMember = {
  user_id: string;
  role: "admin" | "member";
  profiles: ProfileLite | null;
};

export type Group = {
  id: string;
  name: string;
  emoji: string;
  description?: string | null;
  created_by: string;
  created_at: string;
  group_members: GroupMember[];
};

export type Participant = {
  id: string;
  expense_id: string;
  user_id: string | null;
  guest_name: string | null;
  guest_phone: string | null;
  share_weight: number;
  amount_due_cents: number;
  amount_paid_cents: number;
  status: "pending" | "reminded" | "paid";
  profiles: ProfileLite | null;
};

export type ExpenseItem = {
  id: string;
  name: string;
  price_cents: number;
  qty: number;
  item_claims: { participant_id: string }[];
};

export type Expense = {
  id: string;
  group_id: string | null;
  restaurant_id: string | null;
  creator_id: string;
  merchant: string;
  category: string;
  currency: string;
  subtotal_cents: number;
  service_cents: number;
  tax_cents: number;
  total_cents: number;
  split_mode: "items" | "equal" | "custom";
  status: "draft" | "open" | "settled";
  receipt_url: string | null;
  created_at: string;
  creator: ProfileLite | null;
  groups: { id: string; name: string; emoji: string } | null;
  expense_participants: Participant[];
};

export type ExpenseDetail = Expense & { expense_items: ExpenseItem[] };

export type ExpenseSplitInviteItem = {
  id: string;
  name: string;
  qty: number;
  price_cents: number;
  claim_count: number;
  claimed_by_me: boolean;
};

export type ExpenseSplitInvite = {
  merchant: string;
  currency: string;
  total_cents: number;
  expires_at: string;
  participant_name: string | null;
  amount_due_cents: number | null;
  items: ExpenseSplitInviteItem[];
};

export type Payment = {
  id: string;
  expense_id: string;
  participant_id: string | null;
  payer_id: string | null;
  amount_cents: number;
  currency: string;
  /** "online" until Pesapal says how the guest paid. */
  provider: "mpesa" | "airtel" | "mtn" | "card" | "online" | "cash";
  provider_ref: string | null;
  note?: string | null;
  status: string;
  created_at: string;
  expenses: { merchant: string; creator_id: string } | null;
};

export type Notification = {
  id: string;
  kind: string;
  title: string;
  body: string | null;
  data: Record<string, string>;
  read_at: string | null;
  created_at: string;
};

export type PaymentProvider = Payment["provider"];

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function db() {
  const supabase = getSupabase();
  if (!supabase) {
    throw new Error(
      "Supabase is not configured. Set VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY.",
    );
  }
  return supabase;
}

export function currentUserId(): string {
  const session = getStoredSession();
  if (!session) throw new Error("Not signed in");
  return session.userId;
}

function unwrap<T>({ data, error }: { data: unknown; error: { message: string } | null }): T {
  if (error) throw new Error(error.message);
  return data as T;
}

export function participantName(p: Participant, me: string): string {
  if (p.user_id === me) return "You";
  return personName(p.profiles) ?? p.guest_name ?? "Guest";
}

export function personName(profile: ProfileLite | null | undefined): string | null {
  if (!profile) return null;
  return profile.full_name || (profile.phone ? `+${profile.phone}` : null);
}

export function outstanding(p: Participant): number {
  return Math.max(0, p.amount_due_cents - p.amount_paid_cents);
}

// Positive = owed to me, negative = I owe.
export function summarizeBalances(expenses: Expense[], me: string) {
  let owedToMe = 0;
  let iOwe = 0;
  for (const e of expenses) {
    for (const p of e.expense_participants) {
      const left = outstanding(p);
      if (left === 0) continue;
      if (e.creator_id === me && p.user_id !== me) owedToMe += left;
      if (p.user_id === me && e.creator_id !== me) iOwe += left;
    }
  }
  return { owedToMe, iOwe, net: owedToMe - iOwe };
}

// Net balance with each other person (keyed by user id or "guest:<name>").
export function balancesByPerson(expenses: Expense[], me: string) {
  const map = new Map<string, { key: string; name: string; net: number }>();
  const add = (key: string, name: string, delta: number) => {
    const row = map.get(key) ?? { key, name, net: 0 };
    row.net += delta;
    map.set(key, row);
  };
  for (const e of expenses) {
    for (const p of e.expense_participants) {
      const left = outstanding(p);
      if (left === 0) continue;
      if (e.creator_id === me && p.user_id !== me) {
        add(p.user_id ?? `guest:${p.guest_name}`, participantName(p, me), left);
      } else if (p.user_id === me && e.creator_id !== me) {
        add(e.creator_id, personName(e.creator) ?? "Someone", -left);
      }
    }
  }
  return [...map.values()].sort((a, b) => b.net - a.net);
}

export function myShare(e: Expense, me: string): Participant | undefined {
  return e.expense_participants.find((p) => p.user_id === me);
}

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------
const PROFILE_LITE = "id, full_name, phone";
const EXPENSE_SELECT = `*, creator:profiles!expenses_creator_id_fkey(${PROFILE_LITE}), groups(id, name, emoji), expense_participants(*, profiles(${PROFILE_LITE}))`;

export const keys = {
  profile: ["profile"] as const,
  groups: ["groups"] as const,
  group: (id: string) => ["group", id] as const,
  expenses: ["expenses"] as const,
  expense: (id: string) => ["expense", id] as const,
  payments: ["payments"] as const,
  notifications: ["notifications"] as const,
  restaurantSessions: ["restaurant-sessions"] as const,
  reminders: ["reminders"] as const,
  friends: ["friends"] as const,
};

/** A group that a restaurant runs: guests join it, only the restaurant adds bills to it. */
export type RestaurantSessionInfo = {
  group_id: string;
  restaurant_id: string;
  restaurant_name: string;
  currency: string;
  /** Restaurant accounts in the group. They are not guests, so they are hidden from the members. */
  staff_user_ids: string[];
};

/** Restaurant sessions the user is in, keyed by group id. Empty if the server can't say yet. */
export function useRestaurantSessions() {
  return useQuery({
    queryKey: keys.restaurantSessions,
    queryFn: async () => {
      const { data, error } = await db().rpc("my_restaurant_sessions");
      // Before the database function exists, treat every group as an ordinary group.
      if (error) return new Map<string, RestaurantSessionInfo>();
      return new Map(
        ((data ?? []) as RestaurantSessionInfo[]).map((r) => [r.group_id, r] as const),
      );
    },
    staleTime: 60_000,
  });
}

export function useProfile() {
  return useQuery({
    queryKey: keys.profile,
    queryFn: async () =>
      unwrap<Profile>(await db().from("profiles").select("*").eq("id", currentUserId()).single()),
  });
}

export function useGroups() {
  return useQuery({
    queryKey: keys.groups,
    queryFn: async () =>
      unwrap<Group[]>(
        await db()
          .from("groups")
          .select(`*, group_members(user_id, role, profiles(${PROFILE_LITE}))`)
          .order("created_at", { ascending: false }),
      ),
  });
}

export function useGroup(id: string) {
  return useQuery({
    queryKey: keys.group(id),
    queryFn: async () =>
      unwrap<Group>(
        await db()
          .from("groups")
          .select(`*, group_members(user_id, role, profiles(${PROFILE_LITE}))`)
          .eq("id", id)
          .single(),
      ),
  });
}

// Every expense the user can see (created, participating, or in their groups).
export function useExpenses() {
  return useQuery({
    queryKey: keys.expenses,
    queryFn: async () =>
      unwrap<Expense[]>(
        await db()
          .from("expenses")
          .select(EXPENSE_SELECT)
          .order("created_at", { ascending: false }),
      ),
  });
}

export function useExpense(id: string) {
  return useQuery({
    queryKey: keys.expense(id),
    queryFn: async () =>
      unwrap<ExpenseDetail>(
        await db()
          .from("expenses")
          .select(`${EXPENSE_SELECT}, expense_items(*, item_claims(participant_id))`)
          .eq("id", id)
          .single(),
      ),
  });
}

export async function fetchExpenseSplitInvite(
  token: string,
  guestAccessToken: string | null,
): Promise<ExpenseSplitInvite | null> {
  return unwrap<ExpenseSplitInvite | null>(
    await db().rpc("get_expense_split_invite", {
      _token: token,
      _guest_access_token: guestAccessToken,
    }),
  );
}

export async function createExpenseSplitInvite(expenseId: string): Promise<string> {
  return unwrap<string>(await db().rpc("create_expense_split_invite", { _expense_id: expenseId }));
}

export async function joinExpenseSplitInvite(
  token: string,
  guestName: string,
  guestAccessToken: string,
): Promise<string> {
  return unwrap<string>(
    await db().rpc("join_expense_split_invite", {
      _token: token,
      _guest_name: guestName,
      _guest_access_token: guestAccessToken,
    }),
  );
}

export async function claimExpenseSplitInviteItem(
  token: string,
  guestAccessToken: string,
  itemId: string,
  claim: boolean,
): Promise<number> {
  return unwrap<number>(
    await db().rpc("claim_expense_split_item", {
      _token: token,
      _guest_access_token: guestAccessToken,
      _item_id: itemId,
      _claim: claim,
    }),
  );
}

export async function claimExpenseItem(itemId: string, claim: boolean): Promise<number> {
  return unwrap<number>(await db().rpc("claim_expense_item", { _item_id: itemId, _claim: claim }));
}

export function usePayments() {
  return useQuery({
    queryKey: keys.payments,
    queryFn: async () =>
      unwrap<Payment[]>(
        await db()
          .from("payments")
          .select("*, expenses(merchant, creator_id)")
          .order("created_at", { ascending: false }),
      ),
  });
}

export function useNotifications() {
  return useQuery({
    queryKey: keys.notifications,
    queryFn: async () =>
      unwrap<Notification[]>(
        await db()
          .from("notifications")
          .select("*")
          .order("created_at", { ascending: false })
          .limit(100),
      ),
  });
}

// Signed URL for a private receipt image.
export function useReceiptUrl(path: string | null) {
  return useQuery({
    queryKey: ["receipt", path],
    enabled: Boolean(path),
    staleTime: 50 * 60 * 1000,
    queryFn: async () => {
      const { data, error } = await db().storage.from("receipts").createSignedUrl(path!, 3600);
      if (error) throw new Error(error.message);
      return data.signedUrl;
    },
  });
}

// ---------------------------------------------------------------------------
// Mutations
// ---------------------------------------------------------------------------
function useInvalidateAll() {
  const qc = useQueryClient();
  return () => qc.invalidateQueries();
}

export function useUpdateProfile() {
  const invalidate = useInvalidateAll();
  return useMutation({
    mutationFn: async (input: {
      full_name?: string;
      mpesa_number?: string | null;
      country?: string;
      currency?: string;
    }) => {
      const changes = {
        ...(input.full_name !== undefined && { full_name: input.full_name.trim() }),
        ...(input.mpesa_number !== undefined && { mpesa_number: input.mpesa_number }),
        ...(input.country !== undefined && { country: input.country }),
        ...(input.currency !== undefined && { currency: input.currency }),
      };
      const profile = unwrap<Profile>(
        await db().from("profiles").update(changes).eq("id", currentUserId()).select("*").single(),
      );
      const session = getStoredSession();
      if (session)
        persistSession({
          ...session,
          fullName: profile.full_name,
          country: profile.country ?? session.country,
          currency: profile.currency ?? session.currency,
        });
      return profile;
    },
    onSuccess: invalidate,
  });
}

export function useCreateGroup() {
  const invalidate = useInvalidateAll();
  return useMutation({
    mutationFn: async (input: { name: string; emoji: string }) =>
      unwrap<Group>(
        await db()
          .from("groups")
          .insert({ name: input.name.trim(), emoji: input.emoji, created_by: currentUserId() })
          .select("*")
          .single(),
      ),
    onSuccess: invalidate,
  });
}

export function useAddMember() {
  const invalidate = useInvalidateAll();
  return useMutation({
    mutationFn: async (input: { groupId: string; phone: string }) =>
      unwrap<string>(
        await db().rpc("add_group_member_by_phone", {
          _group_id: input.groupId,
          _phone: input.phone,
        }),
      ),
    onSuccess: invalidate,
  });
}

export type NewExpenseInput = {
  expense: {
    group_id: string | null;
    merchant: string;
    category: string;
    currency: string;
    subtotal_cents: number;
    service_cents: number;
    tax_cents: number;
    total_cents: number;
    split_mode: "items" | "equal" | "custom";
    receipt_url: string | null;
  };
  items: { name: string; price_cents: number; qty: number }[];
  participants: {
    user_id: string | null;
    guest_name: string | null;
    guest_phone?: string | null;
    share_weight: number;
    amount_due_cents: number;
    item_indexes: number[];
  }[];
};

export function useCreateExpense() {
  const invalidate = useInvalidateAll();
  return useMutation({
    mutationFn: async (input: NewExpenseInput) =>
      unwrap<string>(
        await db().rpc("create_expense", {
          _expense: input.expense,
          _items: input.items,
          _participants: input.participants,
        }),
      ),
    onSuccess: invalidate,
  });
}

export function useRecordPayment() {
  const invalidate = useInvalidateAll();
  return useMutation({
    mutationFn: async (input: {
      participantId: string;
      provider: PaymentProvider;
      amountCents?: number;
      reference?: string;
    }) =>
      unwrap<string>(
        await db().rpc("record_payment", {
          _participant_id: input.participantId,
          _provider: input.provider,
          _amount_cents: input.amountCents ?? null,
          _provider_ref: input.reference ?? null,
        }),
      ),
    onSuccess: invalidate,
  });
}

export function useInitiatePayHeroPayment() {
  const invalidate = useInvalidateAll();
  return useMutation({
    mutationFn: async (input: { participantId: string; phoneNumber: string }) => {
      const { data, error } = await db().functions.invoke("payhero-initiate", {
        body: { participantId: input.participantId, phoneNumber: input.phoneNumber },
      });
      if (error) {
        let detail = error.message;
        if (error.context instanceof Response) {
          const payload = await error.context
            .clone()
            .json()
            .catch(() => null);
          if (payload?.error) detail = String(payload.error);
        }
        throw new Error(detail || "Could not start the M-Pesa payment.");
      }
      if (!data?.paymentId) throw new Error("PayHero did not return a payment request.");
      return data.paymentId as string;
    },
    onSuccess: invalidate,
  });
}

export function usePayHeroPaymentStatus(paymentId: string | null) {
  return useQuery({
    queryKey: ["payhero-payment-status", paymentId],
    enabled: Boolean(paymentId),
    refetchInterval: (query) => (query.state.data === "pending" ? 2500 : false),
    queryFn: async () => {
      const { data, error } = await db()
        .from("payments")
        .select("status")
        .eq("id", paymentId!)
        .single();
      if (error) throw new Error(error.message);
      return data.status as "pending" | "success" | "failed" | "cancelled";
    },
  });
}

/** How a guest can pay a restaurant bill: online (on Pesapal's page), cash, or both. */
export function useRestaurantPaymentOptions(participantId: string | null) {
  return useQuery({
    queryKey: ["restaurant-payment-options", participantId],
    enabled: Boolean(participantId),
    queryFn: async () => {
      const rows = unwrap<
        {
          restaurant_name: string;
          currency: string;
          methods: ("online" | "cash")[];
          online: boolean;
        }[]
      >(await db().rpc("restaurant_payment_options", { _participant_id: participantId! }));
      return rows[0] ?? { restaurant_name: "", currency: "KES", methods: ["cash"], online: false };
    },
  });
}

async function invokePesapal<T>(
  name: "pesapal-pay" | "pesapal-connect",
  body: Record<string, unknown>,
  fallback: string,
): Promise<T> {
  const { data, error } = await db().functions.invoke(name, { body });
  if (error) {
    let detail = "";
    if (error.context instanceof Response) {
      const payload = await error.context
        .clone()
        .json()
        .catch(() => null);
      if (payload?.error) detail = String(payload.error);
    }
    throw new Error(detail || fallback);
  }
  return data as T;
}

/** Starts (or reopens) an online payment and returns the Pesapal page to send the guest to. */
export function useStartOnlinePayment() {
  const invalidate = useInvalidateAll();
  return useMutation({
    mutationFn: async (input: { participantId: string; returnUrl: string }) => {
      const data = await invokePesapal<{ checkoutUrl?: string }>(
        "pesapal-pay",
        { action: "start", ...input },
        "Could not start the payment. Please try again.",
      );
      if (!data?.checkoutUrl) throw new Error("The payment page could not be opened.");
      return data.checkoutUrl;
    },
    onSuccess: invalidate,
  });
}

/** Waits for Pesapal to confirm or reject a payment, asking it directly as well as the IPN. */
export function useOnlinePaymentStatus(paymentId: string | null) {
  return useQuery({
    queryKey: ["online-payment-status", paymentId],
    enabled: Boolean(paymentId),
    refetchInterval: (query) =>
      !query.state.data || query.state.data.status === "pending" ? 4000 : false,
    queryFn: async () => {
      const data = await invokePesapal<{
        status?: string;
        checkoutUrl?: string | null;
        amountCents?: number;
        currency?: string;
        method?: PaymentProvider;
        to?: string | null;
      }>("pesapal-pay", { action: "check", paymentId }, "Could not check the payment.");
      return {
        // "review": Pesapal has the money, but it didn't fit the share (e.g. paid twice).
        status: (data?.status ?? "pending") as
          "pending" | "success" | "failed" | "cancelled" | "review",
        checkoutUrl: data?.checkoutUrl ?? null,
        amountCents: data?.amountCents ?? 0,
        currency: data?.currency ?? "KES",
        method: data?.method ?? "online",
        to: data?.to ?? null,
      };
    },
  });
}

/** Whether a restaurant has linked its own Pesapal account. The keys themselves never come back. */
export function usePesapalLink(restaurantId: string) {
  return useQuery({
    queryKey: ["pesapal-link", restaurantId],
    queryFn: async () => {
      const rows = unwrap<{ linked: boolean; key_hint: string | null; linked_at: string | null }[]>(
        await db().rpc("restaurant_pesapal_status", { _restaurant_id: restaurantId }),
      );
      return rows[0] ?? { linked: false, key_hint: null, linked_at: null };
    },
  });
}

/** Links (with keys) or unlinks (without) the restaurant's Pesapal account. Owners only. */
export function useSetPesapalLink(restaurantId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (keys: { consumerKey: string; consumerSecret: string } | null) =>
      invokePesapal<{ linked: boolean }>(
        "pesapal-connect",
        { action: keys ? "link" : "unlink", restaurantId, ...keys },
        "Could not update Pesapal. Please try again.",
      ),
    onSuccess: () => client.invalidateQueries({ queryKey: ["pesapal-link", restaurantId] }),
  });
}

// Returns the pay-link token for one person's share (reused while it's still valid).
export function useCreatePaymentRequest() {
  const invalidate = useInvalidateAll();
  return useMutation({
    mutationFn: async (participantId: string) =>
      unwrap<string>(await db().rpc("create_payment_request", { _participant_id: participantId })),
    onSuccess: invalidate,
  });
}

// Quick request: records "they owe me X for Y" as a one-person expense, then makes its pay link.
export function useRequestMoney() {
  const invalidate = useInvalidateAll();
  return useMutation({
    mutationFn: async (input: {
      name: string;
      phone: string | null;
      amountCents: number;
      currency: string;
      reason: string;
    }) => {
      const expenseId = unwrap<string>(
        await db().rpc("create_expense", {
          _expense: {
            group_id: null,
            merchant: input.reason,
            category: "Other",
            currency: input.currency,
            subtotal_cents: input.amountCents,
            service_cents: 0,
            tax_cents: 0,
            total_cents: input.amountCents,
            split_mode: "custom",
            receipt_url: null,
          },
          _items: [],
          _participants: [
            {
              user_id: null,
              guest_name: input.name,
              guest_phone: input.phone,
              share_weight: 1,
              amount_due_cents: input.amountCents,
              item_indexes: [],
            },
          ],
        }),
      );
      const participant = unwrap<{ id: string }>(
        await db().from("expense_participants").select("id").eq("expense_id", expenseId).single(),
      );
      const token = unwrap<string>(
        await db().rpc("create_payment_request", { _participant_id: participant.id }),
      );
      return { expenseId, token };
    },
    onSuccess: invalidate,
  });
}

export type PaymentRequest = {
  requester: string;
  mpesa_number: string | null;
  payer: string;
  amount_cents: number;
  currency: string;
  reason: string;
  expired: boolean;
  reported: boolean;
};

// Public: works without signing in (the person paying may not have an account).
export async function fetchPaymentRequest(token: string): Promise<PaymentRequest | null> {
  return unwrap<PaymentRequest | null>(await db().rpc("get_payment_request", { _token: token }));
}

export async function reportRequestPaid(token: string, mpesaRef: string): Promise<void> {
  unwrap(await db().rpc("report_request_paid", { _token: token, _mpesa_ref: mpesaRef || null }));
}

export function useMarkAllNotificationsRead() {
  const invalidate = useInvalidateAll();
  return useMutation({
    mutationFn: async () => {
      unwrap(
        await db()
          .from("notifications")
          .update({ read_at: new Date().toISOString() })
          .is("read_at", null)
          .eq("user_id", currentUserId()),
      );
    },
    onSuccess: invalidate,
  });
}

export async function uploadReceipt(image: Blob): Promise<string> {
  const path = `${currentUserId()}/${uid()}.jpg`;
  const { error } = await db()
    .storage.from("receipts")
    .upload(path, image, { contentType: "image/jpeg", upsert: false });
  if (error) throw new Error(error.message);
  return path;
}

export async function getAccessToken(): Promise<string> {
  const { data } = await db().auth.getSession();
  if (!data.session) throw new Error("Your session expired. Please sign in again.");
  return data.session.access_token;
}

// ---------------------------------------------------------------------------
// Reminders
// ---------------------------------------------------------------------------
export type Reminder = {
  id: string;
  participant_id: string;
  expense_id: string;
  from_user: string;
  to_user: string;
  amount_cents: number;
  created_at: string;
  expenses: { merchant: string; currency: string } | null;
  sender: ProfileLite | null;
  recipient: ProfileLite | null;
};

/** Reminders I sent or received, newest first. Empty until the database has them. */
export function useReminders() {
  return useQuery({
    queryKey: keys.reminders,
    queryFn: async () => {
      const { data, error } = await db()
        .from("payment_reminders")
        .select(
          `*, expenses(merchant, currency), sender:profiles!payment_reminders_from_user_fkey(${PROFILE_LITE}), recipient:profiles!payment_reminders_to_user_fkey(${PROFILE_LITE})`,
        )
        .order("created_at", { ascending: false })
        .limit(100);
      if (error) return [] as Reminder[];
      return (data ?? []) as Reminder[];
    },
  });
}

export function useSendReminder() {
  const invalidate = useInvalidateAll();
  return useMutation({
    mutationFn: async (participantId: string) =>
      unwrap<string>(await db().rpc("send_payment_reminder", { _participant_id: participantId })),
    onSuccess: invalidate,
  });
}

/** Text for reminding someone outside the app (WhatsApp or SMS). */
export function reminderText(input: {
  name: string;
  amountCents: number;
  currency: string;
  merchant: string;
  link?: string;
}): string {
  const amount = `${input.currency} ${(input.amountCents / 100).toLocaleString("en-KE", {
    maximumFractionDigits: 2,
  })}`;
  return `Hi ${input.name}, a friendly reminder to pay your ${amount} share for ${input.merchant} on Payro.${
    input.link ? ` ${input.link}` : ""
  }`;
}

// ---------------------------------------------------------------------------
// Editing and deleting bills
// ---------------------------------------------------------------------------
export function useUpdateExpense() {
  const invalidate = useInvalidateAll();
  return useMutation({
    mutationFn: async (input: NewExpenseInput & { id: string }) =>
      unwrap<string>(
        await db().rpc("update_expense", {
          _expense_id: input.id,
          _expense: input.expense,
          _items: input.items,
          _participants: input.participants,
        }),
      ),
    onSuccess: invalidate,
  });
}

export function useDeleteExpense() {
  const invalidate = useInvalidateAll();
  return useMutation({
    mutationFn: async (id: string) =>
      unwrap<null>(await db().rpc("delete_expense", { _expense_id: id })),
    onSuccess: invalidate,
  });
}

/** A bill can be changed while nobody other than its creator has paid anything. */
export function canEditExpense(e: Expense, me: string): boolean {
  return (
    e.creator_id === me &&
    !e.restaurant_id &&
    e.expense_participants.every((p) => p.user_id === me || p.amount_paid_cents === 0)
  );
}

// ---------------------------------------------------------------------------
// Groups
// ---------------------------------------------------------------------------
export function useUpdateGroup() {
  const invalidate = useInvalidateAll();
  return useMutation({
    mutationFn: async (input: {
      groupId: string;
      name: string;
      emoji?: string;
      description?: string;
    }) =>
      unwrap<null>(
        await db().rpc("update_group", {
          _group_id: input.groupId,
          _name: input.name,
          _emoji: input.emoji ?? null,
          _description: input.description ?? null,
        }),
      ),
    onSuccess: invalidate,
  });
}

export function useLeaveGroup() {
  const invalidate = useInvalidateAll();
  return useMutation({
    mutationFn: async (groupId: string) =>
      unwrap<null>(await db().rpc("leave_group", { _group_id: groupId })),
    onSuccess: invalidate,
  });
}

export function useRemoveGroupMember() {
  const invalidate = useInvalidateAll();
  return useMutation({
    mutationFn: async (input: { groupId: string; userId: string }) =>
      unwrap<null>(
        await db().rpc("remove_group_member", { _group_id: input.groupId, _user_id: input.userId }),
      ),
    onSuccess: invalidate,
  });
}

export function useDeleteGroup() {
  const invalidate = useInvalidateAll();
  return useMutation({
    mutationFn: async (groupId: string) =>
      unwrap<null>(await db().rpc("delete_group", { _group_id: groupId })),
    onSuccess: invalidate,
  });
}

// ---------------------------------------------------------------------------
// Friends
// ---------------------------------------------------------------------------
export type Friend = {
  id: string;
  name: string;
  phone: string | null;
  /** Added as a friend, rather than only met through a group or bill. */
  added: boolean;
  /** Positive = they owe me, negative = I owe them. */
  net: number;
};

/** Friends I added, plus everyone I've shared a group or bill with. */
export function useFriends() {
  const me = getStoredSession()?.userId ?? "";
  const groups = useGroups();
  const expenses = useExpenses();
  const added = useQuery({
    queryKey: keys.friends,
    queryFn: async () => {
      const { data, error } = await db()
        .from("friendships")
        .select(
          `user_id, friend_id, friend:profiles!friendships_friend_id_fkey(${PROFILE_LITE}), owner:profiles!friendships_user_id_fkey(${PROFILE_LITE})`,
        );
      if (error) return [] as ProfileLite[];
      return (data ?? []).map((row) => {
        const r = row as unknown as {
          user_id: string;
          friend: ProfileLite | null;
          owner: ProfileLite | null;
        };
        return (r.user_id === me ? r.friend : r.owner) as ProfileLite;
      });
    },
  });
  const map = new Map<string, Friend>();
  const put = (p: ProfileLite | null | undefined, isAdded: boolean) => {
    if (!p || p.id === me) return;
    const row = map.get(p.id) ?? {
      id: p.id,
      name: personName(p) ?? "Payro user",
      phone: p.phone,
      added: false,
      net: 0,
    };
    row.added ||= isAdded;
    map.set(p.id, row);
  };
  for (const p of added.data ?? []) put(p, true);
  for (const g of groups.data ?? []) for (const m of g.group_members) put(m.profiles, false);
  for (const e of expenses.data ?? []) {
    put(e.creator, false);
    for (const p of e.expense_participants) put(p.profiles, false);
  }
  for (const b of balancesByPerson(expenses.data ?? [], me)) {
    const row = map.get(b.key);
    if (row) row.net = b.net;
  }
  return {
    isLoading: added.isLoading || groups.isLoading || expenses.isLoading,
    error: groups.error ?? expenses.error,
    data: [...map.values()].sort((a, b) => a.name.localeCompare(b.name)),
  };
}

export function useAddFriend() {
  const invalidate = useInvalidateAll();
  return useMutation({
    mutationFn: async (phone: string) =>
      unwrap<string>(await db().rpc("add_friend_by_phone", { _phone: phone })),
    onSuccess: invalidate,
  });
}

export function useRemoveFriend() {
  const invalidate = useInvalidateAll();
  return useMutation({
    mutationFn: async (friendId: string) =>
      unwrap<null>(await db().rpc("remove_friend", { _friend_id: friendId })),
    onSuccess: invalidate,
  });
}

// ---------------------------------------------------------------------------
// Payment notes and account deletion
// ---------------------------------------------------------------------------
export function useSetPaymentNote() {
  const invalidate = useInvalidateAll();
  return useMutation({
    mutationFn: async (input: { paymentId: string; note: string }) =>
      unwrap<null>(
        await db().rpc("set_payment_note", { _payment_id: input.paymentId, _note: input.note }),
      ),
    onSuccess: invalidate,
  });
}

export function useDeleteAccount() {
  return useMutation({
    mutationFn: async () => unwrap<null>(await db().rpc("delete_my_account")),
  });
}
