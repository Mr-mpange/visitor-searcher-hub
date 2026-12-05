import { serve } from "https://deno.land/std@0.190.0/http/server.ts";
import { createAdminClient, processGuestMessage } from "../_shared/assistant.ts";
import { normalizePhone } from "../_shared/logic.ts";
import { safePhoneSuffix } from "../_shared/africastalking.ts";

serve(async (req) => {
  if (req.method !== "POST") return new Response("Method not allowed", { status: 405 });
  const token = Deno.env.get("AT_SMS_CALLBACK_TOKEN");
  if (!token) return new Response("SMS callback is not configured", { status: 503 });
  if (new URL(req.url).searchParams.get("token") !== token) return new Response("Unauthorized", { status: 401 });

  try {
    const contentType = req.headers.get("content-type") || "";
    const incoming = contentType.includes("application/json")
      ? await req.json()
      : Object.fromEntries(new URLSearchParams(await req.text()).entries());
    const originalSender = typeof incoming.from === "string" ? incoming.from.trim() : "";
    const sender = normalizePhone(originalSender);
    const recipientShortcode = typeof incoming.to === "string" ? incoming.to.trim() : "";
    let text = typeof incoming.text === "string" ? incoming.text.trim() : "";
    const providerMessageId = typeof incoming.id === "string" || typeof incoming.id === "number" ? String(incoming.id).trim() : "";
    const receivedAt = typeof incoming.date === "string" ? incoming.date.trim() : "";
    const keyword = Deno.env.get("AT_SMS_KEYWORD")?.trim();
    if (keyword) {
      const originalText = text;
      text = text.replace(new RegExp(`^${keyword.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b[,:;]?\\s*`, "i"), "").trim();
      if (!text && originalText.toLowerCase() === keyword.toLowerCase()) text = "HELP";
    }
    if (!/^\+[1-9]\d{7,14}$/.test(sender) || !text || text.length > 1600) {
      console.warn("Africa's Talking inbound SMS rejected by validation", { hasSender: Boolean(originalSender), hasText: Boolean(text), textLength: text.length });
      return new Response("OK", { status: 200 });
    }

    const supabase = createAdminClient();
    const fallbackBytes = new TextEncoder().encode(`${sender}\n${recipientShortcode}\n${receivedAt}\n${text}`);
    const fallbackDigest = await crypto.subtle.digest("SHA-256", fallbackBytes);
    const fallbackId = [...new Uint8Array(fallbackDigest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
    const eventId = String(providerMessageId || fallbackId).slice(0, 200);
    console.info("Africa's Talking inbound SMS received", { eventId, phoneSuffix: safePhoneSuffix(sender), hasTo: Boolean(recipientShortcode), hasProviderId: Boolean(providerMessageId), hasDate: Boolean(receivedAt), textLength: text.length });
    const { error: insertError } = await supabase.from("booking_assistant_events").insert({ provider: "africas_talking", delivery_id: eventId, customer_phone: sender, event_type: "sms.inbound", status: "processing" });
    if (insertError?.code === "23505") {
      const { data: prior } = await supabase.from("booking_assistant_events").select("status,created_at").eq("provider", "africas_talking").eq("delivery_id", eventId).maybeSingle();
      console.info("Africa's Talking duplicate SMS callback", { eventId, priorStatus: prior?.status || "unknown" });
      if (prior?.status === "processing" && Date.now() - Date.parse(prior.created_at) > 30_000) {
        const staleBefore = new Date(Date.now() - 30_000).toISOString();
        const { data: claimed } = await supabase.from("booking_assistant_events").update({ created_at: new Date().toISOString(), error_code: null }).eq("provider", "africas_talking").eq("delivery_id", eventId).eq("status", "processing").lt("created_at", staleBefore).select("id").maybeSingle();
        if (!claimed) return new Response("OK", { status: 200 });
      } else if (prior?.status === "failed") {
        const { data: claimed } = await supabase.from("booking_assistant_events").update({ status: "processing", created_at: new Date().toISOString(), error_code: null }).eq("provider", "africas_talking").eq("delivery_id", eventId).eq("status", "failed").select("id").maybeSingle();
        if (!claimed) return new Response("OK", { status: 200 });
      } else {
        return new Response("OK", { status: 200 });
      }
    }
    if (insertError && insertError.code !== "23505") throw insertError;

    const linkId = typeof incoming.linkId === "string" ? incoming.linkId : typeof incoming.linkid === "string" ? incoming.linkid : typeof incoming.LinkId === "string" ? incoming.LinkId : undefined;
    console.info("Africa's Talking webhook acknowledged; processing asynchronously", { eventId });
    const work = (async () => {
      const startedAt = Date.now();
      try {
        await processGuestMessage("sms", sender, text, eventId, linkId, recipientShortcode);
        const { error } = await supabase.from("booking_assistant_events").update({ status: "processed", processed_at: new Date().toISOString(), error_code: null }).eq("provider", "africas_talking").eq("delivery_id", eventId);
        if (error) throw error;
        console.info("Africa's Talking inbound SMS processing completed", { eventId, elapsedMs: Date.now() - startedAt });
      } catch (error) {
        await supabase.from("booking_assistant_events").update({ status: "failed", error_code: error instanceof Error ? error.message.slice(0, 100) : "handler_error" }).eq("provider", "africas_talking").eq("delivery_id", eventId);
        console.error("Africa's Talking inbound SMS processing failed", { eventId, elapsedMs: Date.now() - startedAt, code: error instanceof Error ? error.message.slice(0, 100) : "handler_error" });
      }
    })();
    const edge = (globalThis as typeof globalThis & { EdgeRuntime?: { waitUntil?: (promise: Promise<unknown>) => void } }).EdgeRuntime;
    if (edge?.waitUntil) edge.waitUntil(work);
    else await work;
    return new Response("OK", { status: 200 });
  } catch (error) {
    console.error("Africa's Talking SMS webhook failed", { code: error instanceof Error ? error.message.slice(0, 100) : "handler_error" });
    return new Response("Unable to process message", { status: 500 });
  }
});
