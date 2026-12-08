import { createClient } from "npm:@supabase/supabase-js@2";
import webpush from "npm:web-push@3.6.7";

const TIME_ZONE = "America/Sao_Paulo";

function localDateAt(date: Date): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);
  const part = (type: string) => parts.find((item) => item.type === type)?.value ?? "";
  return `${part("year")}-${part("month")}-${part("day")}`;
}

function localMidnightUtc(localDate: string): string {
  const [year, month, day] = localDate.split("-").map(Number);
  const midnightGuess = Date.UTC(year, month - 1, day);
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(midnightGuess));
  const part = (type: string) => Number(parts.find((item) => item.type === type)?.value ?? 0);
  const localClockAsUtc = Date.UTC(
    part("year"),
    part("month") - 1,
    part("day"),
    part("hour"),
    part("minute"),
    part("second"),
  );
  return new Date(midnightGuess - (localClockAsUtc - midnightGuess)).toISOString();
}

function nextLocalDate(localDate: string): string {
  const next = new Date(`${localDate}T00:00:00Z`);
  next.setUTCDate(next.getUTCDate() + 1);
  return next.toISOString().slice(0, 10);
}

Deno.serve(async (request) => {
  if (request.method !== "POST") {
    return Response.json({ error: "Method not allowed" }, { status: 405 });
  }

  const receivedSecret = request.headers.get("x-push-webhook-secret");
  if (!receivedSecret) {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }

  let payload: { type?: string };
  try {
    payload = await request.json();
  } catch {
    return Response.json({ error: "Invalid JSON" }, { status: 400 });
  }
  if (payload.type !== "daily-reminder") {
    return Response.json({ error: "Unsupported reminder request" }, { status: 400 });
  }

  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!supabaseUrl || !serviceRoleKey) {
    console.error("Daily reminder is missing its Supabase server configuration");
    return Response.json({ error: "Reminder is not configured" }, { status: 500 });
  }

  const database = createClient(supabaseUrl, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { data: config, error: configError } = await database.rpc("get_push_server_config");
  if (configError) {
    console.error("Could not load push configuration:", configError.message);
    return Response.json({ error: "Reminder is not configured" }, { status: 500 });
  }
  if (!config?.push_webhook_secret || receivedSecret !== config.push_webhook_secret) {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }

  const now = new Date();
  const today = localDateAt(now);
  const tomorrow = nextLocalDate(today);
  const start = localMidnightUtc(today);
  const end = localMidnightUtc(tomorrow);

  const [websiteAppointments, manualAppointments] = await Promise.all([
    database
      .from("agendamentos")
      .select("id")
      .eq("status", "aprovado")
      .gte("data_hora", start)
      .lt("data_hora", end),
    database
      .from("agenda_mk")
      .select("id")
      .gte("data_hora", start)
      .lt("data_hora", end),
  ]);
  const queryError = websiteAppointments.error || manualAppointments.error;
  if (queryError) {
    console.error("Could not load appointments for the daily reminder:", queryError.message);
    return Response.json({ error: "Could not load appointments" }, { status: 500 });
  }

  const count = (websiteAppointments.data?.length ?? 0) + (manualAppointments.data?.length ?? 0);
  if (count === 0) {
    return Response.json({ sent: 0, appointments: 0, skipped: "no appointments today" });
  }

  const vapidPublicKey = config.vapid_public_key;
  const vapidPrivateKey = config.vapid_private_key;
  const vapidSubject = config.vapid_subject;
  if (!vapidPublicKey || !vapidPrivateKey || !vapidSubject) {
    console.error("Daily reminder is missing VAPID configuration in Supabase Vault");
    return Response.json({ error: "Reminder is not configured" }, { status: 500 });
  }
  webpush.setVapidDetails(vapidSubject, vapidPublicKey, vapidPrivateKey);

  const { data: subscriptions, error: subscriptionsError } = await database
    .from("push_subscriptions")
    .select("endpoint, p256dh, auth");
  if (subscriptionsError) {
    console.error("Could not load push subscriptions:", subscriptionsError.message);
    return Response.json({ error: "Could not load subscriptions" }, { status: 500 });
  }

  const body = count === 1
    ? "Você tem 1 atendimento hoje. Abra a agenda para ver o horário."
    : `Você tem ${count} atendimentos hoje. Abra a agenda para ver os horários.`;
  const notification = JSON.stringify({
    title: "Lembrete de hoje",
    body,
    tag: `mk-braids-daily-reminder-${today}`,
    renotify: false,
    url: "/mk-braids-admin/",
  });
  let sent = 0;
  let expired = 0;

  await Promise.all((subscriptions ?? []).map(async (subscription) => {
    try {
      await webpush.sendNotification({
        endpoint: subscription.endpoint,
        keys: { p256dh: subscription.p256dh, auth: subscription.auth },
      }, notification);
      sent += 1;
    } catch (sendError) {
      const statusCode = sendError?.statusCode;
      if (statusCode === 404 || statusCode === 410) {
        const { error: deleteError } = await database
          .from("push_subscriptions")
          .delete()
          .eq("endpoint", subscription.endpoint);
        if (deleteError) console.error("Could not remove expired push subscription:", deleteError.message);
        else expired += 1;
      } else {
        console.error("Daily reminder delivery failed:", statusCode || "unknown status");
      }
    }
  }));

  return Response.json({ sent, expired, appointments: count });
});
