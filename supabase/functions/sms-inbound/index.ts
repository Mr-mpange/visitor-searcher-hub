import { serve } from "https://deno.land/std@0.190.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

type IncomingSms = {
  from?: string;
  text?: string;
  linkId?: string;
  linkid?: string;
  id?: string;
  date?: string;
  to?: string;
};

const HELP = "SafariStay SMS: Reply STATUS for recent bookings, PAY for your latest payment link, or HELP for this menu.";

function normalizePhone(value: string): string {
  const digits = value.replace(/\D/g, "");
  if (digits.startsWith("00")) return `+${digits.slice(2)}`;
  if (digits.length === 9) return `+255${digits}`;
  if (digits.startsWith("0") && digits.length === 10) return `+255${digits.slice(1)}`;
  return `+${digits}`;
}

async function parseIncoming(req: Request): Promise<IncomingSms> {
  const type = req.headers.get("content-type") || "";
  if (type.includes("application/json")) return await req.json();
  const params = new URLSearchParams(await req.text());
  return Object.fromEntries(params.entries());
}

serve(async (req) => {
  if (req.method !== "POST") return new Response("Method not allowed", { status: 405 });

  const expectedToken = Deno.env.get("AT_SMS_CALLBACK_TOKEN");
  if (!expectedToken) return new Response("SMS callback is not configured", { status: 503 });
  if (new URL(req.url).searchParams.get("token") !== expectedToken) {
    return new Response("Unauthorized", { status: 401 });
  }

  try {
    const incoming = await parseIncoming(req);
    const sender = typeof incoming.from === "string" ? incoming.from.trim() : "";
    const rawText = typeof incoming.text === "string" ? incoming.text.trim() : "";
    if (!/^\+?[\d\s()-]{7,20}$/.test(sender) || !rawText || rawText.length > 1000) {
      return new Response("OK", { status: 200 });
    }

    const atApiKey = Deno.env.get("AT_API_KEY");
    const atUsername = Deno.env.get("AT_USERNAME") || "sandbox";
    if (!atApiKey) return new Response("SMS is not configured", { status: 503 });

    const command = rawText.split(/\s+/)[0].toUpperCase();
    let message = HELP;
    const normalizedSender = normalizePhone(sender);

    if (command === "STATUS" || command === "PAY") {
      const supabaseUrl = Deno.env.get("SUPABASE_URL");
      const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
      if (!supabaseUrl || !serviceRoleKey) throw new Error("Booking lookup is not configured");
      const supabase = createClient(supabaseUrl, serviceRoleKey, { auth: { persistSession: false } });
      const phoneDigits = normalizedSender.slice(1);
      const phoneVariants = [normalizedSender, phoneDigits, `00${phoneDigits}`];
      if (phoneDigits.startsWith("255") && phoneDigits.length === 12) {
        phoneVariants.push(`0${phoneDigits.slice(3)}`, phoneDigits.slice(3));
      }
      const { data, error } = await supabase.from("bookings")
        .select("id,service_type,status,total_amount,payment_checkout_url,created_at,customer_phone")
        .in("customer_phone", phoneVariants)
        .order("created_at", { ascending: false })
        .limit(20);
      if (error) throw error;
      const bookings = (data || []).filter((booking) => normalizePhone(String(booking.customer_phone)) === normalizedSender);

      if (command === "STATUS") {
        message = bookings.length
          ? `SafariStay bookings: ${bookings.slice(0, 3).map((booking) => `${booking.id.slice(0, 8)} ${String(booking.status).toUpperCase()} TSh ${booking.total_amount}`).join("; ")}. Reply PAY for the latest pending payment link.`
          : "SafariStay: No bookings found for this number. Reply HELP for SMS commands.";
      } else {
        const pending = bookings.find((booking) => booking.status === "pending" && booking.payment_checkout_url);
        message = pending
          ? `SafariStay payment for booking ${pending.id.slice(0, 8)} (TSh ${pending.total_amount}): ${pending.payment_checkout_url}`
          : "SafariStay: No unpaid booking with a payment link was found for this number. Reply STATUS to check recent bookings.";
      }
    } else if (command === "HELP" || command === "MENU" || command === "HI" || command === "START") {
      message = HELP;
    } else {
      message = "SafariStay: I did not recognize that command. Reply HELP for options, STATUS for bookings, or PAY for your payment link.";
    }

    const endpoint = atUsername === "sandbox"
      ? "https://api.sandbox.africastalking.com/version1/messaging"
      : "https://api.africastalking.com/version1/messaging";
    const from = Deno.env.get("AT_SHORTCODE");
    const linkId = incoming.linkId || incoming.linkid;
    const payload: Record<string, string> = { username: atUsername, to: sender, message };
    if (from) payload.from = from;
    if (linkId && String(linkId).length < 200) payload.linkId = String(linkId);

    const response = await fetch(endpoint, {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded", apiKey: atApiKey },
      body: new URLSearchParams(payload),
    });
    const result = await response.json().catch(() => ({}));
    const recipients = result?.SMSMessageData?.Recipients || [];
    const accepted = response.ok && recipients.some((item: { statusCode?: number | string }) => [100, 101, 102].includes(Number(item.statusCode)));
    if (!accepted) {
      console.error("Inbound SMS reply was rejected", { status: response.status, message: result?.SMSMessageData?.Message });
      // Return 200 so Africa's Talking does not redeliver the same inbound SMS and trigger duplicate replies.
      return new Response("OK", { status: 200 });
    }

    console.log("Inbound SMS reply queued", { sender: normalizedSender, command, inboundId: incoming.id || null });
    return new Response("OK", { status: 200 });
  } catch (error) {
    console.error("Incoming SMS handler failed", error);
    return new Response("Unable to process SMS", { status: 500 });
  }
});
