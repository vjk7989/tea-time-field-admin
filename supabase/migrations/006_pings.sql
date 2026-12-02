-- 006_pings.sql: add_pings with strict per-source validation (T2.4a).
begin;

drop function if exists public.add_pings(jsonb);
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
      insert into public.location_pings (officer_id, lat, lng, accuracy_m, recorded_at, source)
      values (p_officer, v_lat[v_i], v_lng[v_i], v_acc[v_i]::real, v_t[v_i], p_source)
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

create function public.add_pings(p_points jsonb)
  returns jsonb
  language plpgsql security definer set search_path = '' as
$$
begin
  if not public.is_active_officer() then
    raise exception using errcode = 'P0001', message = 'not_officer';
  end if;
  return public._insert_pings(auth.uid(), p_points, 'web', null);
end
$$;
revoke execute on function public.add_pings(jsonb) from public, anon;
grant  execute on function public.add_pings(jsonb) to authenticated;

commit;
