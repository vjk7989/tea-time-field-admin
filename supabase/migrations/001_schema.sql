-- 001_schema.sql: Field Assist schema. Source: docs/data-model.md.
-- RLS is enabled on every table below, but policies are written in 002_rls.sql (T1.2).
-- Until then no non-owner role can read or write these tables.
begin;

create schema if not exists extensions;
create extension if not exists citext with schema extensions;

-- Enums
create type user_role as enum ('officer', 'admin');
create type visit_outcome as enum ('order', 'not_converted');
create type joint_role as enum ('TSM', 'SSO');
create type report_via as enum ('finish', 'auto');
create type photo_kind as enum ('checkin_selfie', 'shop_front', 'shop_banner', 'shop_selfie');

-- 1. Profiles (1:1 with auth.users; created by trigger on signup)
create table if not exists profiles (
  id         uuid primary key references auth.users on delete cascade,
  username   extensions.citext unique not null check (username::text ~ '^[a-z0-9_.]{3,30}$'),
  full_name  text not null,
  role       user_role not null default 'officer',
  hq         text,
  active     boolean not null default true,
  created_at timestamptz not null default now()
);

-- 2. Shops
create table if not exists shops (
  id              uuid primary key default gen_random_uuid(),
  name            text not null,
  shopkeeper_name text not null,
  area            text,
  lat             double precision,
  lng             double precision,
  phone_enc       text not null,
  phone_hash      text not null unique,
  created_by      uuid references profiles on delete restrict,
  created_at      timestamptz not null default now()
);

-- 3. Attendance (one row per officer per day)
create table if not exists attendance (
  id               uuid primary key default gen_random_uuid(),
  officer_id       uuid not null references profiles on delete restrict,
  work_date        date not null,
  beat             text not null,
  distributor_name text not null,
  joint_working    boolean not null default false,
  joint_role       joint_role,
  joint_name       text,
  checked_in_at    timestamptz not null default now(),
  checkin_lat      double precision,
  checkin_lng      double precision,
  work_started_at  timestamptz,
  work_ended_at    timestamptz,
  unique (officer_id, work_date),
  check ((joint_working and joint_role is not null and joint_name is not null and joint_name <> '')
      or (not joint_working and joint_role is null and joint_name is null))
);

-- 4. Visits
create table if not exists visits (
  id                   uuid primary key default gen_random_uuid(),
  attendance_id        uuid not null references attendance on delete restrict,
  client_key           uuid not null unique,
  shop_id              uuid not null references shops on delete restrict,
  officer_id           uuid not null references profiles on delete restrict,
  audio_path           text,
  outcome              visit_outcome not null,
  order_notes          text,
  order_value          numeric(12,2) check (order_value >= 0),
  not_converted_reason text,
  lat                  double precision,
  lng                  double precision,
  created_at           timestamptz not null default now(),
  check (outcome = 'not_converted' or (order_notes is not null and order_notes ~ '\S'))
);
create index if not exists visits_officer_id_created_at_idx on visits (officer_id, created_at);

-- 5. Geo-tagged photos
create table if not exists photos (
  id                   uuid primary key default gen_random_uuid(),
  officer_id           uuid not null references profiles on delete restrict,
  kind                 photo_kind not null,
  attendance_id        uuid references attendance on delete restrict,
  visit_id             uuid references visits on delete restrict,
  path                 text not null,
  lat                  double precision not null,
  lng                  double precision not null,
  accuracy_m           real not null,
  taken_at             timestamptz not null,
  distance_from_shop_m real,
  check (num_nonnulls(attendance_id, visit_id) = 1),
  unique (attendance_id, kind),
  unique (visit_id, kind)
);

-- 6. Location pings
create table if not exists location_pings (
  id          bigint generated always as identity primary key,
  officer_id  uuid not null references profiles on delete restrict,
  lat         double precision not null,
  lng         double precision not null,
  accuracy_m  real,
  recorded_at timestamptz not null default now()
);
create index if not exists location_pings_officer_id_recorded_at_idx on location_pings (officer_id, recorded_at desc);

drop view if exists officer_last_location;
create view officer_last_location with (security_invoker = true) as
  select distinct on (officer_id) officer_id, lat, lng, accuracy_m, recorded_at
  from location_pings
  order by officer_id, recorded_at desc;

-- 7. Daily reports
create table if not exists daily_reports (
  id         uuid primary key default gen_random_uuid(),
  officer_id uuid not null references profiles on delete restrict,
  work_date  date not null,
  summary    jsonb not null,
  sent_via   report_via not null,
  sent_at    timestamptz not null default now(),
  read_at    timestamptz,
  unique (officer_id, work_date)
);

-- Helper for RLS. search_path is empty, so every reference is schema-qualified.
create or replace function public.is_admin() returns boolean
  language sql stable security definer set search_path = '' as
$$ select exists (select 1 from public.profiles where id = auth.uid() and role = 'admin' and active) $$;

-- New auth user -> profiles row. Accounts are created only by the admin app,
-- which always sends username and full_name in user metadata.
-- SECURITY: raw_user_meta_data is user-controlled (anyone with the anon key can call
-- /auth/v1/signup with arbitrary metadata), so role is NOT read from it. role comes
-- only from raw_app_meta_data, which only the service_role key can set.
drop trigger if exists on_auth_user_created on auth.users;
drop function if exists public.handle_new_user();
create function public.handle_new_user() returns trigger
  language plpgsql security definer set search_path = '' as
$$
declare
  v_role text := coalesce(nullif(new.raw_app_meta_data->>'role', ''), 'officer');
begin
  if nullif(btrim(new.raw_user_meta_data->>'username'), '') is null then
    raise exception 'username missing in raw_user_meta_data';
  end if;
  if nullif(btrim(new.raw_user_meta_data->>'full_name'), '') is null then
    raise exception 'full_name missing in raw_user_meta_data';
  end if;
  if v_role not in ('officer', 'admin') then
    raise exception 'invalid role in raw_app_meta_data: %', v_role;
  end if;
  insert into public.profiles (id, username, full_name, role, hq)
  values (
    new.id,
    btrim(new.raw_user_meta_data->>'username'),
    btrim(new.raw_user_meta_data->>'full_name'),
    v_role::public.user_role,
    nullif(new.raw_user_meta_data->>'hq', '')
  );
  return new;
end
$$;

create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();

-- RLS on every public table; policies come in 002_rls.sql (T1.2).
alter table profiles       enable row level security;
alter table shops          enable row level security;
alter table attendance     enable row level security;
alter table visits         enable row level security;
alter table photos         enable row level security;
alter table location_pings enable row level security;
alter table daily_reports  enable row level security;

commit;
