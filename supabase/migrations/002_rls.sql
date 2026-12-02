-- 002_rls.sql: RLS policies, grants and helpers (T1.2a).
-- Authorization model: authenticated may only SELECT (filtered by RLS); anon gets nothing;
-- every write goes through security definer RPCs.
begin;

-- IST date helper (contract: SQL uses public.ist_today()).
create function public.ist_today() returns date
  language sql stable as
$$ select (now() at time zone 'Asia/Kolkata')::date $$;

-- True for an active officer. search_path is empty, so every reference is schema-qualified.
create function public.is_active_officer() returns boolean
  language sql stable security definer set search_path = '' as
$$ select exists (
     select 1 from public.profiles
     where id = auth.uid() and role = 'officer' and active
   ) $$;

-- Admin-only: activate or deactivate an officer. Touches only profiles.active, never role,
-- and never an admin row.
create function public.set_officer_active(p_id uuid, p_active boolean) returns void
  language plpgsql security definer set search_path = '' as
$$
begin
  if not public.is_admin() then
    raise exception using errcode = 'P0001', message = 'not_admin';
  end if;
  if not exists (select 1 from public.profiles where id = p_id and role = 'officer') then
    raise exception using errcode = 'P0001', message = 'not_found';
  end if;
  update public.profiles set active = p_active where id = p_id and role = 'officer';
end
$$;

-- Table grants.
revoke all on all tables in schema public from anon, public;
revoke insert, update, delete, truncate on all tables in schema public from authenticated;
grant select on public.profiles, public.shops, public.attendance, public.visits,
  public.photos, public.location_pings, public.daily_reports, public.officer_last_location
  to authenticated;

-- Lock future objects too.
alter default privileges in schema public revoke all on tables from anon, public;
alter default privileges in schema public revoke execute on functions from anon, public;

-- Function execute rights: only authenticated, and only where listed.
revoke execute on function public.ist_today() from public, anon;
grant  execute on function public.ist_today() to authenticated;
revoke execute on function public.is_active_officer() from public, anon;
grant  execute on function public.is_active_officer() to authenticated;
revoke execute on function public.is_admin() from public, anon;
grant  execute on function public.is_admin() to authenticated;
-- Trigger-only: nobody may call it directly.
revoke execute on function public.handle_new_user() from public, anon, authenticated;
revoke execute on function public.set_officer_active(uuid, boolean) from public, anon;
grant  execute on function public.set_officer_active(uuid, boolean) to authenticated;

-- profiles
create policy profiles_own_select on public.profiles for select to authenticated
  using (id = auth.uid() and public.is_active_officer());
create policy profiles_admin_select on public.profiles for select to authenticated
  using (public.is_admin());

-- shops: an officer sees only shops they have visited.
create policy shops_officer_select on public.shops for select to authenticated
  using (
    public.is_active_officer()
    and exists (
      select 1 from public.visits v
      where v.shop_id = shops.id and v.officer_id = auth.uid()
    )
  );
create policy shops_admin_select on public.shops for select to authenticated
  using (public.is_admin());

-- attendance, visits, photos, daily_reports: own rows for officers, all rows for admins.
create policy attendance_own_select on public.attendance for select to authenticated
  using (officer_id = auth.uid() and public.is_active_officer());
create policy attendance_admin_select on public.attendance for select to authenticated
  using (public.is_admin());

create policy visits_own_select on public.visits for select to authenticated
  using (officer_id = auth.uid() and public.is_active_officer());
create policy visits_admin_select on public.visits for select to authenticated
  using (public.is_admin());

create policy photos_own_select on public.photos for select to authenticated
  using (officer_id = auth.uid() and public.is_active_officer());
create policy photos_admin_select on public.photos for select to authenticated
  using (public.is_admin());

create policy daily_reports_own_select on public.daily_reports for select to authenticated
  using (officer_id = auth.uid() and public.is_active_officer());
create policy daily_reports_admin_select on public.daily_reports for select to authenticated
  using (public.is_admin());

-- location_pings: own rows for officers, all rows for admins.
create policy location_pings_own_select on public.location_pings for select to authenticated
  using (officer_id = auth.uid() and public.is_active_officer());
create policy location_pings_admin_select on public.location_pings for select to authenticated
  using (public.is_admin());

commit;
