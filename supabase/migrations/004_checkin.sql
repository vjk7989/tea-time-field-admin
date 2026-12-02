-- 004_checkin.sql: check-in, start work, ping table prep (T2.1a).
begin;

alter table public.photos add column if not exists ping_distance_m real;

alter table public.location_pings
  add column if not exists source text not null default 'web';
alter table public.location_pings drop constraint if exists location_pings_source_check;
alter table public.location_pings
  add constraint location_pings_source_check check (source in ('web', 'app'));
create unique index if not exists location_pings_officer_source_recorded_uq
  on public.location_pings (officer_id, source, recorded_at);

drop function if exists public.haversine_m(double precision, double precision, double precision, double precision);
create function public.haversine_m(lat1 double precision, lng1 double precision,
                                   lat2 double precision, lng2 double precision)
  returns double precision
  language sql immutable strict parallel safe set search_path = '' as
$$
  select 2 * 6371000.0 * pg_catalog.asin(least(1.0, pg_catalog.sqrt(
    pg_catalog.power(pg_catalog.sin(pg_catalog.radians(lat2 - lat1) / 2), 2) +
    pg_catalog.cos(pg_catalog.radians(lat1)) * pg_catalog.cos(pg_catalog.radians(lat2))
      * pg_catalog.power(pg_catalog.sin(pg_catalog.radians(lng2 - lng1) / 2), 2))))
$$;
revoke execute on function public.haversine_m(double precision, double precision, double precision, double precision) from public, anon;
grant  execute on function public.haversine_m(double precision, double precision, double precision, double precision) to authenticated;

drop function if exists public.check_in(text, text, boolean, public.joint_role, text, double precision, double precision, real, timestamptz, text);
create function public.check_in(
  p_beat text, p_distributor text, p_joint_working boolean,
  p_joint_role public.joint_role, p_joint_name text,
  p_lat double precision, p_lng double precision, p_accuracy real,
  p_taken_at timestamptz, p_selfie_path text)
  returns uuid
  language plpgsql security definer set search_path = '' as
$$
declare
  v_uid   uuid := auth.uid();
  v_beat  text := pg_catalog.regexp_replace(p_beat, '^\s+|\s+$', '', 'g');
  v_dist  text := pg_catalog.regexp_replace(p_distributor, '^\s+|\s+$', '', 'g');
  v_jname text := pg_catalog.regexp_replace(p_joint_name, '^\s+|\s+$', '', 'g');
  v_jrole public.joint_role;
  v_att   uuid;
begin
  if not public.is_active_officer() then
    raise exception using errcode = 'P0001', message = 'not_officer';
  end if;
  if v_beat is null or char_length(v_beat) not between 1 and 80
     or v_dist is null or char_length(v_dist) not between 1 and 80
     or p_joint_working is null then
    raise exception using errcode = 'P0001', message = 'bad_input';
  end if;
  if p_joint_working then
    if p_joint_role is null or v_jname is null or char_length(v_jname) not between 1 and 60 then
      raise exception using errcode = 'P0001', message = 'bad_input';
    end if;
    v_jrole := p_joint_role;
  else
    v_jrole := null;
    v_jname := null;
  end if;
  if p_lat is null or p_lng is null or p_accuracy is null or p_taken_at is null
     or p_lat not between -90 and 90 or p_lng not between -180 and 180
     or (abs(p_lat) < 0.01 and abs(p_lng) < 0.01)
     or p_accuracy <= 0 or p_accuracy > 100
     or p_taken_at < now() - interval '10 minutes'
     or p_taken_at > now() + interval '60 seconds' then
    raise exception using errcode = 'P0001', message = 'bad_input';
  end if;
  if p_selfie_path is null
     or p_selfie_path !~ ('^checkin-selfies/' || v_uid::text || '/' || pg_catalog.to_char(public.ist_today(), 'YYYY-MM-DD')
                                  || '/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.jpg$') then
    raise exception using errcode = 'P0001', message = 'bad_path';
  end if;
  if not exists (select 1 from storage.objects o
                 where o.bucket_id = 'checkin-selfies'
                   and o.name = substr(p_selfie_path, char_length('checkin-selfies/') + 1)
                   and o.created_at >= now() - interval '10 minutes') then
    raise exception using errcode = 'P0001', message = 'missing_object';
  end if;
  if exists (select 1 from public.attendance a
             where a.officer_id = v_uid and a.work_date = public.ist_today()) then
    raise exception using errcode = 'P0001', message = 'already_checked_in';
  end if;

  begin
    insert into public.attendance (officer_id, work_date, beat, distributor_name,
                                   joint_working, joint_role, joint_name,
                                   checkin_lat, checkin_lng)
    values (v_uid, public.ist_today(), v_beat, v_dist,
            p_joint_working, v_jrole, v_jname, p_lat, p_lng)
    returning id into v_att;
  exception when unique_violation then
    raise exception using errcode = 'P0001', message = 'already_checked_in';
  end;

  insert into public.photos (officer_id, kind, attendance_id, path, lat, lng, accuracy_m, taken_at)
  values (v_uid, 'checkin_selfie', v_att, p_selfie_path, p_lat, p_lng, p_accuracy, p_taken_at);

  return v_att;
end
$$;
revoke execute on function public.check_in(text, text, boolean, public.joint_role, text, double precision, double precision, real, timestamptz, text) from public, anon;
grant  execute on function public.check_in(text, text, boolean, public.joint_role, text, double precision, double precision, real, timestamptz, text) to authenticated;

drop function if exists public.start_work(double precision, double precision, real, timestamptz);
create function public.start_work(
  p_lat double precision, p_lng double precision, p_accuracy real, p_fix_at timestamptz)
  returns timestamptz
  language plpgsql security definer set search_path = '' as
$$
declare
  v_uid     uuid := auth.uid();
  v_att     public.attendance%rowtype;
  v_started timestamptz;
begin
  if not public.is_active_officer() then
    raise exception using errcode = 'P0001', message = 'not_officer';
  end if;

  select * into v_att from public.attendance a
   where a.officer_id = v_uid and a.work_date = public.ist_today()
   for update;
  if not found then
    raise exception using errcode = 'P0001', message = 'not_checked_in';
  end if;
  if v_att.work_ended_at is not null then
    raise exception using errcode = 'P0001', message = 'day_finished';
  end if;
  if v_att.work_started_at is not null then
    return v_att.work_started_at;
  end if;

  if p_lat is null or p_lng is null or p_accuracy is null or p_fix_at is null
     or p_lat not between -90 and 90 or p_lng not between -180 and 180
     or (abs(p_lat) < 0.01 and abs(p_lng) < 0.01)
     or p_accuracy <= 0 or p_accuracy > 100
     or p_fix_at < now() - interval '120 seconds'
     or p_fix_at > now() + interval '60 seconds' then
    raise exception using errcode = 'P0001', message = 'bad_input';
  end if;

  update public.attendance
     set work_started_at = now()
   where id = v_att.id
   returning work_started_at into v_started;

  insert into public.location_pings (officer_id, lat, lng, accuracy_m, recorded_at, source)
  values (v_uid, p_lat, p_lng, p_accuracy, p_fix_at, 'web')
  on conflict do nothing;

  return v_started;
end
$$;
revoke execute on function public.start_work(double precision, double precision, real, timestamptz) from public, anon;
grant  execute on function public.start_work(double precision, double precision, real, timestamptz) to authenticated;

commit;
