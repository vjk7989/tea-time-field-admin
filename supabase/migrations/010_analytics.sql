-- 010_analytics.sql: analytics(p_days) (T3.6a). Admin only. The window is the last p_days IST days
-- including today (IST = Asia/Kolkata, fixed +05:30, no DST).
begin;

drop function if exists public.analytics(int);

create function public.analytics(p_days int)
  returns jsonb
  language plpgsql stable security definer set search_path = '' as
$$
declare
  v_to    date;
  v_from  date;
  v_start timestamptz;
  v_end   timestamptz;
  v_per   jsonb;
  v_daily jsonb;
  v_shops int;
begin
  if not public.is_admin() then
    raise exception using errcode = 'P0001', message = 'not_admin';
  end if;
  if p_days is null or p_days not in (7, 30, 90) then
    raise exception using errcode = 'P0001', message = 'bad_input';
  end if;

  v_to    := public.ist_today();
  v_from  := v_to - (p_days - 1);
  v_start := v_from::timestamp at time zone 'Asia/Kolkata';
  v_end   := (v_to + 1)::timestamp at time zone 'Asia/Kolkata';

  select coalesce(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
           'officer_id', x.id, 'full_name', x.full_name,
           'visits', x.visits, 'orders', x.orders, 'order_value', x.order_value,
           'conversion', case when x.visits = 0 then 0 else pg_catalog.round(x.orders::numeric / x.visits, 4) end)
           order by x.full_name, x.id), '[]'::jsonb)
    into v_per
    from (
      select p.id, p.full_name,
             pg_catalog.count(v.id)::int as visits,
             (pg_catalog.count(v.id) filter (where v.outcome = 'order'))::int as orders,
             coalesce(pg_catalog.sum(v.order_value) filter (where v.outcome = 'order'), 0) as order_value
        from public.profiles p
        left join public.visits v
          on v.officer_id = p.id and v.created_at >= v_start and v.created_at < v_end
       where p.role = 'officer' and (p.active or v.id is not null)
       group by p.id, p.full_name
    ) x;

  select pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
           'date', d.day, 'visits', coalesce(s.visits, 0), 'orders', coalesce(s.orders, 0),
           'order_value', coalesce(s.order_value, 0)) order by d.day)
    into v_daily
    from (select g.ts::date as day
            from pg_catalog.generate_series(v_from, v_to, interval '1 day') g(ts)) d
    left join (
      select (v.created_at at time zone 'Asia/Kolkata')::date as day,
             pg_catalog.count(*)::int as visits,
             (pg_catalog.count(*) filter (where v.outcome = 'order'))::int as orders,
             coalesce(pg_catalog.sum(v.order_value) filter (where v.outcome = 'order'), 0) as order_value
        from public.visits v
        join public.profiles p on p.id = v.officer_id and p.role = 'officer'
       where v.created_at >= v_start and v.created_at < v_end
       group by 1
    ) s on s.day = d.day;

  select pg_catalog.count(*)::int into v_shops
    from public.shops sh
   where sh.created_at >= v_start and sh.created_at < v_end;

  return pg_catalog.jsonb_build_object(
    'from', v_from, 'to', v_to, 'days', p_days,
    'per_officer', v_per, 'daily', v_daily, 'new_shops', v_shops);
end
$$;
revoke execute on function public.analytics(int) from public, anon;
grant  execute on function public.analytics(int) to authenticated;

commit;
