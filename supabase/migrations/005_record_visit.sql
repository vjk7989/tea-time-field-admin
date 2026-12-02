-- 005_record_visit.sql: record_visit, shop_seen, visits_v (T2.3a).
begin;

create unique index if not exists photos_path_uq on public.photos (path);

drop function if exists public.record_visit(uuid, text, text, text, text, text, double precision, double precision, public.visit_outcome, text, numeric, text, text, jsonb);
create function public.record_visit(
  p_client_key uuid, p_shop_name text, p_shopkeeper_name text, p_area text,
  p_phone_enc text, p_phone_hash text, p_lat double precision, p_lng double precision,
  p_outcome public.visit_outcome, p_order_notes text, p_order_value numeric,
  p_reason text, p_audio_path text, p_photos jsonb)
  returns jsonb
  language plpgsql security definer set search_path = '' as
$$
declare
  v_uid     uuid := auth.uid();
  v_att     public.attendance%rowtype;
  v_ex      public.visits%rowtype;
  v_shop    text := pg_catalog.regexp_replace(p_shop_name, '^\s+|\s+$', '', 'g');
  v_keeper  text := pg_catalog.regexp_replace(p_shopkeeper_name, '^\s+|\s+$', '', 'g');
  v_area    text := nullif(pg_catalog.regexp_replace(p_area, '^\s+|\s+$', '', 'g'), '');
  v_notes   text := pg_catalog.regexp_replace(p_order_notes, '^\s+|\s+$', '', 'g');
  v_reason  text := pg_catalog.regexp_replace(p_reason, '^\s+|\s+$', '', 'g');
  v_folder  text := pg_catalog.to_char(public.ist_today(), 'YYYY-MM-DD');
  v_uuidre  text := '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
  v_el      jsonb;
  v_kinds   text[] := '{}';
  v_paths   text[] := '{}';
  v_kind    text;
  v_path    text;
  v_plat    double precision;
  v_plng    double precision;
  v_pacc    real;
  v_ptaken  timestamptz;
  v_shop_id uuid;
  v_slat    double precision;
  v_slng    double precision;
  v_visit   uuid;
  v_seen_at timestamptz;
  v_seen_by text;
  v_ping    double precision;
  v_con     text;
begin
  if not public.is_active_officer() then
    raise exception using errcode = 'P0001', message = 'not_officer';
  end if;

  select * into v_att from public.attendance a
   where a.officer_id = v_uid and a.work_date = public.ist_today();
  if not found or v_att.work_started_at is null then
    raise exception using errcode = 'P0001', message = 'not_started';
  end if;
  if v_att.work_ended_at is not null then
    raise exception using errcode = 'P0001', message = 'day_finished';
  end if;

  if p_client_key is null then
    raise exception using errcode = 'P0001', message = 'bad_input';
  end if;

  -- Idempotency comes before input and photo validation: a retry may carry stale photos.
  select * into v_ex from public.visits v where v.client_key = p_client_key;
  if found then
    if v_ex.officer_id <> v_uid then
      raise exception using errcode = 'P0001', message = 'client_key_conflict';
    end if;
    v_visit := v_ex.id;
    select v.created_at, pr.full_name into v_seen_at, v_seen_by
      from public.visits v join public.profiles pr on pr.id = v.officer_id
     where v.shop_id = v_ex.shop_id and v.created_at < v_ex.created_at
     order by v.created_at desc limit 1;
    return pg_catalog.jsonb_build_object('visit_id', v_visit, 'duplicate', true,
      'seen_before', case when v_seen_at is null then null
                          else pg_catalog.jsonb_build_object('at', v_seen_at, 'by_name', v_seen_by) end);
  end if;

  if v_shop is null or char_length(v_shop) not between 1 and 80
     or v_keeper is null or char_length(v_keeper) not between 1 and 60
     or (v_area is not null and char_length(v_area) > 120)
     or p_phone_hash is null or p_phone_hash !~ '^[0-9a-f]{64}$'
     or p_phone_enc is null or char_length(p_phone_enc) not between 1 and 500
     or p_outcome is null
     or p_lat is null or p_lng is null
     or p_lat not between -90 and 90 or p_lng not between -180 and 180
     or (abs(p_lat) < 0.01 and abs(p_lng) < 0.01) then
    raise exception using errcode = 'P0001', message = 'bad_input';
  end if;
  if p_outcome = 'order' then
    if v_notes is null or char_length(v_notes) not between 1 and 1000
       or (p_order_value is not null and p_order_value not between 0 and 10000000)
       or v_reason is not null then
      raise exception using errcode = 'P0001', message = 'bad_input';
    end if;
  else
    v_notes := null;
    if v_reason is not null and v_reason not in ('Price', 'Stock full', 'Owner absent', 'Other') then
      raise exception using errcode = 'P0001', message = 'bad_input';
    end if;
  end if;

  -- Photos: exactly three distinct kinds, own uid, today's IST folder, existing recent objects.
  if p_photos is null or pg_catalog.jsonb_typeof(p_photos) <> 'array'
     or pg_catalog.jsonb_array_length(p_photos) <> 3 then
    raise exception using errcode = 'P0001', message = 'bad_photos';
  end if;
  for v_el in select e from pg_catalog.jsonb_array_elements(p_photos) as t(e) loop
    begin
      if pg_catalog.jsonb_typeof(v_el) <> 'object'
         or pg_catalog.jsonb_typeof(v_el->'kind') is distinct from 'string'
         or pg_catalog.jsonb_typeof(v_el->'path') is distinct from 'string'
         or pg_catalog.jsonb_typeof(v_el->'lat') is distinct from 'number'
         or pg_catalog.jsonb_typeof(v_el->'lng') is distinct from 'number'
         or pg_catalog.jsonb_typeof(v_el->'accuracy_m') is distinct from 'number'
         or pg_catalog.jsonb_typeof(v_el->'taken_at') is distinct from 'string' then
        raise exception using errcode = 'P0001', message = 'bad_photos';
      end if;
      v_kind   := v_el->>'kind';
      v_path   := v_el->>'path';
      v_plat   := (v_el->>'lat')::double precision;
      v_plng   := (v_el->>'lng')::double precision;
      v_pacc   := (v_el->>'accuracy_m')::real;
      v_ptaken := (v_el->>'taken_at')::timestamptz;
    exception when others then
      raise exception using errcode = 'P0001', message = 'bad_photos';
    end;
    if v_kind not in ('shop_front', 'shop_banner', 'shop_selfie')
       or v_kind = any (v_kinds) or v_path = any (v_paths)
       or v_plat not between -90 and 90 or v_plng not between -180 and 180
       or (abs(v_plat) < 0.01 and abs(v_plng) < 0.01)
       or v_pacc <= 0 or v_pacc > 100
       or v_ptaken < now() - interval '30 minutes'
       or v_ptaken > now() + interval '60 seconds'
       or v_path !~ ('^visit-photos/' || v_uid::text || '/' || v_folder || '/' || v_uuidre || '\.jpg$')
       or not exists (select 1 from storage.objects o
                      where o.bucket_id = 'visit-photos'
                        and o.name = substr(v_path, char_length('visit-photos/') + 1)
                        and o.created_at >= now() - interval '30 minutes') then
      raise exception using errcode = 'P0001', message = 'bad_photos';
    end if;
    v_kinds := v_kinds || v_kind;
    v_paths := v_paths || v_path;
  end loop;
  if p_audio_path is not null then
    if p_audio_path !~ ('^visit-audio/' || v_uid::text || '/' || v_folder || '/' || v_uuidre || '\.(webm|m4a)$')
       or not exists (select 1 from storage.objects o
                      where o.bucket_id = 'visit-audio'
                        and o.name = substr(p_audio_path, char_length('visit-audio/') + 1)
                        and o.created_at >= now() - interval '30 minutes') then
      raise exception using errcode = 'P0001', message = 'bad_photos';
    end if;
  end if;

  begin
    -- An existing shop is never overwritten; the no-op update only makes RETURNING work.
    insert into public.shops (name, shopkeeper_name, area, lat, lng, phone_enc, phone_hash, created_by)
    values (v_shop, v_keeper, v_area, p_lat, p_lng, p_phone_enc, p_phone_hash, v_uid)
    on conflict (phone_hash) do update set phone_hash = excluded.phone_hash
    returning id, lat, lng into v_shop_id, v_slat, v_slng;

    select v.created_at, pr.full_name into v_seen_at, v_seen_by
      from public.visits v join public.profiles pr on pr.id = v.officer_id
     where v.shop_id = v_shop_id
     order by v.created_at desc limit 1;

    insert into public.visits (attendance_id, client_key, shop_id, officer_id, audio_path, outcome,
                               order_notes, order_value, not_converted_reason, lat, lng)
    values (v_att.id, p_client_key, v_shop_id, v_uid, p_audio_path, p_outcome,
            v_notes, case when p_outcome = 'order' then p_order_value end, v_reason, p_lat, p_lng)
    returning id into v_visit;
  exception when unique_violation then
    -- Lost a client_key race (or the shop insert raced): treat as a duplicate of the winner.
    select * into v_ex from public.visits v where v.client_key = p_client_key;
    if not found then
      raise;
    end if;
    if v_ex.officer_id <> v_uid then
      raise exception using errcode = 'P0001', message = 'client_key_conflict';
    end if;
    select v.created_at, pr.full_name into v_seen_at, v_seen_by
      from public.visits v join public.profiles pr on pr.id = v.officer_id
     where v.shop_id = v_ex.shop_id and v.created_at < v_ex.created_at
     order by v.created_at desc limit 1;
    return pg_catalog.jsonb_build_object('visit_id', v_ex.id, 'duplicate', true,
      'seen_before', case when v_seen_at is null then null
                          else pg_catalog.jsonb_build_object('at', v_seen_at, 'by_name', v_seen_by) end);
  end;

  for v_el in select e from pg_catalog.jsonb_array_elements(p_photos) as t(e) loop
    v_plat   := (v_el->>'lat')::double precision;
    v_plng   := (v_el->>'lng')::double precision;
    v_ptaken := (v_el->>'taken_at')::timestamptz;
    -- Only the caller's own pings, nearest in time within +-10 min.
    select public.haversine_m(v_plat, v_plng, lp.lat, lp.lng) into v_ping
      from public.location_pings lp
     where lp.officer_id = v_uid
       and lp.recorded_at between v_ptaken - interval '10 minutes' and v_ptaken + interval '10 minutes'
     order by abs(extract(epoch from (lp.recorded_at - v_ptaken))), lp.recorded_at
     limit 1;
    begin
    insert into public.photos (officer_id, kind, visit_id, path, lat, lng, accuracy_m, taken_at,
                               distance_from_shop_m, ping_distance_m)
    values (v_uid, (v_el->>'kind')::public.photo_kind, v_visit, v_el->>'path', v_plat, v_plng,
            (v_el->>'accuracy_m')::real, v_ptaken,
            case when v_slat is not null and v_slng is not null
                 then public.haversine_m(v_plat, v_plng, v_slat, v_slng)
                 else public.haversine_m(v_plat, v_plng, p_lat, p_lng) end,
            v_ping);
    exception when unique_violation then
      get stacked diagnostics v_con = constraint_name;
      -- A storage object can back only one photo (photos_path_uq); other violations propagate.
      if v_con = 'photos_path_uq' then
        raise exception using errcode = 'P0001', message = 'bad_photos';
      end if;
      raise;
    end;
  end loop;

  return pg_catalog.jsonb_build_object('visit_id', v_visit, 'duplicate', false,
    'seen_before', case when v_seen_at is null then null
                        else pg_catalog.jsonb_build_object('at', v_seen_at, 'by_name', v_seen_by) end);
end
$$;
revoke execute on function public.record_visit(uuid, text, text, text, text, text, double precision, double precision, public.visit_outcome, text, numeric, text, text, jsonb) from public, anon;
grant  execute on function public.record_visit(uuid, text, text, text, text, text, double precision, double precision, public.visit_outcome, text, numeric, text, text, jsonb) to authenticated;

drop function if exists public.shop_seen(text);
create function public.shop_seen(p_phone_hash text)
  returns table (last_visit_at timestamptz, by_name text, by_me boolean)
  language plpgsql security definer set search_path = '' as
$$
begin
  if not public.is_active_officer() then
    raise exception using errcode = 'P0001', message = 'not_officer';
  end if;
  if p_phone_hash is null or p_phone_hash !~ '^[0-9a-f]{64}$' then
    raise exception using errcode = 'P0001', message = 'bad_input';
  end if;
  return query
    select v.created_at, pr.full_name, v.officer_id = auth.uid()
      from public.shops s
      join public.visits v on v.shop_id = s.id
      join public.profiles pr on pr.id = v.officer_id
     where s.phone_hash = p_phone_hash
     order by v.created_at desc
     limit 1;
end
$$;
revoke execute on function public.shop_seen(text) from public, anon;
grant  execute on function public.shop_seen(text) to authenticated;

drop view if exists public.visits_v;
create view public.visits_v with (security_invoker = true) as
  select v.id, v.client_key, v.officer_id, pr.full_name as officer_name, a.work_date,
         v.created_at, v.shop_id, s.name as shop_name, s.shopkeeper_name, s.area, s.phone_enc,
         v.outcome, v.order_notes, v.order_value, v.not_converted_reason, v.audio_path,
         v.lat, v.lng
    from public.visits v
    join public.attendance a on a.id = v.attendance_id
    join public.shops s on s.id = v.shop_id
    join public.profiles pr on pr.id = v.officer_id;
revoke all on public.visits_v from public, anon, authenticated;
grant  select on public.visits_v to authenticated;

commit;
