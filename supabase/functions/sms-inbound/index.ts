import { serve } from "https://deno.land/std@0.190.0/http/server.ts";
import { createAdminClient, processGuestMessage } from "../_shared/assistant.ts";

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
    const sender = typeof incoming.from === "string" ? incoming.from.trim() : "";
    let text = typeof incoming.text === "string" ? incoming.text.trim() : "";
    const keyword = Deno.env.get("AT_SMS_KEYWORD")?.trim();
    if (keyword) {
      const originalText = text;
      text = text.replace(new RegExp(`^${keyword.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b[,:;]?\\s*`, "i"), "").trim();
      if (!text && originalText.toLowerCase() === keyword.toLowerCase()) text = "HELP";
    }
    if (!/^\+?[\d\s()-]{7,20}$/.test(sender) || !text || text.length > 1000) return new Response("OK", { status: 200 });

    const supabase = createAdminClient();
    const fallbackBytes = new TextEncoder().encode(`${sender}\n${incoming.date || ""}\n${text}`);
    const fallbackDigest = await crypto.subtle.digest("SHA-256", fallbackBytes);
    const fallbackId = [...new Uint8Array(fallbackDigest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
    const eventId = String(incoming.id || fallbackId).slice(0, 200);
    const { error: insertError } = await supabase.from("booking_assistant_events").insert({ provider: "africas_talking", delivery_id: eventId, customer_phone: sender, event_type: "sms.inbound", status: "processing" });
    if (insertError?.code === "23505") {
      const { data: prior } = await supabase.from("booking_assistant_events").select("status,created_at").eq("provider", "africas_talking").eq("delivery_id", eventId).maybeSingle();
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

    const work = (async () => {
    try {
      await processGuestMessage("sms", sender, text, eventId, typeof incoming.linkId === "string" ? incoming.linkId : typeof incoming.linkid === "string" ? incoming.linkid : typeof incoming.LinkId === "string" ? incoming.LinkId : undefined);
      await supabase.from("booking_assistant_events").update({ status: "processed", processed_at: new Date().toISOString() }).eq("provider", "africas_talking").eq("delivery_id", eventId);
    } catch (error) {
      await supabase.from("booking_assistant_events").update({ status: "failed", error_code: error instanceof Error ? error.message.slice(0, 100) : "handler_error" }).eq("provider", "africas_talking").eq("delivery_id", eventId);
      throw error;
    }
    })();
    // Complete the reply before acknowledging Africa's Talking. The event is
    // idempotent, so a provider retry after a timeout cannot duplicate a send.
    await work;
    return new Response("OK", { status: 200 });
  } catch (error) {
    console.error("SMS webhook failed", { message: error instanceof Error ? error.message.slice(0, 100) : "handler_error" });
    return new Response("Unable to process message", { status: 500 });
  }
});
