-- 007_daily_report.sql: build_daily_report and finish_work (T2.5a).
begin;

drop function if exists public.finish_work();
drop function if exists public.build_daily_report(uuid, date, public.report_via);

-- Idempotent builder. Not callable by any API role (finish_work / the 9 PM job call it).
create function public.build_daily_report(p_officer uuid, p_date date, p_via public.report_via)
  returns jsonb
  language plpgsql security definer set search_path = '' as
$$
declare
  v_att     public.attendance%rowtype;
  v_from    timestamptz;
  v_to      timestamptz;
  v_km      numeric;
  v_visits  int;
  v_orders  int;
  v_value   numeric;
  v_first   timestamptz;
  v_last    timestamptz;
  v_list    jsonb;
  v_sum     jsonb;
  v_row     public.daily_reports%rowtype;
begin
  select a.* into v_att from public.attendance a
   where a.officer_id = p_officer and a.work_date = p_date;
  if not found then
    raise exception using errcode = 'P0001', message = 'no_attendance';
  end if;

  -- IST day window, fixed +05:30 offset
  v_from := (p_date::timestamp at time zone 'UTC') - interval '5 hours 30 minutes';
  v_to   := v_from + interval '1 day';

  -- km: own pings of every source, accuracy <= 100, time-ordered, never across gaps > 300 s
  select coalesce(pg_catalog.round(pg_catalog.sum(s.d)::numeric / 1000.0, 1), 0) into v_km
    from (
      select case
               when p.recorded_at - pg_catalog.lag(p.recorded_at) over w <= interval '300 seconds'
               then public.haversine_m(pg_catalog.lag(p.lat) over w, pg_catalog.lag(p.lng) over w, p.lat, p.lng)
             end as d
        from public.location_pings p
       where p.officer_id = p_officer
         and p.accuracy_m <= 100
         and p.recorded_at >= v_from and p.recorded_at < v_to
      window w as (order by p.recorded_at, p.id)
    ) s;

  select pg_catalog.count(*)::int,
         (pg_catalog.count(*) filter (where v.outcome = 'order'))::int,
         coalesce(pg_catalog.sum(v.order_value) filter (where v.outcome = 'order'), 0),
         pg_catalog.min(v.created_at),
         pg_catalog.max(v.created_at),
         coalesce(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
           'at', v.created_at, 'shop_name', sh.name, 'shopkeeper_name', sh.shopkeeper_name,
           'outcome', v.outcome, 'order_value', v.order_value) order by v.created_at, v.id),
           '[]'::jsonb)
    into v_visits, v_orders, v_value, v_first, v_last, v_list
    from public.visits v
    join public.shops sh on sh.id = v.shop_id
   where v.attendance_id = v_att.id;

  v_sum := pg_catalog.jsonb_build_object(
    'beat', v_att.beat,
    'distributor_name', v_att.distributor_name,
    'joint_working', v_att.joint_working,
    'joint_role', v_att.joint_role,
    'joint_name', v_att.joint_name,
    'checked_in_at', v_att.checked_in_at,
    'work_started_at', v_att.work_started_at,
    'work_ended_at', v_att.work_ended_at,
    'visits', v_visits,
    'orders', v_orders,
    'order_value', v_value,
    'km', v_km,
    'first_visit_at', v_first,
    'last_visit_at', v_last,
    'visit_list', v_list);

  insert into public.daily_reports (officer_id, work_date, summary, sent_via)
  values (p_officer, p_date, v_sum, p_via)
  on conflict (officer_id, work_date) do nothing
  returning * into v_row;

  if not found then
    select r.* into v_row from public.daily_reports r
     where r.officer_id = p_officer and r.work_date = p_date;
  end if;

  return pg_catalog.to_jsonb(v_row);
end
$$;
revoke execute on function public.build_daily_report(uuid, date, public.report_via) from public, anon, authenticated, service_role;

create function public.finish_work()
  returns jsonb
  language plpgsql security definer set search_path = '' as
$$
declare
  v_uid uuid := auth.uid();
  v_att public.attendance%rowtype;
  v_rep jsonb;
begin
  if not public.is_active_officer() then
    raise exception using errcode = 'P0001', message = 'not_officer';
  end if;

  select a.* into v_att from public.attendance a
   where a.officer_id = v_uid and a.work_date = public.ist_today()
   for update;
  if not found or v_att.work_started_at is null then
    raise exception using errcode = 'P0001', message = 'not_started';
  end if;

  if v_att.work_ended_at is not null then
    -- repeat call: return the existing report, never a second row
    select pg_catalog.to_jsonb(r) into v_rep from public.daily_reports r
     where r.officer_id = v_uid and r.work_date = v_att.work_date;
    if v_rep is null then
      raise exception using errcode = 'P0001', message = 'day_finished';
    end if;
    return v_rep;
  end if;

  update public.attendance
     set work_ended_at = coalesce(work_ended_at, pg_catalog.now())
   where id = v_att.id;

  return public.build_daily_report(v_uid, v_att.work_date, 'finish');
end
$$;
revoke execute on function public.finish_work() from public, anon;
grant  execute on function public.finish_work() to authenticated;

commit;
