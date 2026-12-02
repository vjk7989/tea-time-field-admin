-- 008_employee_view.sql: public.employee_today_v (T3.1a).
-- security_invoker: the caller's RLS applies (officer: own row only; admin: all rows).
-- Exposes no phone data, token hashes or device ids. selfie_path is the check-in selfie only.
-- Location is "off" while working when the last ping today is missing or older than 300 s.
begin;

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
  end as location_off_since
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
