# WhatNXT Cloud: setup guide

This version has email-code login, a profile, sync between devices, and a private
admin page with user numbers. It runs on its own Supabase project (`whatnxt-cloud`),
separate from everything else.

## 1. Allow your email to open the admin page
Your admin email must be added once. Tell Claude the email, or run this in the Supabase
dashboard, SQL Editor (replace the email):

```sql
insert into public.admins (email) values ('your-email@gmail.com');
```

## 2. Make the login emails contain the code (2 minutes)
Supabase dashboard, project `whatnxt-cloud`, then Authentication, then Emails (Templates).
Edit BOTH the **Confirm signup** and the **Magic Link** templates (new people use the first,
returning people use the second).

Subject: `Your WhatNXT sign-in code`

Body:
```html
<h2>Your WhatNXT code</h2>
<p>Enter this code in the app to sign in:</p>
<h1 style="letter-spacing:6px">{{ .Token }}</h1>
<p>It expires in an hour. If you did not ask for it, you can ignore this email.</p>
```
Keep `{{ .Token }}` exactly as written. That is the 6-digit code.

## 3. Let real people receive the email (Gmail SMTP)
Supabase's built-in sender only emails your own team address (about 2 per hour), so use Gmail:
1. In your Google account, turn on 2-Step Verification.
2. Create an **App password** (Google account, Security, App passwords). Name it WhatNXT.
   Copy the 16 letters. Keep it private; never put it in the app files or on GitHub.
3. Supabase dashboard, Authentication, Emails, **SMTP Settings**, turn on Custom SMTP:
   - Sender email: your Gmail address
   - Sender name: WhatNXT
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

## What is stored in the cloud
- Your email and display name
- The same data the app keeps on your device: tasks, settings, focus sessions, XP/rank, time-prediction samples
- One row per day you opened the app (for the active-user counts)

Each person can only read and write their own rows (Row Level Security). Nobody can read
another person's tasks, not even through the admin page. "Delete my account and data" in the
profile removes everything.

## If something does not work
- No code arrives: check spam; confirm step 3 is saved; confirm the template has `{{ .Token }}`.
- "Too many tries": wait a minute (Supabase limits repeated requests).
- Data not syncing: open Profile and press "Sync now" to see the status message.
