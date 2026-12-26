-- Melti's cloud, for Supabase.
--
-- Paste all of this into your project's SQL Editor and press Run. It's safe to run again.
--
-- How boards are kept: every thing on a board (an image, a note, a line, a frame, the
-- board's name…) is its own row. Two computers changing different things never touch the
-- same row. Each row has a `rev` number that goes up every time it's saved; a computer
-- says which rev it had seen when it sends a change, and if the row has moved on since,
-- nothing is overwritten: it gets the newer row back, combines the two and tries again.
-- Deleted things keep their row (with no data), so other computers learn about it.

create table if not exists public.melti_things (
  owner   uuid    not null references auth.users (id) on delete cascade,
  board   text    not null,
  key     text    not null,             -- 'meta', 'image:123', 'note:456'…
  data    jsonb,                        -- null: deleted
  stamp   bigint  not null default 0,   -- when it was changed, by that computer's clock (ms)
  rev     bigint  not null,
  primary key (owner, board, key)
);
create unique index if not exists melti_things_rev on public.melti_things (owner, rev);
create sequence if not exists public.melti_rev;

-- Nobody touches the table directly: only through the functions below, which only ever
-- look at the rows of the person signed in.
alter table public.melti_things enable row level security;
revoke all on public.melti_things from anon, authenticated;
revoke all on sequence public.melti_rev from anon, authenticated;

-- What changed since `since` (a rev), oldest first.
create or replace function public.melti_pull(since bigint, most int default 500)
returns jsonb language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object('board', t.board, 'key', t.key, 'data', t.data, 'stamp', t.stamp, 'rev', t.rev) order by t.rev), '[]'::jsonb)
  from (
    select * from public.melti_things
    where owner = (select auth.uid()) and rev > since
    order by rev limit least(greatest(most, 1), 1000)
  ) t;
$$;

-- Save changes to one board: [{ key, base, data, stamp }], where `base` is the rev this
-- computer had (0: none). Returns, for each, { key, rev } when it was saved, or
-- { key, rev, data, stamp, newer: true } when the saved row is newer than `base`.
create or replace function public.melti_push(board_id text, changes jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  me uuid := auth.uid();
  c jsonb;
  had public.melti_things%rowtype;
  r bigint;
  answer jsonb := '[]'::jsonb;
begin
  if me is null then raise exception 'Not signed in'; end if;
  if length(board_id) > 100 or jsonb_typeof(changes) <> 'array' then raise exception 'Bad request'; end if;
  -- One save at a time per person, so revs always appear in order and no computer can
  -- read past one that's still being written.
  perform pg_advisory_xact_lock(hashtextextended('melti' || me::text, 0));
  for c in select * from jsonb_array_elements(changes) loop
    select * into had from public.melti_things where owner = me and board = board_id and key = c->>'key';
    if found and had.data is not null and had.rev <> coalesce((c->>'base')::bigint, 0) then
      answer := answer || jsonb_build_object('key', had.key, 'rev', had.rev, 'data', had.data, 'stamp', had.stamp, 'newer', true);
      continue;
    end if;
    r := nextval('public.melti_rev');
    insert into public.melti_things as t (owner, board, key, data, stamp, rev)
    values (me, board_id, c->>'key', nullif(c->'data', 'null'::jsonb), coalesce((c->>'stamp')::bigint, 0), r)
    on conflict (owner, board, key) do update set data = excluded.data, stamp = excluded.stamp, rev = excluded.rev;
    answer := answer || jsonb_build_object('key', c->>'key', 'rev', r);
  end loop;
  return answer;
end $$;

-- A board deleted for good: everything on it is marked as deleted.
create or replace function public.melti_forget(board_id text)
returns void language plpgsql security definer set search_path = '' as $$
declare me uuid := auth.uid();
begin
  if me is null then raise exception 'Not signed in'; end if;
  perform pg_advisory_xact_lock(hashtextextended('melti' || me::text, 0));
  update public.melti_things
  set data = null, stamp = (extract(epoch from clock_timestamp()) * 1000)::bigint, rev = nextval('public.melti_rev')
  where owner = me and board = board_id and data is not null;
end $$;

-- Which of these pictures are already in the cloud (so they aren't sent twice).
create or replace function public.melti_have(names text[])
returns jsonb language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(n), '[]'::jsonb) from unnest(names) n
  where exists (select 1 from storage.objects o where o.bucket_id = 'pictures' and o.name = (select auth.uid())::text || '/' || n);
$$;

revoke all on function public.melti_pull(bigint, int), public.melti_push(text, jsonb), public.melti_forget(text), public.melti_have(text[]) from public, anon;
grant execute on function public.melti_pull(bigint, int), public.melti_push(text, jsonb), public.melti_forget(text), public.melti_have(text[]) to authenticated;

-- The pictures: a private place, one folder per person, that only they can open.
insert into storage.buckets (id, name, public) values ('pictures', 'pictures', false) on conflict (id) do nothing;

drop policy if exists "Melti: see your own pictures" on storage.objects;
create policy "Melti: see your own pictures" on storage.objects for select to authenticated
  using (bucket_id = 'pictures' and (storage.foldername(name))[1] = (select auth.uid())::text);
drop policy if exists "Melti: add your own pictures" on storage.objects;
create policy "Melti: add your own pictures" on storage.objects for insert to authenticated
  with check (bucket_id = 'pictures' and (storage.foldername(name))[1] = (select auth.uid())::text);
drop policy if exists "Melti: replace your own previews" on storage.objects;
create policy "Melti: replace your own previews" on storage.objects for update to authenticated
  using (bucket_id = 'pictures' and (storage.foldername(name))[1] = (select auth.uid())::text and (storage.foldername(name))[2] = 'thumbs')
  with check (bucket_id = 'pictures' and (storage.foldername(name))[1] = (select auth.uid())::text and (storage.foldername(name))[2] = 'thumbs');
