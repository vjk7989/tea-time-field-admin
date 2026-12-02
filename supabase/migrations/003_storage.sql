-- 003_storage.sql: private evidence buckets and storage.objects policies.
-- Officers may insert/select only inside their own uid folder; admins may select all.
-- No UPDATE or DELETE policy exists: evidence cannot be overwritten or removed.

begin;

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values
  ('checkin-selfies', 'checkin-selfies', false, 5242880, array['image/jpeg']),
  ('visit-photos',    'visit-photos',    false, 5242880, array['image/jpeg']),
  ('visit-audio',     'visit-audio',     false, 5242880, array['audio/webm', 'audio/mp4'])
on conflict (id) do update set
  public = false,
  file_size_limit = excluded.file_size_limit,
  allowed_mime_types = excluded.allowed_mime_types,
  name = excluded.name;

drop policy if exists fa_officer_insert on storage.objects;
create policy fa_officer_insert on storage.objects
  for insert to authenticated
  with check (
    bucket_id in ('checkin-selfies', 'visit-photos', 'visit-audio')
    and (storage.foldername(name))[1] = auth.uid()::text
    and public.is_active_officer()
  );

drop policy if exists fa_officer_select on storage.objects;
create policy fa_officer_select on storage.objects
  for select to authenticated
  using (
    bucket_id in ('checkin-selfies', 'visit-photos', 'visit-audio')
    and (storage.foldername(name))[1] = auth.uid()::text
    and public.is_active_officer()
  );

drop policy if exists fa_admin_select on storage.objects;
create policy fa_admin_select on storage.objects
  for select to authenticated
  using (
    bucket_id in ('checkin-selfies', 'visit-photos', 'visit-audio')
    and public.is_admin()
  );

commit;
