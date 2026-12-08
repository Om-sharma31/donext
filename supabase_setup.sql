-- DoNext Cloud: database setup. Paste this whole file into Supabase > SQL Editor and press Run.
-- Safe to run once on a NEW, empty project.

-- 1. Profiles: one row per signed-in user
create table public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  display_name text not null default '' check (char_length(display_name) <= 40),
  created_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  installed boolean not null default false
);
alter table public.profiles enable row level security;

create policy "own profile read" on public.profiles for select to authenticated
  using (id = (select auth.uid()));
create policy "own profile update" on public.profiles for update to authenticated
  using (id = (select auth.uid())) with check (id = (select auth.uid()));

-- 2. Synced app data: one row per user per storage key
create table public.user_state (
  user_id uuid not null references auth.users(id) on delete cascade,
  key text not null check (key in (
    'donext.tasks.v1','donext.settings.v1','donext.samples.v1',
    'donext.sessions.v1','donext.stats.v1','donext.game.v1')),
  value jsonb not null,
  updated_at timestamptz not null default now(),
  primary key (user_id, key),
  constraint value_size check (octet_length(value::text) < 2000000)
);
alter table public.user_state enable row level security;

create policy "own state read" on public.user_state for select to authenticated
  using (user_id = (select auth.uid()));
create policy "own state insert" on public.user_state for insert to authenticated
  with check (user_id = (select auth.uid()));
create policy "own state update" on public.user_state for update to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
create policy "own state delete" on public.user_state for delete to authenticated
  using (user_id = (select auth.uid()));

-- 3. One row per user per active day (for daily / weekly / monthly active counts)
create table public.activity (
  user_id uuid not null references auth.users(id) on delete cascade,
  day date not null,
  primary key (user_id, day)
);
alter table public.activity enable row level security;   -- no policies: only reachable through the functions below
create index activity_day_idx on public.activity (day);

-- 4. Who may open the admin page (matched by login email)
create table public.admins (email text primary key);
alter table public.admins enable row level security;     -- no policies: nobody can read it from the app

-- 5. Create a profile automatically when someone signs up
create function public.handle_new_user() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  insert into public.profiles (id, display_name)
  values (new.id, left(split_part(coalesce(new.email, ''), '@', 1), 40));
  return new;
end $$;
revoke execute on function public.handle_new_user() from public, anon, authenticated;
create trigger on_auth_user_created after insert on auth.users
  for each row execute function public.handle_new_user();

-- 6. Called by the app on each open: records today as an active day
create function public.touch_activity(p_installed boolean default false) returns void
language plpgsql security definer set search_path = '' as $$
declare uid uuid := auth.uid();
begin
  if uid is null then return; end if;
  update public.profiles
     set last_seen_at = now(), installed = installed or coalesce(p_installed, false)
   where id = uid;
  insert into public.activity (user_id, day) values (uid, (now() at time zone 'Asia/Kolkata')::date)
  on conflict do nothing;
end $$;
revoke execute on function public.touch_activity(boolean) from public, anon;
grant execute on function public.touch_activity(boolean) to authenticated;

create function public.is_admin() returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.admins a where lower(a.email) = lower(coalesce(auth.jwt() ->> 'email', '')));
$$;
revoke execute on function public.is_admin() from public, anon;
grant execute on function public.is_admin() to authenticated;

-- 7. Numbers for the private admin page
create function public.admin_stats() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare today date := (now() at time zone 'Asia/Kolkata')::date; result jsonb;
begin
  if not public.is_admin() then raise exception 'not allowed' using errcode = '42501'; end if;
  select jsonb_build_object(
    'total_users',   (select count(*) from public.profiles),
    'installed',     (select count(*) from public.profiles where installed),
    'new_7d',        (select count(*) from public.profiles where created_at >= now() - interval '7 days'),
    'new_30d',       (select count(*) from public.profiles where created_at >= now() - interval '30 days'),
    'dau',           (select count(distinct user_id) from public.activity where day = today),
    'wau',           (select count(distinct user_id) from public.activity where day > today - 7),
    'mau',           (select count(distinct user_id) from public.activity where day > today - 30),
    'tasks_stored',  (select coalesce(sum(jsonb_array_length(value)), 0) from public.user_state
                       where key = 'donext.tasks.v1' and jsonb_typeof(value) = 'array'),
    'signups_by_day', coalesce((select jsonb_agg(jsonb_build_object('day', d::date,
        'n', (select count(*) from public.profiles p where (p.created_at at time zone 'Asia/Kolkata')::date = d::date))
        order by d) from generate_series(today - 29, today, interval '1 day') d), '[]'::jsonb),
    'active_by_day', coalesce((select jsonb_agg(jsonb_build_object('day', d::date,
        'n', (select count(*) from public.activity a where a.day = d::date))
        order by d) from generate_series(today - 29, today, interval '1 day') d), '[]'::jsonb)
  ) into result;
  return result;
end $$;
revoke execute on function public.admin_stats() from public, anon;
grant execute on function public.admin_stats() to authenticated;

-- 8. Lets a user delete their own account and all their data
create function public.delete_my_account() returns void
language plpgsql security definer set search_path = '' as $$
begin
  if auth.uid() is null then raise exception 'not signed in' using errcode = '42501'; end if;
  delete from auth.users where id = auth.uid();
end $$;
revoke execute on function public.delete_my_account() from public, anon;
grant execute on function public.delete_my_account() to authenticated;

-- 9. Lock down what users may change on their profile (only the display name)
revoke update on public.profiles from authenticated, anon;
grant update (display_name) on public.profiles to authenticated;
revoke all on public.profiles, public.user_state, public.activity, public.admins from anon;
revoke all on public.activity, public.admins from authenticated;

-- 10. The server stamps the save time on every change (used to detect conflicts between devices)
create function public.set_updated_at() returns trigger
language plpgsql set search_path = '' as $$
begin
  new.updated_at := now();
  return new;
end $$;
create trigger user_state_set_updated_at before insert or update on public.user_state
  for each row execute function public.set_updated_at();

-- 11. ADMIN EMAIL: replace with the email you sign in to DoNext with, then run this line too
insert into public.admins (email) values ('REPLACE-WITH-YOUR-EMAIL@example.com');
