// DoNext "notify" function: sends the push notifications that are due.
// A scheduled job (pg_cron) calls it every minute. It asks the database what to send
// (claim_push_jobs), sends each one with Web Push, and removes devices that no longer exist.
//
// Needs these secrets (Supabase > Edge Functions > Secrets):
//   VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, VAPID_SUBJECT (like mailto:you@gmail.com), CRON_SECRET
// SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are provided by Supabase automatically.
import webpush from "npm:web-push@3.6.7";
import { createClient } from "npm:@supabase/supabase-js@2";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

type Job = { sub_id: string; endpoint: string; p256dh: string; auth: string; title: string; body: string; tag: string };

Deno.serve(async (req) => {
  // Only our scheduled job knows this secret
  const secret = Deno.env.get("CRON_SECRET");
  if (!secret || req.headers.get("x-cron-secret") !== secret) return json({ error: "forbidden" }, 403);

  const pub = Deno.env.get("VAPID_PUBLIC_KEY");
  const priv = Deno.env.get("VAPID_PRIVATE_KEY");
  const subject = Deno.env.get("VAPID_SUBJECT");
  if (!pub || !priv || !subject) return json({ error: "VAPID settings are missing" }, 500);
  webpush.setVapidDetails(subject, pub, priv);

  const supabase = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
    auth: { persistSession: false },
  });

  const { data, error } = await supabase.rpc("claim_push_jobs");
  if (error) return json({ error: error.message }, 500);
  const jobs = (data ?? []) as Job[];

  let sent = 0;
  let failed = 0;
  const dead: string[] = [];
  for (let i = 0; i < jobs.length; i += 25) {
    await Promise.all(jobs.slice(i, i + 25).map(async (j) => {
      try {
        await webpush.sendNotification(
          { endpoint: j.endpoint, keys: { p256dh: j.p256dh, auth: j.auth } },
          JSON.stringify({ title: j.title, body: j.body, tag: j.tag }),
          { TTL: 3600, urgency: "normal" },
        );
        sent++;
      } catch (e) {
        failed++;
        const code = (e as { statusCode?: number }).statusCode;
        if (code === 404 || code === 410) dead.push(j.sub_id); // the person removed the app or blocked notifications
      }
    }));
  }
  if (dead.length) await supabase.from("push_subscriptions").delete().in("id", dead);

  return json({ jobs: jobs.length, sent, failed, removed: dead.length });
});
