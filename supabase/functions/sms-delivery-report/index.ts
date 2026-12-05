import { serve } from "https://deno.land/std@0.190.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { normalizeDeliveryStatus, safePhoneSuffix } from "../_shared/africastalking.ts";

serve(async (req) => {
  if (req.method !== "POST") return new Response("Method not allowed", { status: 405 });
  const token = Deno.env.get("AT_SMS_DELIVERY_TOKEN") || Deno.env.get("AT_SMS_CALLBACK_TOKEN");
  if (!token || new URL(req.url).searchParams.get("token") !== token) return new Response("Unauthorized", { status: 401 });

  try {
    const contentType = req.headers.get("content-type") || "";
    const report = contentType.includes("application/json")
      ? await req.json()
      : Object.fromEntries(new URLSearchParams(await req.text()).entries());
    const messageId = String(report.id || report.messageId || report.message_id || "").trim();
    const providerStatus = String(report.status || "").trim();
    const phone = String(report.phoneNumber || report.to || "").trim();
    const failureReason = String(report.failureReason || report.failure_reason || "").trim().slice(0, 160);
    const networkCode = String(report.networkCode || report.network_code || "").trim().slice(0, 40);
    if (!messageId || !providerStatus) return new Response("Missing delivery report fields", { status: 400 });

    const supabaseUrl = Deno.env.get("SUPABASE_URL");
    const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
    if (!supabaseUrl || !serviceRoleKey) return new Response("Delivery report service unavailable", { status: 503 });
    const supabase = createClient(supabaseUrl, serviceRoleKey, { auth: { persistSession: false } });
    const { error: reportError } = await supabase.from("booking_assistant_delivery_reports").upsert({
      provider_message_id: messageId,
      status: providerStatus,
      failure_reason: failureReason || null,
      network_code: networkCode || null,
      received_at: new Date().toISOString(),
    }, { onConflict: "provider_message_id" });
    if (reportError) throw reportError;

    const normalizedStatus = normalizeDeliveryStatus(providerStatus);
    const update = await supabase.from("booking_assistant_outbox").update({
      delivery_status: normalizedStatus,
      last_error_code: normalizedStatus === "failed" ? (failureReason || providerStatus).slice(0, 120) : null,
      updated_at: new Date().toISOString(),
    }).eq("channel", "sms").eq("provider_message_id", messageId).select("id").maybeSingle();
    if (update.error) throw update.error;
    console.info("Africa's Talking SMS delivery report received", { messageId, status: providerStatus, normalizedStatus, matchedOutbox: Boolean(update.data), phoneSuffix: phone ? safePhoneSuffix(phone) : undefined });
    return new Response("OK", { status: 200 });
  } catch (error) {
    console.error("Africa's Talking delivery report failed", { code: error instanceof Error ? error.message.slice(0, 100) : "delivery_report_error" });
    return new Response("Unable to process delivery report", { status: 500 });
  }
});
