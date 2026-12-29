// Links a restaurant to its own Pesapal merchant account. Owners only.
//   POST { action: "link", restaurantId, consumerKey, consumerSecret } → { linked: true }
//   POST { action: "unlink", restaurantId } → { linked: false }
// The keys are tried with Pesapal before they're saved, and the secret is stored encrypted.
import { createClient } from "npm:@supabase/supabase-js@2";
import { corsHeaders, json } from "../_shared/http.ts";
import { encryptSecret, PesapalError, registerIpn, requestToken } from "../_shared/pesapal.ts";
import { supabasePublishableKey, supabaseSecretKey } from "../_shared/supabase-keys.ts";

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);
  const token = req.headers.get("Authorization")?.match(/^Bearer\s+(.+)$/i)?.[1];
  if (!token) return json({ error: "Sign in first." }, 401);

  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const anonKey = supabasePublishableKey();
  const serviceKey = supabaseSecretKey();
  if (!supabaseUrl || !anonKey || !serviceKey || !Deno.env.get("PESAPAL_KEYS_SECRET"))
    return json({ error: "Online payments are not switched on in Payro yet." }, 503);

  const options = { auth: { persistSession: false, autoRefreshToken: false } };
  const { data: auth, error: authError } = await createClient(
    supabaseUrl,
    anonKey,
    options,
  ).auth.getUser(token);
  if (authError || !auth.user)
    return json({ error: "Your sign in has expired. Sign in again." }, 401);

  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  const restaurantId = body?.restaurantId;
  if (!body || typeof restaurantId !== "string") return json({ error: "Invalid request." }, 400);

  const admin = createClient(supabaseUrl, serviceKey, options);
  const { data: member } = await admin
    .from("restaurant_members")
    .select("role,restaurants(status)")
    .eq("restaurant_id", restaurantId)
    .eq("user_id", auth.user.id)
    .maybeSingle();
  if (member?.role !== "owner")
    return json({ error: "Only the restaurant's owner can change where its money goes." }, 403);

  if (body.action === "unlink") {
    const { error } = await admin
      .from("restaurant_pesapal_accounts")
      .update({ active: false })
      .eq("restaurant_id", restaurantId)
      .eq("active", true);
    if (error) return json({ error: "Could not unlink Pesapal. Please try again." }, 500);
    return json({ linked: false });
  }
  if (body.action !== "link") return json({ error: "Invalid request." }, 400);

  const restaurant = Array.isArray(member.restaurants) ? member.restaurants[0] : member.restaurants;
  if (restaurant?.status !== "approved")
    return json({ error: "Payro has to approve your restaurant before you link Pesapal." }, 409);
  const consumerKey = typeof body.consumerKey === "string" ? body.consumerKey.trim() : "";
  const consumerSecret = typeof body.consumerSecret === "string" ? body.consumerSecret.trim() : "";
  if (!consumerKey || !consumerSecret || consumerKey.length > 200 || consumerSecret.length > 200)
    return json({ error: "Enter both the consumer key and the consumer secret." }, 400);

  try {
    const pesapalToken = await requestToken(consumerKey, consumerSecret);
    const ipnId = await registerIpn(
      pesapalToken,
      `${supabaseUrl.replace(/\/+$/, "")}/functions/v1/pesapal-ipn`,
    );
    const { error } = await admin.rpc("link_pesapal_account", {
      _restaurant_id: restaurantId,
      _consumer_key: consumerKey,
      _consumer_secret_encrypted: await encryptSecret(consumerSecret, restaurantId),
      _ipn_id: ipnId,
      _linked_by: auth.user.id,
    });
    if (error) throw new Error(error.message);
    return json({ linked: true });
  } catch (e) {
    if (e instanceof PesapalError && e.code === "invalid_consumer_key_or_secret_provided")
      return json({ error: "Pesapal didn't accept these keys. Check them and try again." }, 400);
    console.error("Linking Pesapal failed:", e instanceof Error ? e.message : e);
    return json({ error: "Pesapal could not be linked right now. Please try again." }, 502);
  }
});
