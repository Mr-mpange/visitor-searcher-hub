import { serve } from "https://deno.land/std@0.190.0/http/server.ts";
import { createAdminClient, processGuestMessage } from "../_shared/assistant.ts";
import { extractGhalaInbound, formatProviderFailure, verifyGhalaSignature } from "../_shared/logic.ts";

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

async function processEvent(supabase: ReturnType<typeof createAdminClient>, event: string, payload: Record<string, unknown>, deliveryId: string) {
  if (event === "message.received") {
    const incoming = extractGhalaInbound(payload);
    if (!incoming || incoming.text.length > 4000) {
      await supabase.from("booking_assistant_events").update({ status: "ignored", processed_at: new Date().toISOString() }).eq("provider", "ghala").eq("delivery_id", deliveryId);
      return;
    }
    await processGuestMessage("whatsapp", incoming.phone, incoming.text, deliveryId);
    await supabase.from("booking_assistant_events").update({ customer_phone: incoming.phone, status: "processed", processed_at: new Date().toISOString() }).eq("provider", "ghala").eq("delivery_id", deliveryId);
    return;
  }

  if (event === "message.status") {
    const data = asObject(payload.data);
    const message = asObject(data.message || payload.message || data);
    const providerMessageId = String(message.id || message.message_id || data.message_id || payload.message_id || "");
    const status = String(message.status || data.status || payload.status || "").toUpperCase();
    const allowed = ["SENT", "DELIVERED", "READ", "PLAYED", "FAILED"].includes(status) ? status : "unknown";
    if (providerMessageId) {
      await supabase.from("booking_assistant_outbox").update({ delivery_status: allowed, last_error_code: allowed === "FAILED" ? formatProviderFailure(message.error || data.error || message.failure_reason || data.failure_reason, message.meta_codes || data.meta_codes) : null, updated_at: new Date().toISOString() }).eq("channel", "whatsapp").eq("provider_message_id", providerMessageId);
    }
    await supabase.from("booking_assistant_events").update({ status: "processed", processed_at: new Date().toISOString() }).eq("provider", "ghala").eq("delivery_id", deliveryId);
    return;
  }
  await supabase.from("booking_assistant_events").update({ status: "ignored", processed_at: new Date().toISOString() }).eq("provider", "ghala").eq("delivery_id", deliveryId);
}

serve(async (req) => {
  if (req.method !== "POST") return new Response("Method not allowed", { status: 405 });
  const secret = Deno.env.get("GHALA_WEBHOOK_SECRET");
  if (!secret) return new Response("Webhook is not configured", { status: 503 });
  const raw = await req.text();
  const timestamp = req.headers.get("X-Ghala-Timestamp") || "";
  const signature = req.headers.get("X-Ghala-Signature") || "";
  if (!await verifyGhalaSignature(raw, timestamp, signature, secret)) return new Response("Invalid signature", { status: 401 });
  const event = req.headers.get("X-Ghala-Event") || "";
  const deliveryId = req.headers.get("X-Ghala-Delivery") || "";
  if (!deliveryId || deliveryId.length > 200) return new Response("Missing delivery id", { status: 400 });

  let payload: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return new Response("Invalid event body", { status: 400 });
    payload = parsed as Record<string, unknown>;
  } catch { return new Response("Invalid JSON", { status: 400 }); }
  const supabase = createAdminClient();
  const { error } = await supabase.from("booking_assistant_events").insert({ provider: "ghala", delivery_id: deliveryId, event_type: event, status: "processing" });
  if (error?.code === "23505") {
    const { data: prior } = await supabase.from("booking_assistant_events").select("status").eq("provider", "ghala").eq("delivery_id", deliveryId).maybeSingle();
    if (prior?.status !== "failed") return new Response("OK", { status: 200 });
    const { data: claimed } = await supabase.from("booking_assistant_events").update({ status: "processing", error_code: null }).eq("provider", "ghala").eq("delivery_id", deliveryId).eq("status", "failed").select("id").maybeSingle();
    if (!claimed) return new Response("OK", { status: 200 });
  }
  if (error && error.code !== "23505") return new Response("Unable to record event", { status: 503 });

  const work = processEvent(supabase, event, payload, deliveryId).catch(async (error) => {
    await supabase.from("booking_assistant_events").update({ status: "failed", error_code: error instanceof Error ? error.message.slice(0, 100) : "handler_error" }).eq("provider", "ghala").eq("delivery_id", deliveryId);
    console.error("Ghala event processing failed", { deliveryId, event });
  });
  const edge = (globalThis as typeof globalThis & { EdgeRuntime?: { waitUntil?: (promise: Promise<unknown>) => void } }).EdgeRuntime;
  if (edge?.waitUntil) edge.waitUntil(work);
  else await work;
  return new Response("OK", { status: 200 });
});
