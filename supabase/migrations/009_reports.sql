-- 009_reports.sql: reports_for_day, mark_report_read, auto_reports and the 21:00 IST cron job (T3.5a).
begin;

drop function if exists public.reports_for_day(date);
drop function if exists public.mark_report_read(uuid);
drop function if exists public.auto_reports();

-- One row per active officer for the day. Admin only.
create function public.reports_for_day(p_date date)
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
   where p.role = 'officer' and p.active
   order by p.full_name, p.id;
end
$$;
revoke execute on function public.reports_for_day(date) from public, anon;
grant  execute on function public.reports_for_day(date) to authenticated;

-- Sets read_at once; repeat calls keep the first value.
create function public.mark_report_read(p_id uuid)
  returns jsonb
  language plpgsql security definer set search_path = '' as
$$
declare
  v_row public.daily_reports%rowtype;
begin
  if not public.is_admin() then
    raise exception using errcode = 'P0001', message = 'not_admin';
  end if;

  update public.daily_reports
     set read_at = coalesce(read_at, pg_catalog.now())
   where id = p_id
  returning * into v_row;
  if not found then
    raise exception using errcode = 'P0001', message = 'not_found';
  end if;

  return pg_catalog.to_jsonb(v_row);
end
$$;
revoke execute on function public.mark_report_read(uuid) from public, anon;
grant  execute on function public.mark_report_read(uuid) to authenticated;

-- Cron / service only. Ends today's started days that have no report and builds 'auto' reports.
-- The attendance row lock serialises with finish_work; the report check is repeated under the lock.
create function public.auto_reports()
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
     where a.work_date = public.ist_today()
       and a.work_started_at is not null
       and not exists (select 1 from public.daily_reports r
                        where r.officer_id = a.officer_id and r.work_date = a.work_date)
  loop
    begin
      perform 1 from public.attendance a where a.id = v_att.id for update;
      if not exists (select 1 from public.daily_reports r
                      where r.officer_id = v_att.officer_id and r.work_date = v_att.work_date) then
        update public.attendance
           set work_ended_at = coalesce(work_ended_at, pg_catalog.now())
         where id = v_att.id;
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

-- Try to enable pg_cron (Supabase allows it; the local test cluster does not have it).
do $$
begin
  create extension if not exists pg_cron;
exception when others then
  raise notice 'pg_cron unavailable: %', sqlerrm;
end
$$;

-- 21:00 IST = 15:30 UTC. Only where pg_cron is installed (Supabase: enable the extension first).
do $$
begin
  if exists (select 1 from pg_catalog.pg_extension where extname = 'pg_cron')
     and pg_catalog.to_regclass('cron.job') is not null then
    perform cron.unschedule(j.jobid) from cron.job j where j.jobname = 'fa-auto-reports';
    perform cron.schedule('fa-auto-reports', '30 15 * * *', 'select public.auto_reports()');
  else
    raise notice 'pg_cron not installed: fa-auto-reports not scheduled';
  end if;
end
$$;

commit;
