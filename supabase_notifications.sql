-- DoNext notifications: push subscriptions, reminders, announcements.
-- Run AFTER supabase_setup.sql. Paste into Supabase > SQL Editor and press Run (once).

-- 1. Each device that turned notifications on
create table public.push_subscriptions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  endpoint text not null unique check (char_length(endpoint) <= 2000),
  p256dh text not null check (char_length(p256dh) <= 200),
  auth text not null check (char_length(auth) <= 100),
  tz text not null default 'Asia/Kolkata',
  morning_hour smallint check (morning_hour between 0 and 23),          -- null = no morning summary
  lead_minutes smallint not null default 30 check (lead_minutes between 0 and 1440), -- 0 = no "due soon" reminder
  created_at timestamptz not null default now()
);
alter table public.push_subscriptions enable row level security;
create index push_subscriptions_user_idx on public.push_subscriptions (user_id);
create policy "own subscriptions read" on public.push_subscriptions for select to authenticated
  using (user_id = (select auth.uid()));
create policy "own subscriptions delete" on public.push_subscriptions for delete to authenticated
  using (user_id = (select auth.uid()));
revoke insert, update on public.push_subscriptions from authenticated, anon;
revoke all on public.push_subscriptions from anon;

-- 2. Remembers which reminders were already sent (so nothing is sent twice)
create table public.reminder_log (
  user_id uuid not null references auth.users(id) on delete cascade,
  kind text not null,
  ref text not null,
  sent_at timestamptz not null default now(),
  primary key (user_id, kind, ref)
);
alter table public.reminder_log enable row level security;   -- no policies: server only
revoke all on public.reminder_log from anon, authenticated;

-- 3. Announcements written by the admin
create table public.announcements (
  id bigint generated always as identity primary key,
  title text not null check (char_length(title) between 1 and 80),
  body text not null check (char_length(body) between 1 and 300),
  created_at timestamptz not null default now(),
  sent_at timestamptz
);
alter table public.announcements enable row level security;
create policy "signed-in users read announcements" on public.announcements for select to authenticated using (true);
revoke insert, update, delete on public.announcements from authenticated, anon;
revoke all on public.announcements from anon;

-- 4. App calls: save or update this device's subscription and settings
create function public.save_push_subscription(
  p_endpoint text, p_p256dh text, p_auth text, p_tz text, p_morning_hour int, p_lead int
) returns void
language plpgsql security definer set search_path = '' as $$
declare uid uuid := auth.uid(); tzname text;
begin
  if uid is null then raise exception 'not signed in' using errcode = '42501'; end if;
  tzname := case when exists (select 1 from pg_catalog.pg_timezone_names n where n.name = p_tz) then p_tz else 'Asia/Kolkata' end;
  insert into public.push_subscriptions (user_id, endpoint, p256dh, auth, tz, morning_hour, lead_minutes)
  values (uid, p_endpoint, p_p256dh, p_auth, tzname, p_morning_hour, greatest(0, least(1440, coalesce(p_lead, 30))))
  on conflict (endpoint) do update
    set user_id = excluded.user_id, p256dh = excluded.p256dh, auth = excluded.auth, tz = excluded.tz,
        morning_hour = excluded.morning_hour, lead_minutes = excluded.lead_minutes;
end $$;
revoke execute on function public.save_push_subscription(text, text, text, text, int, int) from public, anon;
grant execute on function public.save_push_subscription(text, text, text, text, int, int) to authenticated;

-- 5. Admin: send an announcement (delivered within a minute) and see the overview
create function public.send_announcement(p_title text, p_body text) returns bigint
language plpgsql security definer set search_path = '' as $$
declare new_id bigint;
begin
  if not public.is_admin() then raise exception 'not allowed' using errcode = '42501'; end if;
  insert into public.announcements (title, body) values (left(trim(p_title), 80), left(trim(p_body), 300)) returning id into new_id;
  return new_id;
end $$;
revoke execute on function public.send_announcement(text, text) from public, anon;
grant execute on function public.send_announcement(text, text) to authenticated;

create function public.admin_notify_overview() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  if not public.is_admin() then raise exception 'not allowed' using errcode = '42501'; end if;
  return jsonb_build_object(
    'subscribers', (select count(distinct user_id) from public.push_subscriptions),
    'devices',     (select count(*) from public.push_subscriptions),
    'recent', coalesce((select jsonb_agg(jsonb_build_object('title', a.title, 'body', a.body, 'created_at', a.created_at, 'sent_at', a.sent_at) order by a.created_at desc)
                         from (select * from public.announcements order by created_at desc limit 5) a), '[]'::jsonb));
end $$;
revoke execute on function public.admin_notify_overview() from public, anon;
grant execute on function public.admin_notify_overview() to authenticated;

-- 6. Safe date parsing (bad data from one user must never break reminders for everyone)
create function public.safe_local_ts(d text, t text) returns timestamp
language plpgsql immutable set search_path = '' as $$
begin
  if d !~ '^\d{4}-\d{2}-\d{2}$' or t !~ '^\d{2}:\d{2}$' then return null; end if;
  return (d || ' ' || t)::timestamp;
exception when others then return null;
end $$;
create function public.safe_local_date(d text) returns date
language plpgsql immutable set search_path = '' as $$
begin
  if d is null or d !~ '^\d{4}-\d{2}-\d{2}$' then return null; end if;
  return d::date;
exception when others then return null;
end $$;
revoke execute on function public.safe_local_ts(text, text), public.safe_local_date(text) from public, anon, authenticated;

-- 7. The server job calls this every minute. It returns what to send and marks it as sent.
create function public.claim_push_jobs()
returns table (sub_id uuid, endpoint text, p256dh text, auth text, title text, body text, tag text)
language plpgsql security definer set search_path = '' as $$
#variable_conflict use_column
begin
  -- 7a. announcements nobody has been sent yet: go to every device
  return query
    with ann as (
      update public.announcements set sent_at = now() where sent_at is null returning id, title, body
    )
    select s.id, s.endpoint, s.p256dh, s.auth, ann.title::text, ann.body::text, ('announcement-' || ann.id)::text
    from ann cross join public.push_subscriptions s;

  -- 7b. "due soon": a timed task whose reminder window has started (from lead_minutes before until 30 min after)
  return query
    with cand as (
      select s.user_id, s.id as sid, s.endpoint, s.p256dh, s.auth,
             t.value ->> 'id' as tid, t.value ->> 'title' as ttitle, t.value ->> 'due' as due, t.value ->> 'time' as ttime,
             public.safe_local_ts(t.value ->> 'due', t.value ->> 'time') as due_local,
             (now() at time zone s.tz) as now_local, s.lead_minutes
      from public.push_subscriptions s
      join public.user_state us on us.user_id = s.user_id and us.key = 'donext.tasks.v1' and jsonb_typeof(us.value) = 'array'
      cross join lateral jsonb_array_elements(us.value) as t(value)
      where s.lead_minutes > 0
        and jsonb_typeof(t.value) = 'object'
        and coalesce(t.value ->> 'done', 'false') <> 'true'
    ),
    due as (
      select * from cand
      where due_local is not null and tid is not null
        and now_local >= due_local - (lead_minutes * interval '1 minute')
        and now_local <  due_local + interval '30 minutes'
    ),
    claimed as (
      insert into public.reminder_log (user_id, kind, ref)
      select distinct user_id, 'soon', tid || '|' || due || '|' || ttime from due
      on conflict do nothing
      returning user_id, ref
    )
    select d.sid, d.endpoint, d.p256dh, d.auth,
           'DoNext: due soon'::text,
           (left(coalesce(d.ttitle, 'A task'), 120) || ' is due at ' || d.ttime)::text,
           ('soon-' || d.tid)::text
    from due d join claimed c on c.user_id = d.user_id and c.ref = d.tid || '|' || d.due || '|' || d.ttime;

  -- 7c. morning summary: once per day, in the user's own time zone, if something is due today or overdue
  return query
    with cand as (
      select s.user_id, s.id as sid, s.endpoint, s.p256dh, s.auth, s.morning_hour,
             (now() at time zone s.tz) as now_local,
             public.safe_local_date(t.value ->> 'due') as due_date
      from public.push_subscriptions s
      join public.user_state us on us.user_id = s.user_id and us.key = 'donext.tasks.v1' and jsonb_typeof(us.value) = 'array'
      cross join lateral jsonb_array_elements(us.value) as t(value)
      where s.morning_hour is not null
        and jsonb_typeof(t.value) = 'object'
        and coalesce(t.value ->> 'done', 'false') <> 'true'
    ),
    summary as (
      select user_id, sid, endpoint, p256dh, auth, now_local::date as today,
             count(*) filter (where due_date = now_local::date) as due_today,
             count(*) filter (where due_date < now_local::date) as overdue
      from cand
      where extract(hour from now_local) >= morning_hour and extract(hour from now_local) < morning_hour + 4
        and due_date is not null and due_date <= now_local::date
      group by user_id, sid, endpoint, p256dh, auth, now_local::date
    ),
    claimed as (
      insert into public.reminder_log (user_id, kind, ref)
      select distinct user_id, 'digest', today::text from summary
      on conflict do nothing
      returning user_id, ref
    )
    select s.sid, s.endpoint, s.p256dh, s.auth,
           'DoNext: today'::text,
           (case when s.due_today > 0 then s.due_today || (case when s.due_today = 1 then ' task' else ' tasks' end) || ' due today' else '' end
            || case when s.due_today > 0 and s.overdue > 0 then ', ' else '' end
            || case when s.overdue > 0 then s.overdue || ' overdue' else '' end)::text,
           ('digest-' || s.today)::text
    from summary s join claimed c on c.user_id = s.user_id and c.ref = s.today::text;

  delete from public.reminder_log where sent_at < now() - interval '14 days';
end $$;
revoke execute on function public.claim_push_jobs() from public, anon, authenticated;
grant execute on function public.claim_push_jobs() to service_role;
