import {
  getPendingPhone,
  setPendingOAuthIntent,
  setPendingRestaurantSignup,
  normalizePhone,
  persistSession,
  signOut as clearLocalSession,
  type AuthSession,
  type OAuthIntent,
  type PendingRestaurantSignup,
} from "./auth-store";
import { getSupabase } from "./supabase";

// Supabase expects E.164 (+2547...); auth-store keeps digits only.
function toE164(phone: string): string {
  return `+${normalizePhone(phone)}`;
}

// SMS provider errors carry account details, so log them and show something a customer can act on.
export function friendlyOtpError(error: { message: string; code?: string }): Error {
  if (error.code === "over_sms_send_rate_limit" || error.code === "over_request_rate_limit")
    return new Error("Too many codes requested. Wait a minute, then try again.");
  if (
    error.code === "sms_send_failed" ||
    error.code === "phone_provider_disabled" ||
    /sending .*(otp|sms|message)|provider/i.test(error.message)
  ) {
    console.error("Could not send sign-in code:", error.message);
    return new Error(
      "We couldn't send a code to this number right now. Try again later or continue with Google.",
    );
  }
  return new Error(error.message);
}

export async function sendOtp(phone: string): Promise<void> {
  const supabase = getSupabase();
  if (!supabase) return; // mock mode: any 6 digits are accepted

  const { error } = await supabase.auth.signInWithOtp({ phone: toE164(phone) });
  if (error) throw friendlyOtpError(error);
}

export async function verifyOtp(code: string): Promise<AuthSession> {
  const phone = getPendingPhone();
  if (!phone) throw new Error("No phone number pending verification");
  if (!/^\d{6}$/.test(code)) throw new Error("Enter the 6-digit code");

  const supabase = getSupabase();
  if (!supabase) {
    const session: AuthSession = {
      userId: `mock-${phone}`,
      fullName: "",
      phone,
      country: "KE",
      currency: "KES",
      isAuthenticated: true,
    };
    persistSession(session);
    return session;
  }

  const { data, error } = await supabase.auth.verifyOtp({
    phone: toE164(phone),
    token: code,
    type: "sms",
  });
  if (error) throw error;
  if (!data.user) throw new Error("Verification failed");
  return startSession(data.user.id, phone);
}

export async function signInWithGoogle(
  intent: OAuthIntent = "customer",
  restaurantSignup?: PendingRestaurantSignup,
): Promise<void> {
  const supabase = getSupabase();
  if (!supabase) throw new Error("Google sign-in needs Supabase to be configured");

  setPendingOAuthIntent(intent);
  if (intent === "restaurant-signup" && restaurantSignup)
    setPendingRestaurantSignup(restaurantSignup);
  // Leaves the app; Google sends the user back to /auth/callback.
  const { error } = await supabase.auth.signInWithOAuth({
    provider: "google",
    options: { redirectTo: `${window.location.origin}/auth/callback` },
  });
  if (error) {
    const { clearPendingOAuthIntent, clearPendingRestaurantSignup } = await import("./auth-store");
    clearPendingOAuthIntent();
    clearPendingRestaurantSignup();
    throw error;
  }
}

export async function completeOAuthSignIn(code: string): Promise<AuthSession> {
  const supabase = getSupabase();
  if (!supabase) throw new Error("Supabase is not configured");

  const { data, error } = await supabase.auth.exchangeCodeForSession(code);
  if (error) throw error;
  return startSession(data.user.id, data.user.phone ?? "");
}

// Caches the signed-in user's profile locally; guards read it synchronously.
async function startSession(userId: string, phone: string): Promise<AuthSession> {
  // A deleted account must not sign back in. (Separate query: the column may not exist yet.)
  const { data: gone } = await getSupabase()!
    .from("profiles")
    .select("deleted_at")
    .eq("id", userId)
    .maybeSingle();
  if ((gone as { deleted_at?: string | null } | null)?.deleted_at) {
    await getSupabase()!.auth.signOut();
    throw new Error("This Payro account was deleted.");
  }
  const { data: profile } = await getSupabase()!
    .from("profiles")
    .select("full_name, phone, country, currency")
    .eq("id", userId)
    .maybeSingle();

  const session: AuthSession = {
    userId,
    fullName: profile?.full_name ?? "",
    phone: profile?.phone ?? phone,
    country: profile?.country ?? "KE",
    currency: profile?.currency ?? "KES",
    isAuthenticated: true,
  };
  persistSession(session);
  return session;
}

export async function signOut(): Promise<void> {
  await getSupabase()?.auth.signOut();
  clearLocalSession();
}

// Keep the local session cache in sync if Supabase drops the session (expiry, sign-out elsewhere).
if (typeof window !== "undefined") {
  getSupabase()?.auth.onAuthStateChange((event) => {
    if (event === "SIGNED_OUT") clearLocalSession();
  });
}
