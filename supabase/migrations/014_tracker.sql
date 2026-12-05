-- 014_tracker.sql: Android tracker pairing and app pings (T5, docs/android-contract.md).
-- tracker_devices is reachable only through the security-definer functions below (RLS on, no policies).
begin;

create table if not exists public.tracker_devices (
  device_id            uuid primary key,
  officer_id           uuid not null references public.profiles on delete restrict,
  challenge            text,
  challenge_expires_at timestamptz,
  token_hash           text unique,
  paired_at            timestamptz,
  revoked_at           timestamptz,
  last_seen_at         timestamptz
);
alter table public.tracker_devices enable row level security;
revoke all on public.tracker_devices from public, anon, authenticated;

alter table public.location_pings add column if not exists device_id uuid;

drop function if exists public._insert_pings(uuid, jsonb, text, uuid);

create function public._insert_pings(
  p_officer uuid, p_points jsonb, p_source text, p_device uuid)
  returns jsonb
  language plpgsql security definer set search_path = '' as
$$
declare
  v_n        int;
  v_start    timestamptz;
  v_end      timestamptz;
  v_t        timestamptz[] := array[]::timestamptz[];
  v_lat      double precision[] := array[]::double precision[];
  v_lng      double precision[] := array[]::double precision[];
  v_acc      double precision[] := array[]::double precision[];
  v_el       jsonb;
  v_pt       timestamptz;
  v_la       double precision;
  v_ln       double precision;
  v_ac       double precision;
  v_i        int;
  v_ok       boolean;
  v_prev     record;
  v_next     record;
  v_inserted int;
  v_accepted int := 0;
  v_rejected int := 0;
begin
  if p_points is null or pg_catalog.jsonb_typeof(p_points) <> 'array'
     or pg_catalog.jsonb_array_length(p_points) > 60 then
    raise exception using errcode = 'P0001', message = 'bad_input';
  end if;
  v_n := pg_catalog.jsonb_array_length(p_points);

  select a.work_started_at, a.work_ended_at into v_start, v_end
    from public.attendance a
   where a.officer_id = p_officer and a.work_date = public.ist_today();
  if v_start is null then
    return pg_catalog.jsonb_build_object('accepted', 0, 'rejected', v_n, 'tracking', false);
  end if;

  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('pings:' || p_officer::text || ':' || p_source, 0));

  -- parse; malformed points are rejected and counted
  for v_el in select e.value from pg_catalog.jsonb_array_elements(p_points) e loop
    begin
      if pg_catalog.jsonb_typeof(v_el) is distinct from 'object'
         or pg_catalog.jsonb_typeof(v_el -> 'lat') is distinct from 'number'
         or pg_catalog.jsonb_typeof(v_el -> 'lng') is distinct from 'number'
         or pg_catalog.jsonb_typeof(v_el -> 'acc') is distinct from 'number'
         or pg_catalog.jsonb_typeof(v_el -> 't') is distinct from 'string' then
        v_rejected := v_rejected + 1;
      else
        v_pt := (v_el ->> 't')::timestamptz;
        v_la := (v_el ->> 'lat')::double precision;
        v_ln := (v_el ->> 'lng')::double precision;
        v_ac := (v_el ->> 'acc')::double precision;
        v_t := v_t || v_pt;
        v_lat := v_lat || v_la;
        v_lng := v_lng || v_ln;
        v_acc := v_acc || v_ac;
      end if;
    exception when others then
      v_rejected := v_rejected + 1;
    end;
  end loop;

  for v_i in select g from pg_catalog.generate_series(1, coalesce(pg_catalog.cardinality(v_t), 0)) g
              order by v_t[g], g loop
    v_ok := v_lat[v_i] between -90 and 90 and v_lng[v_i] between -180 and 180
            and not (abs(v_lat[v_i]) < 0.01 and abs(v_lng[v_i]) < 0.01)
            and v_acc[v_i] >= 0.01 and v_acc[v_i] <= 200
            and v_t[v_i] <= now() + interval '60 seconds'
            and v_t[v_i] >= now() - interval '12 hours'
            and v_t[v_i] >= v_start
            and (v_end is null or v_t[v_i] <= v_end);

    if v_ok then
      select 1 into v_inserted from public.location_pings p
       where p.officer_id = p_officer and p.source = p_source
         and p.recorded_at > v_t[v_i] - interval '25 seconds'
         and p.recorded_at < v_t[v_i] + interval '25 seconds'
       limit 1;
      if found then
        v_ok := false;
      end if;
    end if;

    if v_ok then
      select p.lat, p.lng, p.recorded_at into v_prev from public.location_pings p
       where p.officer_id = p_officer and p.source = p_source and p.recorded_at <= v_t[v_i]
       order by p.recorded_at desc limit 1;
      if found and public.haversine_m(v_prev.lat, v_prev.lng, v_lat[v_i], v_lng[v_i])
           > 150000.0 / 3600.0 * extract(epoch from v_t[v_i] - v_prev.recorded_at) then
        v_ok := false;
      end if;
    end if;

    if v_ok then
      select p.lat, p.lng, p.recorded_at into v_next from public.location_pings p
       where p.officer_id = p_officer and p.source = p_source and p.recorded_at >= v_t[v_i]
       order by p.recorded_at asc limit 1;
      if found and public.haversine_m(v_next.lat, v_next.lng, v_lat[v_i], v_lng[v_i])
           > 150000.0 / 3600.0 * extract(epoch from v_next.recorded_at - v_t[v_i]) then
        v_ok := false;
      end if;
    end if;

    if v_ok then
      insert into public.location_pings (officer_id, lat, lng, accuracy_m, recorded_at, source, device_id)
      values (p_officer, v_lat[v_i], v_lng[v_i], v_acc[v_i]::real, v_t[v_i], p_source, p_device)
      on conflict do nothing;
      get diagnostics v_inserted = row_count;
      if v_inserted = 1 then
        v_accepted := v_accepted + 1;
      else
        v_rejected := v_rejected + 1;
      end if;
    else
      v_rejected := v_rejected + 1;
    end if;
  end loop;

  return pg_catalog.jsonb_build_object('accepted', v_accepted, 'rejected', v_rejected, 'tracking', v_end is null);
end
$$;
revoke execute on function public._insert_pings(uuid, jsonb, text, uuid) from public, anon, authenticated;

-- 21:00 IST today. A function so tests can fake the clock.
create or replace function public._tracker_cutoff() returns timestamptz
  language sql stable set search_path = '' as
$$ select (public.ist_today()::timestamp + interval '21 hours') at time zone 'Asia/Kolkata' $$;
revoke execute on function public._tracker_cutoff() from public, anon, authenticated;

-- Officer is active, today's attendance started and not ended, and before 21:00 IST.
create or replace function public._tracker_track(p_officer uuid) returns boolean
  language sql stable security definer set search_path = '' as
$$
  select pg_catalog.now() < public._tracker_cutoff()
     and exists (select 1 from public.profiles p
                  where p.id = p_officer and p.role = 'officer' and p.active)
     and exists (select 1 from public.attendance a
                  where a.officer_id = p_officer and a.work_date = public.ist_today()
                    and a.work_started_at is not null and a.work_ended_at is null)
$$;
revoke execute on function public._tracker_track(uuid) from public, anon, authenticated;

create or replace function public.pair_device(p_device_id uuid, p_challenge text) returns void
  language plpgsql security definer set search_path = '' as
$$
begin
  if not public.is_active_officer() then
    raise exception using errcode = 'P0001', message = 'not_officer';
  end if;
  if p_device_id is null or p_challenge is null or p_challenge !~ '^[A-Za-z0-9_-]{43}$' then
    raise exception using errcode = 'P0001', message = 'bad_input';
  end if;
  insert into public.tracker_devices (device_id, officer_id, challenge, challenge_expires_at)
  values (p_device_id, auth.uid(), p_challenge, pg_catalog.now() + interval '10 minutes')
  on conflict (device_id) do update
    set officer_id = excluded.officer_id,
        challenge = excluded.challenge,
        challenge_expires_at = excluded.challenge_expires_at,
        token_hash = null, paired_at = null, revoked_at = null;
end
$$;
revoke execute on function public.pair_device(uuid, text) from public, anon;
grant  execute on function public.pair_device(uuid, text) to authenticated;

create or replace function public.claim_tracker(p_device_id uuid, p_challenge text, p_token_hash text)
  returns boolean
  language plpgsql security definer set search_path = '' as
$$
declare
  v_n int;
begin
  update public.tracker_devices d
     set token_hash = p_token_hash, paired_at = pg_catalog.now(),
         challenge = null, challenge_expires_at = null
   where d.device_id = p_device_id and d.challenge = p_challenge
     and d.challenge_expires_at > pg_catalog.now() and d.token_hash is null
     and p_token_hash is not null;
  get diagnostics v_n = row_count;
  return v_n = 1;
exception when others then
  return false;
end
$$;
revoke execute on function public.claim_tracker(uuid, text, text) from public;
grant  execute on function public.claim_tracker(uuid, text, text) to anon, authenticated;

create or replace function public.tracker_status(p_token_hash text) returns jsonb
  language plpgsql security definer set search_path = '' as
$$
declare
  v_officer uuid;
  v_name    text;
begin
  select d.officer_id, p.full_name into v_officer, v_name
    from public.tracker_devices d
    join public.profiles p on p.id = d.officer_id and p.role = 'officer' and p.active
   where d.token_hash = p_token_hash and d.revoked_at is null;
  if v_officer is null then
    return null;
  end if;
  update public.tracker_devices set last_seen_at = pg_catalog.now() where token_hash = p_token_hash;
  return pg_catalog.jsonb_build_object(
    'track', public._tracker_track(v_officer),
    'until', pg_catalog.to_char(public.ist_today(), 'YYYY-MM-DD') || 'T21:00:00+05:30',
    'name', v_name);
end
$$;
revoke execute on function public.tracker_status(text) from public;
grant  execute on function public.tracker_status(text) to anon, authenticated;

create or replace function public.tracker_add_pings(p_token_hash text, p_points jsonb) returns jsonb
  language plpgsql security definer set search_path = '' as
$$
declare
  v_officer uuid;
  v_device  uuid;
  v_res     jsonb;
  v_mapped  jsonb;
begin
  select d.device_id, d.officer_id into v_device, v_officer
    from public.tracker_devices d
    join public.profiles p on p.id = d.officer_id and p.role = 'officer' and p.active
   where d.token_hash = p_token_hash and d.revoked_at is null;
  if v_device is null then
    raise exception using errcode = 'P0001', message = 'bad_token';
  end if;
  update public.tracker_devices set last_seen_at = pg_catalog.now() where device_id = v_device;

  -- contract keys (accuracy, recorded_at) to the keys _insert_pings reads (acc, t)
  if p_points is not null and pg_catalog.jsonb_typeof(p_points) = 'array' then
    select coalesce(pg_catalog.jsonb_agg(
             case when pg_catalog.jsonb_typeof(e.value) = 'object'
                  then pg_catalog.jsonb_build_object(
                         'lat', e.value -> 'lat', 'lng', e.value -> 'lng',
                         'acc', e.value -> 'accuracy', 't', e.value -> 'recorded_at')
                  else e.value end order by e.ord), '[]'::jsonb)
      into v_mapped
      from pg_catalog.jsonb_array_elements(p_points) with ordinality e(value, ord);
  else
    v_mapped := p_points;
  end if;

  if pg_catalog.now() >= public._tracker_cutoff() then
    return pg_catalog.jsonb_build_object('accepted', 0, 'track', false);
  end if;
  v_res := public._insert_pings(v_officer, v_mapped, 'app', v_device);
  return pg_catalog.jsonb_build_object('accepted', (v_res ->> 'accepted')::int,
                                       'track', public._tracker_track(v_officer));
end
$$;
revoke execute on function public.tracker_add_pings(text, jsonb) from public;
grant  execute on function public.tracker_add_pings(text, jsonb) to anon, authenticated;

-- True when, in the last 10 minutes, a web ping and an app ping are within 120 s of each other and more
-- than 200 m apart. Security invoker (the view's RLS applies). A function, not inline view SQL, so the
-- view does not depend on haversine_m and 004 stays re-runnable.
create or replace function public._location_mismatch(p_officer uuid) returns boolean
  language sql stable set search_path = '' as
$$
  select exists (
    select 1
    from public.location_pings w
    join public.location_pings ap
      on ap.officer_id = w.officer_id and ap.source = 'app'
     and ap.recorded_at between w.recorded_at - interval '120 seconds' and w.recorded_at + interval '120 seconds'
    where w.officer_id = p_officer and w.source = 'web'
      and w.recorded_at >= pg_catalog.now() - interval '10 minutes'
      and ap.recorded_at >= pg_catalog.now() - interval '10 minutes'
      and public.haversine_m(w.lat, w.lng, ap.lat, ap.lng) > 200
  )
$$;
revoke execute on function public._location_mismatch(uuid) from public, anon;
grant  execute on function public._location_mismatch(uuid) to authenticated;

drop view if exists public.employee_today_v;
create view public.employee_today_v with (security_invoker = true) as
select
  p.id,
  p.username::text as username,
  p.full_name,
  p.hq,
  p.active,
  a.id as attendance_id,
  a.beat,
  a.distributor_name,
  a.joint_working,
  a.joint_role,
  a.joint_name,
  a.checked_in_at,
  a.work_started_at,
  a.work_ended_at,
  ph.path as selfie_path,
  coalesce(vs.visits_today, 0)::int as visits_today,
  coalesce(vs.orders_today, 0)::int as orders_today,
  lp.lat as last_lat,
  lp.lng as last_lng,
  lp.recorded_at as last_seen,
  case
    when a.id is null then 'not_checked_in'
    when a.work_ended_at is not null then 'finished'
    when a.work_started_at is not null then 'working'
    else 'checked_in'
  end as status,
  case
    when a.id is not null and a.work_started_at is not null and a.work_ended_at is null
         and (lp.recorded_at is null or pg_catalog.now() - lp.recorded_at > interval '300 seconds')
    then coalesce(lp.recorded_at, a.work_started_at)
  end as location_off_since,
  public._location_mismatch(p.id) as location_mismatch
from public.profiles p
left join public.attendance a
  on a.officer_id = p.id and a.work_date = public.ist_today()
left join public.photos ph
  on ph.attendance_id = a.id and ph.kind = 'checkin_selfie'
left join lateral (
  select pg_catalog.count(*) as visits_today,
         pg_catalog.count(*) filter (where v.outcome = 'order') as orders_today
  from public.visits v
  where v.attendance_id = a.id
) vs on true
left join lateral (
  select l.lat, l.lng, l.recorded_at
  from public.location_pings l
  where l.officer_id = p.id
    and l.recorded_at >= (public.ist_today()::timestamp at time zone 'Asia/Kolkata')
  order by l.recorded_at desc, l.id desc
  limit 1
) lp on true
where p.role = 'officer';

revoke all on public.employee_today_v from public, anon, authenticated;
grant select on public.employee_today_v to authenticated;

commit;
