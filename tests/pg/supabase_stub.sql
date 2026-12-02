-- Minimal emulation of what the Field Assist migrations rely on from Supabase.
-- Applied by conftest.py to a fresh database, as superuser, before 001..008.
-- pg_cron is intentionally not emulated: no migration schedules a job.

create extension if not exists pgcrypto;

-- Roles are cluster-global: create only if missing.
do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'anon') then
    create role anon nologin noinherit;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'authenticated') then
    create role authenticated nologin noinherit;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'service_role') then
    create role service_role nologin noinherit bypassrls;
  end if;
  -- Login role used by the tests; may SET ROLE to the three API roles (like PostgREST's authenticator).
  if not exists (select 1 from pg_roles where rolname = 'fa_session') then
    create role fa_session login noinherit;
  end if;
end $$;
grant anon, authenticated, service_role to fa_session;

-- auth schema
create schema auth;
grant usage on schema auth to anon, authenticated, service_role;

create table auth.users (
  id                 uuid primary key default gen_random_uuid(),
  email              text,
  raw_user_meta_data jsonb,
  raw_app_meta_data  jsonb,
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now()
);

create function auth.uid() returns uuid
  language sql stable as
$$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
grant execute on function auth.uid() to anon, authenticated, service_role;

-- storage schema
create schema storage;
grant usage on schema storage to anon, authenticated, service_role;

create table storage.buckets (
  id                 text primary key,
  name               text not null unique,
  owner              uuid,
  public             boolean default false,
  file_size_limit    bigint,
  allowed_mime_types text[],
  created_at         timestamptz default now(),
  updated_at         timestamptz default now()
);

create table storage.objects (
  id         uuid primary key default gen_random_uuid(),
  bucket_id  text references storage.buckets(id),
  name       text,
  owner      uuid default auth.uid(),
  created_at timestamptz default now(),
  updated_at timestamptz default now(),
  metadata   jsonb,
  unique (bucket_id, name)
);
alter table storage.objects enable row level security;

-- Same body as Supabase's storage.foldername: every path segment except the file name.
create function storage.foldername(name text) returns text[]
  language plpgsql as
$$
declare _parts text[];
begin
  select string_to_array(name, '/') into _parts;
  return _parts[1:array_length(_parts, 1) - 1];
end
$$;
grant execute on function storage.foldername(text) to anon, authenticated, service_role;

-- Supabase grants the API roles everything in storage; RLS is the only gate there.
grant select, insert, update, delete on storage.buckets, storage.objects to anon, authenticated, service_role;

-- Supabase default privileges on public: new tables/functions are open to the API roles.
-- Migrations must revoke explicitly; emulating this makes the tests meaningful.
grant usage on schema public to anon, authenticated, service_role;
alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
alter default privileges in schema public grant all on functions to anon, authenticated, service_role;
