-- Private bucket for short-lived, client-side encrypted analysis uploads.
-- Object content is ciphertext; original file names are not stored in object paths.
-- AES-GCM adds an auth tag, so the storage object limit leaves small overhead
-- above the 50 MB plaintext application limit.

insert into storage.buckets (id, name, public, file_size_limit)
values ('temp-uploads', 'temp-uploads', false, 52429824)
on conflict (id) do update
set public = false,
    file_size_limit = 52429824;

drop policy if exists "Users can upload own temporary encrypted files" on storage.objects;
create policy "Users can upload own temporary encrypted files"
on storage.objects
for insert
to authenticated
with check (
    bucket_id = 'temp-uploads'
    and (storage.foldername(name))[1] = 'tmp'
    and (storage.foldername(name))[2] = auth.uid()::text
);

drop policy if exists "Users can read own temporary encrypted files" on storage.objects;
create policy "Users can read own temporary encrypted files"
on storage.objects
for select
to authenticated
using (
    bucket_id = 'temp-uploads'
    and (storage.foldername(name))[1] = 'tmp'
    and (storage.foldername(name))[2] = auth.uid()::text
);

drop policy if exists "Users can delete own temporary encrypted files" on storage.objects;
create policy "Users can delete own temporary encrypted files"
on storage.objects
for delete
to authenticated
using (
    bucket_id = 'temp-uploads'
    and (storage.foldername(name))[1] = 'tmp'
    and (storage.foldername(name))[2] = auth.uid()::text
);
