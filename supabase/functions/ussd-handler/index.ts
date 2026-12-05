import { serve } from "https://deno.land/std@0.190.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { normalizePhone } from "../_shared/logic.ts";

type ServiceKind = "accommodation" | "ride" | "event_hall" | "tourism";
type Listing = {
  id: string;
  title: string;
  city: string;
  provider_id: string;
  type?: string;
  price_per_night?: number;
  price_per_day?: number;
  price_per_hour?: number;
  provider?: { business_phone?: string | null; business_email?: string | null } | null;
};

type SnippeSessionResponse = {
  data?: {
    checkout_url?: string;
    payment_link_url?: string;
    reference?: string;
  };
};

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

const serviceConfig: Record<ServiceKind, { table: string; label: string; rate: string; unit: string }> = {
  accommodation: { table: "accommodations", label: "Accommodation", rate: "price_per_night", unit: "nights" },
  ride: { table: "rides", label: "Ride", rate: "price_per_day", unit: "days" },
  event_hall: { table: "event_halls", label: "Event venue", rate: "price_per_hour", unit: "hours" },
  tourism: { table: "rides", label: "Tour or attraction", rate: "price_per_day", unit: "days" },
};

const reply = (text: string, status = 200) => new Response(text, {
  status,
  headers: { ...corsHeaders, "Content-Type": "text/plain; charset=utf-8" },
});

const menu = "CON Welcome to SafariStay\n1. Accommodation\n2. Rides\n3. Event venues\n4. Tours & attractions\n5. My bookings\n6. Help";

function validDate(value: string): string | null {
  if (!/^\d{8}$/.test(value)) return null;
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(4, 6));
  const day = Number(value.slice(6, 8));
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
  return `${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6, 8)}`;
}

function addDays(date: string, days: number): string {
  const value = new Date(`${date}T00:00:00Z`);
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}

async function loadListings(supabase: ReturnType<typeof createClient>, kind: ServiceKind, city?: string) {
  const { table, rate } = serviceConfig[kind];
  let query = supabase.from(table)
    .select(`id,title,city,type,provider_id,${rate},provider:providers(business_phone,business_email)`)
    .eq("available", true)
    .eq("status", "approved")
    .order("title")
    .limit(100);
  if (kind === "tourism") query = query.or("type.ilike.%tour%,type.ilike.%attraction%,type.ilike.%excursion%,type.ilike.%safari%,type.ilike.%sightseeing%");
  if (city) query = query.eq("city", city);
  const { data, error } = await query;
  if (error) throw error;
  const listings = (data || []) as Listing[];
  return kind === "tourism"
    ? listings.filter((listing) => /tour|attraction|excursion|safari|sightseeing/i.test(listing.type || ""))
    : listings;
}

serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });
  if (req.method !== "POST") return reply("END Method not allowed.", 405);

  const expectedToken = Deno.env.get("AT_USSD_TOKEN");
  const suppliedToken = new URL(req.url).searchParams.get("token");
  if (!expectedToken || suppliedToken !== expectedToken) return reply("END USSD service is not configured.", 503);

  try {
    const contentType = req.headers.get("content-type") || "";
    let callback: Record<string, unknown>;
    if (contentType.includes("application/json")) {
      callback = await req.json();
    } else {
      const fields = new URLSearchParams(await req.text());
      callback = Object.fromEntries(fields.entries());
    }
    const sessionId = String(callback.sessionId || "");
    const phoneNumber = String(callback.phoneNumber || "").trim();
    const text = String(callback.text || "").trim();
    if (!sessionId || !/^\+?[\d\s()-]{7,20}$/.test(phoneNumber)) return reply("END We could not read your phone number. Please try again.");

    const supabaseUrl = Deno.env.get("SUPABASE_URL");
    const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
    if (!supabaseUrl || !serviceRoleKey) return reply("END Booking service is temporarily unavailable.", 503);
    const supabase = createClient(supabaseUrl, serviceRoleKey, { auth: { persistSession: false } });

    if (!text) return reply(menu);
    const parts = text.split("*");
    const root = parts[0];
    if (root === "6" && parts.length === 1) {
      return reply("END SafariStay: Choose a stay, ride, tour, or venue. Pay by the SMS link to confirm; use My bookings to check status.");
    }
    if (root === "5" && parts.length === 1) {
      const { data, error } = await supabase.from("bookings")
        .select("id,service_type,total_amount,status,created_at")
        .eq("customer_phone", phoneNumber)
        .order("created_at", { ascending: false })
        .limit(3);
      if (error) throw error;
      if (!data?.length) return reply("END No bookings found for this phone number.");
      const rows = data.map((booking, i) => `${i + 1}. ${booking.service_type.replace("_", " ")} - ${booking.status} - TSh ${booking.total_amount}`).join("\n");
      return reply(`END Your recent bookings:\n${rows}`);
    }

    const kind: ServiceKind | null = root === "1" ? "accommodation" : root === "2" ? "ride" : root === "3" ? "event_hall" : root === "4" ? "tourism" : null;
    const bookingKind = kind === "tourism" ? "ride" : kind;
    if (!kind || !bookingKind) return reply(`${menu}\n0. Start again`);
    if (parts.length === 2 && parts[1] === "0") return reply("END Booking request cancelled.");
    if (parts.length === 1) {
      const listings = await loadListings(supabase, kind);
      const cities = [...new Set(listings.map((listing) => listing.city).filter(Boolean))].slice(0, 5);
      if (!cities.length) return reply("END There are no available listings in this category yet.");
      return reply(`CON Choose a ${kind === "tourism" ? "tour destination" : `${serviceConfig[kind].label.toLowerCase()} location`}:\n${cities.map((city, i) => `${i + 1}. ${city}`).join("\n")}\n0. Cancel`);
    }

    const cityIndex = Number(parts[1]) - 1;
    const allListings = await loadListings(supabase, kind);
    const cities = [...new Set(allListings.map((listing) => listing.city).filter(Boolean))].slice(0, 5);
    if (!Number.isInteger(cityIndex) || !cities[cityIndex]) return reply("END Invalid location. Please dial again.");
    const city = cities[cityIndex];
    const listings = await loadListings(supabase, kind, city);
    if (parts.length === 2) {
      const choices = listings.slice(0, 5);
      if (!choices.length) return reply("END There are no available listings in this location yet.");
      const rateKey = serviceConfig[kind].rate as keyof Listing;
      const rows = choices.map((listing, i) => `${i + 1}. ${listing.title} - TSh ${listing[rateKey]}`).join("\n");
      return reply(`CON Choose a ${kind === "tourism" ? "tour or attraction" : "listing"}:\n${rows}\n0. Cancel`);
    }

    const listingIndex = Number(parts[2]) - 1;
    if (parts.length === 3 && parts[2] === "0") return reply("END Booking request cancelled.");
    const listing = listings[listingIndex];
    if (!Number.isInteger(listingIndex) || !listing || listingIndex >= 5) return reply("END Invalid listing. Please dial again.");
    const { unit } = serviceConfig[kind];
    if (parts.length === 3) return reply("CON Enter start/check-in date as YYYYMMDD:");

    const today = new Date().toISOString().slice(0, 10);
    const dateIndex = parts.findIndex((part, index) => index >= 3 && (validDate(part) || "") >= today && !!validDate(part));
    if (dateIndex < 0) return reply("CON Enter a valid date today or later as YYYYMMDD:");
    const date = validDate(parts[dateIndex])!;

    const quantityIndex = parts.findIndex((part, index) => index > dateIndex && Number.isInteger(Number(part)) && Number(part) >= 1 && Number(part) <= 30);
    if (quantityIndex < 0) return reply(`CON Enter a whole number of ${unit} from 1 to 30:`);
    const quantity = Number(parts[quantityIndex]);
    const rateKey = serviceConfig[kind].rate as keyof Listing;
    const rate = Number(listing[rateKey] || 0);
    if (!Number.isFinite(rate) || rate <= 0) return reply("END This listing is not available for booking.");
    const total = Math.round(rate * quantity * 100) / 100;
    const endDate = addDays(date, kind === "event_hall" ? 0 : quantity);

    if (parts.length <= quantityIndex + 1) {
      const dateLabel = kind === "accommodation" ? `Check-in ${date}` : kind === "ride" ? `Start ${date}` : kind === "tourism" ? `Tour date ${date}` : `Event date ${date}`;
      return reply(`CON ${listing.title}\n${dateLabel}\n${quantity} ${unit}\nTotal TSh ${total}\n1. Continue to payment\n0. Cancel`);
    }
    const decisionIndex = parts.findIndex((part, index) => index > quantityIndex && ["0", "1"].includes(part));
    if (decisionIndex < 0) return reply("CON Reply 1 to send the request or 0 to cancel.");
    if (parts[decisionIndex] === "0") return reply("END Booking request cancelled.");

    let { data: existingBooking, error: existingBookingError } = await supabase.from("bookings")
      .select("id,status,payment_checkout_url")
      .eq("ussd_session_id", sessionId)
      .maybeSingle();
    if (existingBookingError) throw existingBookingError;
    // A guest may restart the USSD menu after a timeout or missed SMS. Reuse
    // their own matching pending hold so the second session can continue to
    // payment instead of colliding with the availability guard.
    if (!existingBooking) {
      const pending = await supabase.from("bookings")
        .select("id,status,payment_checkout_url,customer_phone,check_in,check_out,start_date,end_date,created_at")
        .eq("service_id", listing.id)
        .eq("status", "pending")
        .gt("created_at", new Date(Date.now() - 60 * 60 * 1000).toISOString())
        .order("created_at", { ascending: false })
        .limit(50);
      if (pending.error) throw pending.error;
      const ownHolds = (pending.data || []).filter((booking) => normalizePhone(booking.customer_phone || "") === normalizePhone(phoneNumber));
      const ownsExactDates = (booking: typeof ownHolds[number]) => kind === "accommodation"
        ? booking.check_in === date && booking.check_out === endDate
        : booking.start_date === date && booking.end_date === endDate;
      existingBooking = ownHolds.find(ownsExactDates) || null;

      // Release only this guest's stale/changed quote when it overlaps the
      // newly selected period. Never cancel a pending hold owned by another guest.
      if (!existingBooking) {
        const overlaps = (booking: typeof ownHolds[number]) => kind === "accommodation"
          ? Boolean(booking.check_in && booking.check_out && booking.check_in < endDate && booking.check_out > date)
          : Boolean(booking.start_date && booking.end_date && booking.start_date <= endDate && booking.end_date >= date);
        const replaceableIds = ownHolds.filter((booking) => overlaps(booking) && !booking.payment_checkout_url).map((booking) => booking.id);
        if (replaceableIds.length) {
          const { error: releaseError } = await supabase.from("bookings").update({ status: "cancelled" }).in("id", replaceableIds).eq("status", "pending");
          if (releaseError) throw releaseError;
        }
      }
    }
    if (existingBooking?.status === "confirmed") return reply(`END Payment received. Your booking is confirmed. Ref ${existingBooking.id.slice(0, 8)}.`);
    if (existingBooking?.status === "cancelled") return reply("END This booking request was cancelled. Please start again.");

    const confirmed = await supabase.from("bookings")
      .select("id,customer_phone,check_in,check_out,start_date,end_date")
      .eq("service_id", listing.id)
      .eq("status", "confirmed")
      .order("created_at", { ascending: false })
      .limit(50);
    if (confirmed.error) throw confirmed.error;
    const ownConfirmedBooking = (confirmed.data || []).find((booking) => {
      if (normalizePhone(booking.customer_phone || "") !== normalizePhone(phoneNumber)) return false;
      return kind === "accommodation"
        ? Boolean(booking.check_in && booking.check_out && booking.check_in < endDate && booking.check_out > date)
        : Boolean(booking.start_date && booking.end_date && booking.start_date <= endDate && booking.end_date >= date);
    });
    if (ownConfirmedBooking) return reply(`END You already have a confirmed booking for these dates. Ref ${ownConfirmedBooking.id.slice(0, 8)}. Send STATUS by SMS for details.`);

    const notes = kind === "event_hall" ? `USSD request; duration: ${quantity} hours` : kind === "tourism" ? `USSD tour request; duration: ${quantity} days` : "USSD booking request";
    let bookingId = existingBooking?.id;
    if (!bookingId) {
      bookingId = crypto.randomUUID();
      const booking = {
        id: bookingId,
        user_id: null,
        provider_id: listing.provider_id,
        service_type: bookingKind,
        service_id: listing.id,
        check_in: kind === "accommodation" ? date : null,
        check_out: kind === "accommodation" ? endDate : null,
        start_date: bookingKind === "ride" || bookingKind === "event_hall" ? date : null,
        end_date: bookingKind === "ride" ? endDate : bookingKind === "event_hall" ? date : null,
        guests: 1,
        total_amount: total,
        status: "pending",
        notes,
        customer_phone: phoneNumber,
        booking_source: "ussd",
        ussd_session_id: sessionId,
      };
      const { error: bookingError } = await supabase.from("bookings").insert(booking);
      if (bookingError?.code === "P0001") {
        console.warn("USSD booking quote became unavailable before confirmation", { sessionId, serviceId: listing.id });
        return reply("END Sorry, this stay or date is no longer available. Please dial again and choose another available option or date.");
      }
      if (bookingError) throw bookingError;
    }

    let checkoutUrl = existingBooking?.payment_checkout_url || "";
    let paymentReference: string | null = null;
    if (!checkoutUrl) {
      const snippeApiKey = Deno.env.get("SNIPPE_API_KEY");
      if (!snippeApiKey) {
        await supabase.from("bookings").update({ status: "cancelled" }).eq("id", bookingId);
        return reply("END Online payment is unavailable right now. Please try again later.");
      }

      let paymentData: SnippeSessionResponse = {};
      let paymentOk = false;
      try {
        const paymentResponse = await fetch("https://api.snippe.sh/api/v1/sessions", {
          method: "POST",
          headers: {
            "Authorization": `Bearer ${snippeApiKey}`,
            "Content-Type": "application/json",
            "Idempotency-Key": bookingId,
          },
          body: JSON.stringify({
            amount: Math.round(total),
            currency: "TZS",
            allowed_methods: ["mobile_money"],
            customer: { phone: phoneNumber },
            webhook_url: `${supabaseUrl}/functions/v1/snippe-webhook`,
            description: `SafariStay booking: ${listing.title}`,
            metadata: {
              booking_id: bookingId,
              service_type: bookingKind,
              service_name: listing.title,
            },
            expires_in: 3600,
            line_items: [{ name: listing.title, quantity, unit_price: Math.round(rate) }],
            display: {
              show_line_items: true,
              show_description: true,
              theme: "light",
              success_message: "Payment received. Your booking is confirmed.",
              button_text: "Pay Now",
            },
          }),
        });
        paymentData = await paymentResponse.json() as SnippeSessionResponse;
        paymentOk = paymentResponse.ok;
      } catch (paymentError) {
        console.error("USSD Snippe request failed:", paymentError);
        await supabase.from("bookings").update({ status: "cancelled" }).eq("id", bookingId);
        return reply("END We could not create a payment link. Please try again later.");
      }
      checkoutUrl = paymentData.data?.payment_link_url || paymentData.data?.checkout_url || "";
      paymentReference = paymentData.data?.reference || null;
      if (!paymentOk || !checkoutUrl) {
        console.error("USSD Snippe session creation failed:", paymentData);
        await supabase.from("bookings").update({ status: "cancelled" }).eq("id", bookingId);
        return reply("END We could not create a payment link. Please try again later.");
      }

      const { error: paymentSaveError } = await supabase.from("bookings")
        .update({ payment_checkout_url: checkoutUrl, payment_reference: paymentReference })
        .eq("id", bookingId);
      if (paymentSaveError) {
        console.error("Could not save USSD payment details:", paymentSaveError);
      }
    }

    const provider = listing.provider;
    let smsAccepted = false;
    try {
      const notificationResponse = await fetch(`${supabaseUrl}/functions/v1/send-booking-notification`, {
        method: "POST",
        headers: { "Content-Type": "application/json", apikey: serviceRoleKey, Authorization: `Bearer ${serviceRoleKey}` },
        body: JSON.stringify({
          type: bookingKind,
          serviceName: listing.title,
          customerPhone: phoneNumber,
          providerPhone: provider?.business_phone || undefined,
          providerEmail: provider?.business_email || undefined,
          checkIn: kind === "accommodation" ? date : undefined,
          checkOut: kind === "accommodation" ? endDate : undefined,
          startDate: bookingKind === "ride" ? date : undefined,
          endDate: bookingKind === "ride" ? endDate : undefined,
          eventDate: kind === "event_hall" ? date : undefined,
          hours: kind === "event_hall" ? quantity : undefined,
          totalAmount: total,
          bookingStatus: "pending",
          smsSenderMode: "default",
          bookingId,
          checkoutUrl,
          language: phoneNumber.startsWith("+255") ? "sw" : "en",
        }),
      });
      if (notificationResponse.ok) {
        const notificationResult = await notificationResponse.json();
        smsAccepted = notificationResult?.results?.sms?.sent === true;
      } else {
        console.error("USSD booking notification failed:", await notificationResponse.text());
      }
    } catch (notificationError) {
      console.error("USSD booking notification failed:", notificationError);
    }

    return reply(`END Ref ${bookingId.slice(0, 8)}.${smsAccepted ? " Check SMS for the payment link. Pay to confirm." : ` SMS not sent. Pay here: ${checkoutUrl}`}`);
  } catch (error) {
    console.error("USSD booking error:", error);
    return reply("END We could not process that request. Please try again later.", 500);
  }
});
