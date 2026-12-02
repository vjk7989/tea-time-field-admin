-- 012_retention.sql: 30-day location_pings retention (T4.1). Touches no other table.
begin;

drop function if exists public.purge_old_pings();

-- Cron / service only. Returns the number of deleted pings.
create function public.purge_old_pings()
  returns int
  language plpgsql security definer set search_path = '' as
$$
declare
  v_n int;
begin
  delete from public.location_pings p
   where p.recorded_at < pg_catalog.now() - interval '30 days';
  get diagnostics v_n = row_count;
  return v_n;
end
$$;
revoke execute on function public.purge_old_pings() from public, anon, authenticated, service_role;

-- Try to enable pg_cron (Supabase allows it; the local test cluster does not have it).
do $$
begin
  create extension if not exists pg_cron;
exception when others then
  raise notice 'pg_cron unavailable: %', sqlerrm;
end
$$;

-- 20:15 UTC daily. Only where pg_cron is installed.
do $$
begin
  if exists (select 1 from pg_catalog.pg_extension where extname = 'pg_cron')
     and pg_catalog.to_regclass('cron.job') is not null then
    perform cron.unschedule(j.jobid) from cron.job j where j.jobname = 'fa-ping-retention';
    perform cron.schedule('fa-ping-retention', '15 20 * * *', 'select public.purge_old_pings()');
  else
    raise notice 'pg_cron not installed: fa-ping-retention not scheduled';
  end if;
end
$$;

commit;
