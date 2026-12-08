# DoNext Cloud: setup guide

This version has email-code login, a profile, sync between devices, and a private
admin page with user numbers. It runs on its own Supabase project (`Donext`),
separate from everything else.

## 0. Create your own Supabase project (5 minutes)
1. Go to supabase.com/dashboard (spelled with an **a**), sign in, click **New project**.
2. Name: `Donext`. Region: **South Asia (Mumbai)**. Choose a database password and save it somewhere safe.
3. Wait until the project says it is ready.
4. Open **SQL Editor**, click **New query**, paste everything from `supabase_setup.sql`, and change the
   last line to your admin email (the email you will sign in to DoNext with). Press **Run**. It should say "Success".
5. Open **Project Settings** (gear icon), then **API Keys**. Copy the **Project URL** (looks like
   `https://abcd1234.supabase.co`) and the **Publishable key** (starts with `sb_publishable_`).
   Put them in `cloud-config.js`, replacing the two values there. Both are safe to publish.
   Never copy the "secret" or "service_role" key anywhere.

## 1. Allow your email to open the admin page (already done by step 0.4)
Your admin email must be added once. Tell Claude the email, or run this in the Supabase
dashboard, SQL Editor (replace the email):

```sql
insert into public.admins (email) values ('your-email@gmail.com');
```

## 2. Make the login emails contain the code (2 minutes)
Supabase dashboard, project `Donext`, then Authentication, then Emails (Templates).
Edit BOTH the **Confirm signup** and the **Magic Link** templates (new people use the first,
returning people use the second).

Subject: `Your DoNext sign-in code`

Body:
```html
<h2>Your DoNext code</h2>
<p>Enter this code in the app to sign in:</p>
<h1 style="letter-spacing:6px">{{ .Token }}</h1>
<p>It expires in an hour. If you did not ask for it, you can ignore this email.</p>
```
Keep `{{ .Token }}` exactly as written. That is the 6-digit code.

## 3. Let real people receive the email (Gmail SMTP)
Supabase's built-in sender only emails your own team address (about 2 per hour), so use Gmail:
1. In your Google account, turn on 2-Step Verification.
2. Create an **App password** (Google account, Security, App passwords). Name it DoNext.
   Copy the 16 letters. Keep it private; never put it in the app files or on GitHub.
3. Supabase dashboard, Authentication, Emails, **SMTP Settings**, turn on Custom SMTP:
   - Sender email: your Gmail address
   - Sender name: DoNext
   - Host: `smtp.gmail.com`   Port: `465`
   - Username: your Gmail address   Password: the 16-letter app password
4. Save. Then Authentication, Rate Limits: raise "emails per hour" if you expect many sign-ups
   (Gmail itself allows about 500 emails a day).

## 4. Publish
Upload the files (not the folder around them) to a new Cloudflare Pages project with "Direct Upload",
or to a new GitHub repo with Pages. Open the site, type your email, enter the code.

## 5. See your user numbers
Open `https://YOUR-SITE/admin.html` while signed in with the admin email.
It shows total users, active today / 7 days / 30 days, new sign-ups, installs and two charts.
Use screenshots of this page as proof for recruiters.

## 6. Notifications (reminders and announcements)
What you get: each person can turn on (a) a morning summary of tasks due today or overdue and (b) a reminder
before tasks that have a time. You can also send an announcement to everyone from `admin.html`.
People who did not turn notifications on see your announcement as a banner inside the app.
This part was written but **not yet tested against a live Supabase project**, so do the checks in step F.

**A. Database.** SQL Editor, new query, paste all of `supabase_notifications.sql`, Run. (Run `supabase_setup.sql` first.)

**B. The sender function.** Supabase dashboard, Edge Functions, **Deploy a new function** (the "Via Editor" option).
Name it exactly `notify`. Delete the sample code and paste all of `supabase/functions/notify/index.ts`. Deploy.
Then open the function's settings and turn **Verify JWT** OFF (the scheduled job proves who it is with a secret instead).

**C. Secrets.** Edge Functions, Secrets (Manage secrets). Add these four. The values are in the separate file
`DoNext_PRIVATE_notification_secrets.txt` (never upload that file to GitHub or share it):
`VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT` (write `mailto:` plus your email), `CRON_SECRET`.

**D. Schedule it.** SQL Editor, paste the "schedule" SQL from the private file (fill in your project address), Run.
This makes Supabase call the function every minute.

**E. Public key.** `cloud-config.js` already contains the matching public key (`vapidPublicKey`). Do not change it.

**F. Test it.**
1. Open the app, Profile, **Turn on notifications**, press Allow.
2. In `admin.html`, send yourself an announcement. A notification should arrive within about a minute.
3. Add a task due today with a time 40 minutes from now. Set "Remind me before" to 1 hour. A reminder arrives within a minute.
4. Nothing arrives? Supabase, Edge Functions, `notify`, **Logs** shows errors. Database, Cron (or run
   `select * from cron.job_run_details order by start_time desc limit 5;`) shows if the schedule runs.

Good to know:
- **iPhone/iPad:** notifications only work after you add the app to the Home Screen (iOS 16.4 or newer) and open it from there.
- **Android and Windows (Chrome/Edge):** works in the browser and when installed.
- Reminders use each person's own time zone. A "due soon" reminder is sent once per task.
- Turning notifications off, or signing out, stops them on that device.

## What is stored in the cloud
- Your email and display name
- The same data the app keeps on your device: tasks, settings, focus sessions, XP/rank, time-prediction samples
- One row per day you opened the app (for the active-user counts)
- If notifications are on: this device's notification address, your time zone, and your two reminder settings

Each person can only read and write their own rows (Row Level Security). Nobody can read
another person's tasks, not even through the admin page. "Delete my account and data" in the
profile removes everything.

## If something does not work
- No code arrives: check spam; confirm step 3 is saved; confirm the template has `{{ .Token }}`.
- "Too many tries": wait a minute (Supabase limits repeated requests).
- Data not syncing: open Profile and press "Sync now" to see the status message.
