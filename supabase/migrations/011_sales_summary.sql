-- 011_sales_summary.sql: sales_summary(p_from, p_to, p_officer) (T3.7a). Admin only.
-- SECURITY INVOKER on purpose (spec): the caller's RLS applies on top of the explicit admin check.
-- Window = IST days p_from..p_to inclusive (Asia/Kolkata, fixed +05:30). Only visits owned by profiles
-- with role 'officer' count, like analytics(). Officer matching by name happens in the app; this takes an id.
begin;

drop function if exists public.sales_summary(date, date, uuid);

create function public.sales_summary(p_from date, p_to date, p_officer uuid default null)
  returns jsonb
  language plpgsql stable security invoker set search_path = '' as
$$
declare
  v_start  timestamptz;
  v_end    timestamptz;
  v_visits int;
  v_orders int;
  v_value  numeric;
  v_shops  int;
  v_per    jsonb;
  v_out    jsonb;
begin
  if not public.is_admin() then
    raise exception using errcode = 'P0001', message = 'not_admin';
  end if;
  if p_from is null or p_to is null
     or p_from > p_to
     or p_to > public.ist_today()
     or p_from < date '2020-01-01'
     or p_to - p_from + 1 > 731 then
    raise exception using errcode = 'P0001', message = 'bad_input';
  end if;

  v_start := p_from::timestamp at time zone 'Asia/Kolkata';
  v_end   := (p_to + 1)::timestamp at time zone 'Asia/Kolkata';

  select pg_catalog.count(*)::int,
         (pg_catalog.count(*) filter (where v.outcome = 'order'))::int,
         coalesce(pg_catalog.sum(v.order_value) filter (where v.outcome = 'order'), 0)
    into v_visits, v_orders, v_value
    from public.visits v
    join public.profiles p on p.id = v.officer_id and p.role = 'officer'
   where v.created_at >= v_start and v.created_at < v_end
     and (p_officer is null or v.officer_id = p_officer);

  select pg_catalog.count(*)::int into v_shops
    from public.shops sh
   where sh.created_at >= v_start and sh.created_at < v_end
     and (p_officer is null or sh.created_by = p_officer)
     and (p_officer is null
          or sh.created_by in (select q.id from public.profiles q where q.role = 'officer'));

  v_out := pg_catalog.jsonb_build_object(
    'from', p_from, 'to', p_to,
    'visits', v_visits, 'orders', v_orders, 'order_value', v_value,
    'conversion', case when v_visits = 0 then 0 else pg_catalog.round(v_orders::numeric / v_visits, 4) end,
    'new_shops', v_shops);

  if p_officer is null then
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
    v_out := v_out || pg_catalog.jsonb_build_object('per_officer', v_per);
  end if;

  return v_out;
end
$$;
revoke execute on function public.sales_summary(date, date, uuid) from public, anon;
grant  execute on function public.sales_summary(date, date, uuid) to authenticated;

commit;
