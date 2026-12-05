-- 013_fx1.sql: audit round 1 fixes (reports for deactivated officers, auto_reports backfill, order_totals_today).
begin;

-- One row per officer who is active or worked that day. Admin only.
create or replace function public.reports_for_day(p_date date)
  returns table (
    officer_id      uuid,
    username        text,
    full_name       text,
    hq              text,
    attendance_id   uuid,
    checked_in_at   timestamptz,
    work_started_at timestamptz,
    work_ended_at   timestamptz,
    report_id       uuid,
    sent_via        public.report_via,
    sent_at         timestamptz,
    read_at         timestamptz,
    summary         jsonb,
    status          text
  )
  language plpgsql stable security definer set search_path = '' as
$$
begin
  if not public.is_admin() then
    raise exception using errcode = 'P0001', message = 'not_admin';
  end if;

  return query
  select p.id, p.username::text, p.full_name, p.hq,
         a.id, a.checked_in_at, a.work_started_at, a.work_ended_at,
         r.id, r.sent_via, r.sent_at, r.read_at, r.summary,
         case
           when r.id is not null and r.sent_via = 'auto' then 'auto_sent'
           when r.id is not null then 'sent'
           when a.id is null then 'not_checked_in'
           when a.work_started_at is not null then 'working'
           else 'checked_in'
         end
    from public.profiles p
    left join public.attendance a on a.officer_id = p.id and a.work_date = p_date
    left join public.daily_reports r on r.officer_id = p.id and r.work_date = p_date
   where p.role = 'officer' and (p.active or a.id is not null or r.id is not null)
   order by p.full_name, p.id;
end
$$;
revoke execute on function public.reports_for_day(date) from public, anon;
grant  execute on function public.reports_for_day(date) to authenticated;

-- Cron / service only. Builds 'auto' reports for every attendance of IST today and yesterday (backfills a missed run) that has no report; ends started days, a check-in-only day gets zero visits and km.
-- The attendance row lock serialises with finish_work; the report check is repeated under the lock.
create or replace function public.auto_reports()
  returns int
  language plpgsql security definer set search_path = '' as
$$
declare
  v_att   record;
  v_count int := 0;
begin
  for v_att in
    select a.id, a.officer_id, a.work_date
      from public.attendance a
     where a.work_date between public.ist_today() - 1 and public.ist_today()
       and not exists (select 1 from public.daily_reports r
                        where r.officer_id = a.officer_id and r.work_date = a.work_date)
  loop
    begin
      perform 1 from public.attendance a where a.id = v_att.id for update;
      if not exists (select 1 from public.daily_reports r
                      where r.officer_id = v_att.officer_id and r.work_date = v_att.work_date) then
        update public.attendance
           set work_ended_at = coalesce(work_ended_at, pg_catalog.now())
         where id = v_att.id and work_started_at is not null;
        perform public.build_daily_report(v_att.officer_id, v_att.work_date, 'auto');
        v_count := v_count + 1;
      end if;
    exception when others then
      raise warning 'auto_reports failed for officer %: %', v_att.officer_id, sqlerrm;
    end;
  end loop;
  return v_count;
end
$$;
revoke execute on function public.auto_reports() from public, anon, authenticated, service_role;

-- Today's (IST) order value per officer, summed in SQL so PostgREST's row cap cannot cut it. Admin only.
create or replace function public.order_totals_today()
  returns table (officer_id uuid, order_value numeric)
  language plpgsql stable security definer set search_path = '' as
$$
begin
  if not public.is_admin() then
    raise exception using errcode = 'P0001', message = 'not_admin';
  end if;

  return query
  select v.officer_id, pg_catalog.sum(v.order_value)
    from public.visits v
   where v.outcome = 'order'
     and (v.created_at at time zone 'Asia/Kolkata')::date = public.ist_today()
   group by v.officer_id;
end
$$;
revoke execute on function public.order_totals_today() from public, anon;
grant  execute on function public.order_totals_today() to authenticated;

commit;
