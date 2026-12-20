import { getSupabase } from "./supabase";
import { redirect } from "@tanstack/react-router";

export type RestaurantAccess = {
  id: string;
  name: string;
  role: "owner" | "manager" | "staff";
  status: string;
  currency: RestaurantCurrency;
};

export const RESTAURANT_CURRENCIES = ["KES", "UGX"] as const;
export type RestaurantCurrency = (typeof RESTAURANT_CURRENCIES)[number];

export const CURRENCY_NAMES: Record<RestaurantCurrency, string> = {
  KES: "Kenyan shilling (KES)",
  UGX: "Ugandan shilling (UGX)",
};

export function toRestaurantCurrency(value: unknown): RestaurantCurrency {
  return value === "UGX" ? "UGX" : "KES";
}

// Read separately so sign-in keeps working until the currency column exists in the database.
export async function restaurantCurrency(restaurantId: string): Promise<RestaurantCurrency> {
  const { data, error } = await getSupabase()!
    .from("restaurants")
    .select("currency")
    .eq("id", restaurantId)
    .maybeSingle();
  if (error) return "KES";
  return toRestaurantCurrency((data as { currency?: string } | null)?.currency);
}

export async function getRestaurantAccess(): Promise<RestaurantAccess | null> {
  const client = getSupabase();
  if (!client) return null;
  const {
    data: { user },
  } = await client.auth.getUser();
  if (!user) return null;
  const { data, error } = await client
    .from("restaurant_members")
    .select("role, restaurants(id,name,status)")
    .eq("user_id", user.id)
    .limit(1)
    .maybeSingle();
  if (error) throw error;
  if (!data) return null;
  const restaurant = Array.isArray(data.restaurants) ? data.restaurants[0] : data.restaurants;
  if (!restaurant) return null;
  return {
    id: restaurant.id,
    name: restaurant.name,
    role: data.role,
    status: restaurant.status,
    currency: await restaurantCurrency(restaurant.id),
  };
}

export async function requireRestaurant(): Promise<RestaurantAccess> {
  const access = await getRestaurantAccess();
  if (access) return access;
  const client = getSupabase();
  const { data } = (await client?.auth.getSession()) ?? { data: { session: null } };
  if (data.session) await client?.auth.signOut();
  throw redirect({ to: "/restaurant/login" });
}
