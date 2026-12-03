// Throwaway in-memory Postgres (PGlite) with a minimal Supabase stand-in (auth schema, roles).
// Never connects to a real Supabase project. Run: node supabase/tests/run.mjs
import { PGlite } from "@electric-sql/pglite";
import { pgcrypto } from "@electric-sql/pglite/contrib/pgcrypto";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export async function makeDb() {
  const db = new PGlite({ extensions: { pgcrypto } });
  await db.exec(`
    create schema if not exists extensions;
    create extension if not exists pgcrypto with schema extensions;
    create schema auth;
    create table auth.users (id uuid primary key default gen_random_uuid(), email text, phone text, raw_user_meta_data jsonb default '{}'::jsonb);
    create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.sub', true), '')::uuid $$;
    create function auth.role() returns text language sql stable as $$ select coalesce(nullif(current_setting('request.jwt.role', true), ''), 'anon') $$;
    create schema storage;
    create table storage.buckets (id text primary key, name text, public boolean default false, file_size_limit bigint, allowed_mime_types text[]);
    create table storage.objects (id uuid primary key default gen_random_uuid(), bucket_id text, name text, owner uuid);
    alter table storage.objects enable row level security;
    create function storage.foldername(n text) returns text[] language sql immutable as $$ select string_to_array(n, '/') $$;
    create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls;
    grant usage on schema public, auth, extensions to anon, authenticated, service_role;
    alter default privileges in schema public grant all on tables to service_role;
  `);
  const dir = path.join(root, "migrations");
  for (const f of readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) {
    try { await db.exec(readFileSync(path.join(dir, f), "utf8")); }
    catch (e) { throw new Error(`migration ${f} failed: ${e.message}`); }
  }
  return db;
}

export async function newUser(db, label) {
  const r = await db.query("insert into auth.users(email) values ($1) returning id", [label + "@test.local"]);
  return r.rows[0].id;
}

// Run a callback as an authenticated user (RLS applies).
export async function as(db, userId, fn) {
  await db.exec(`set role authenticated; select set_config('request.jwt.sub','${userId}',false), set_config('request.jwt.role','authenticated',false);`);
  try { return await fn(); }
  finally { await db.exec(`reset role; select set_config('request.jwt.sub','',false), set_config('request.jwt.role','',false);`); }
}
export async function asAnon(db, fn) {
  await db.exec(`set role anon; select set_config('request.jwt.sub','',false), set_config('request.jwt.role','anon',false);`);
  try { return await fn(); } finally { await db.exec(`reset role;`); }
}
