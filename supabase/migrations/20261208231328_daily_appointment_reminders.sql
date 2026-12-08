create extension if not exists pg_cron;

select cron.schedule(
  'mk-braids-daily-appointment-reminders',
  '0 11 * * *',
  $job$
    select net.http_post(
      url := 'https://ztvxrdlrhfqnxzxvxaoe.supabase.co/functions/v1/send-daily-appointment-reminder',
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'x-push-webhook-secret',
        (select decrypted_secret
         from vault.decrypted_secrets
         where name = 'push_webhook_secret')
      ),
      body := jsonb_build_object('type', 'daily-reminder'),
      timeout_milliseconds := 5000
    );
  $job$
);
