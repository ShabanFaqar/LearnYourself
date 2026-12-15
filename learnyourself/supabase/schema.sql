-- =====================================================================
-- LearnYourself · Supabase schema for the Vercel deployment
-- Paste this whole file into Supabase → SQL Editor → Run.
-- Safe to run more than once.
--
-- What it creates
--   user_records      every workspace row (chats, messages, subjects,
--                     deadlines, quizzes, documents, progress …) for every
--                     user, one row per app record, owner-only via RLS
--   user_gemini_keys  each user's own Gemini API key, AES-256-GCM
--                     encrypted by the Vercel API. No browser can read
--                     this table: RLS is on and there are NO policies,
--                     so only the server (service_role) can touch it.
--   chat_history      read-only view of a user's saved chats
--   storage buckets   avatars (public read) and documents (owner only)
-- =====================================================================

-- ---------- 1. Workspace records ----------
create table if not exists public.user_records (
  user_id    uuid        not null default auth.uid() references auth.users (id) on delete cascade,
  tbl        text        not null,
  id         text        not null,
  data       jsonb       not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (user_id, tbl, id),
  constraint user_records_tbl_chk check (tbl in (
    'profiles','user_settings','subjects','deadlines','documents','document_chunks',
    'quizzes','quiz_questions','quiz_attempts','quiz_answers','learning_progress',
    'mind_maps','chat_conversations','chat_messages','study_activity','mistakes','saved_views')),
  constraint user_records_id_chk   check (char_length(id) between 1 and 100),
  constraint user_records_size_chk check (pg_column_size(data) < 512000)
);

create index if not exists user_records_recent_idx
  on public.user_records (user_id, tbl, updated_at desc);

alter table public.user_records enable row level security;

drop policy if exists "records: owner can read"   on public.user_records;
drop policy if exists "records: owner can insert" on public.user_records;
drop policy if exists "records: owner can update" on public.user_records;
drop policy if exists "records: owner can delete" on public.user_records;

create policy "records: owner can read"   on public.user_records
  for select to authenticated using ((select auth.uid()) = user_id);
create policy "records: owner can insert" on public.user_records
  for insert to authenticated with check ((select auth.uid()) = user_id);
create policy "records: owner can update" on public.user_records
  for update to authenticated using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);
create policy "records: owner can delete" on public.user_records
  for delete to authenticated using ((select auth.uid()) = user_id);

revoke all on public.user_records from anon;
revoke truncate, trigger, references on public.user_records from authenticated;
grant select, insert, update, delete on public.user_records to authenticated;

-- ---------- 2. Per-user Gemini keys (server-only) ----------
create table if not exists public.user_gemini_keys (
  user_id    uuid        primary key references auth.users (id) on delete cascade,
  ciphertext text        not null,
  iv         text        not null,
  tag        text        not null,
  key_hint   text        not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.user_gemini_keys enable row level security;
-- Intentionally NO policies: anon and authenticated can never read or write.
revoke all on public.user_gemini_keys from anon, authenticated;

-- ---------- 3. Saved chats, readable as a table ----------
create or replace view public.chat_history
with (security_invoker = true) as
select
  m.user_id,
  m.data ->> 'conversation_id' as conversation_id,
  c.data ->> 'title'           as conversation_title,
  m.data ->> 'role'            as role,
  m.data ->> 'content'         as content,
  m.data ->> 'source'          as source,
  m.created_at
from public.user_records m
left join public.user_records c
  on  c.user_id = m.user_id
  and c.tbl     = 'chat_conversations'
  and c.id      = m.data ->> 'conversation_id'
where m.tbl = 'chat_messages';

revoke all on public.chat_history from anon;
grant select on public.chat_history to authenticated;

-- ---------- 4. Realtime: push changes to the user's other devices ----------
do $$
begin
  alter publication supabase_realtime add table public.user_records;
exception
  when duplicate_object then null;
  when undefined_object then null;
end $$;

-- ---------- 5. Storage buckets ----------
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('avatars', 'avatars', true, 2097152, array['image/jpeg','image/png','image/webp','image/gif'])
on conflict (id) do update set public = excluded.public, file_size_limit = excluded.file_size_limit, allowed_mime_types = excluded.allowed_mime_types;
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('documents', 'documents', false, 10485760, array['application/pdf','text/plain','text/markdown','text/x-markdown','application/octet-stream'])
on conflict (id) do update set public = excluded.public, file_size_limit = excluded.file_size_limit, allowed_mime_types = excluded.allowed_mime_types;

drop policy if exists "avatars public read"   on storage.objects;
drop policy if exists "avatars owner write"   on storage.objects;
drop policy if exists "avatars owner update"  on storage.objects;
drop policy if exists "avatars owner delete"  on storage.objects;
drop policy if exists "documents owner read"   on storage.objects;
drop policy if exists "documents owner write"  on storage.objects;
drop policy if exists "documents owner update" on storage.objects;
drop policy if exists "documents owner delete" on storage.objects;

-- Public avatar URLs work without a select policy; this only lets owners list/overwrite their own files.
create policy "avatars public read"   on storage.objects for select to authenticated using (bucket_id = 'avatars' and (storage.foldername(name))[1] = (select auth.uid())::text);
create policy "avatars owner write"   on storage.objects for insert to authenticated with check (bucket_id = 'avatars' and (storage.foldername(name))[1] = (select auth.uid())::text);
create policy "avatars owner update"  on storage.objects for update to authenticated using (bucket_id = 'avatars' and (storage.foldername(name))[1] = (select auth.uid())::text);
create policy "avatars owner delete"  on storage.objects for delete to authenticated using (bucket_id = 'avatars' and (storage.foldername(name))[1] = (select auth.uid())::text);

create policy "documents owner read"   on storage.objects for select to authenticated using (bucket_id = 'documents' and (storage.foldername(name))[1] = (select auth.uid())::text);
create policy "documents owner write"  on storage.objects for insert to authenticated with check (bucket_id = 'documents' and (storage.foldername(name))[1] = (select auth.uid())::text);
create policy "documents owner update" on storage.objects for update to authenticated using (bucket_id = 'documents' and (storage.foldername(name))[1] = (select auth.uid())::text);
create policy "documents owner delete" on storage.objects for delete to authenticated using (bucket_id = 'documents' and (storage.foldername(name))[1] = (select auth.uid())::text);
