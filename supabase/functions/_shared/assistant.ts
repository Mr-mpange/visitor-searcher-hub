import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { canFallbackToGemini, explicitlyConfirmed, geminiFunctionResponseTurn, includesCalendarDate, isPaymentClaim, normalizePhone, parseCalendarDate, parseStayFollowup, resolveStayCheckout, selectAssistantProvider, validISODate } from "./logic.ts";
import { resolveAfricaTalkingConfig, safePhoneSuffix, sendAfricaTalkingSms } from "./africastalking.ts";

export type Channel = "whatsapp" | "sms";
type ServiceType = "accommodation" | "ride" | "event_hall";
type Context = { request?: Record<string, unknown>; options?: Record<string, unknown>[]; selected?: Record<string, unknown>; quote?: Record<string, unknown>; awaiting_confirmation?: boolean; awaiting_stay_details?: boolean; booking_id?: string; recent_context?: unknown[] };
const serviceTables: Record<ServiceType, { table: string; rate: string; unit: string }> = {
  accommodation: { table: "accommodations", rate: "price_per_night", unit: "night" },
  ride: { table: "rides", rate: "price_per_day", unit: "day" },
  event_hall: { table: "event_halls", rate: "price_per_hour", unit: "hour" },
};

function currentTzDate(): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Dar_es_Salaam", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
}

function phoneVariants(phone: string): string[] {
  const digits = phone.slice(1);
  const variants = [phone, digits, `00${digits}`];
  if (digits.startsWith("255") && digits.length === 12) variants.push(`0${digits.slice(3)}`, digits.slice(3));
  return variants;
}

function requiredEnv(name: string): string {
  const value = Deno.env.get(name);
  if (!value) throw new Error(`Missing ${name}`);
  return value;
}

function sanitizeSmsText(value: string): string {
  return value
    .replace(/```[\s\S]*?```/g, "")
    .replace(/^\s{0,3}#{1,6}\s*/gm, "")
    .replace(/\*\*(.*?)\*\*/g, "$1")
    .replace(/__(.*?)__/g, "$1")
    .replace(/(?<!\*)\*([^*]+)\*(?!\*)/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/^\s*[-*]\s+/gm, "• ")
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g, "$1: $2")
    .trim();
}

function fillTemplateMarkers(value: unknown, message: string, phone: string): unknown {
  if (typeof value === "string") return value.replaceAll("{{MESSAGE}}", message).replaceAll("{{PHONE}}", phone.replace(/\D/g, ""));
  if (Array.isArray(value)) return value.map((item) => fillTemplateMarkers(item, message, phone));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, fillTemplateMarkers(item, message, phone)]));
  return value;
}

function geminiSafeSchema(schema: Record<string, unknown>): Record<string, unknown> {
  const output: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(schema)) {
    if (["additionalProperties", "minLength", "maxLength"].includes(key) || (key === "required" && Array.isArray(value) && value.length === 0)) continue;
    if (value && typeof value === "object" && !Array.isArray(value)) output[key] = geminiSafeSchema(value as Record<string, unknown>);
    else if (Array.isArray(value)) output[key] = value.map((item) => item && typeof item === "object" && !Array.isArray(item) ? geminiSafeSchema(item as Record<string, unknown>) : item);
    else output[key] = value;
  }
  return output;
}

function geminiFunctionDeclarations() {
  return functionTools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    parameters: geminiSafeSchema(tool.parameters),
  }));
}

export function createAdminClient() {
  return createClient(requiredEnv("SUPABASE_URL"), requiredEnv("SUPABASE_SERVICE_ROLE_KEY"), { auth: { persistSession: false } });
}

async function loadBookings(supabase: ReturnType<typeof createAdminClient>, phone: string) {
  const { data, error } = await supabase.from("bookings").select("id,service_type,service_id,status,total_amount,created_at,customer_phone,payment_checkout_url,payment_reference,check_in,check_out,start_date,end_date,guests")
    .in("customer_phone", phoneVariants(phone)).order("created_at", { ascending: false }).limit(20);
  if (error) throw error;
  return (data || []).filter((booking) => normalizePhone(String(booking.customer_phone || "")) === phone);
}

async function bookingCommand(supabase: ReturnType<typeof createAdminClient>, phone: string, command: "STATUS" | "PAY", reference?: string): Promise<string> {
  const bookings = await loadBookings(supabase, phone);
  if (reference) {
    if (reference.length < 4 || reference.length > 36 || !/^[a-f0-9-]+$/i.test(reference)) return "Please send the first 8 characters of the booking reference. / Tafadhali tuma herufi 8 za mwanzo za rejea.";
    const matched = bookings.filter((booking) => booking.id.toLowerCase().startsWith(reference.toLowerCase()));
    if (matched.length !== 1) return "Sijaweza kutambua rejea hiyo. Tafadhali tuma herufi 8 za mwanzo za namba ya nafasi. / I could not match that reference. Send the first 8 characters.";
    const booking = matched[0];
    if (command === "PAY") return booking.status === "pending" && booking.payment_checkout_url
      ? `SafariStay ${booking.id.slice(0, 8)}: Lipa TSh ${booking.total_amount}: ${booking.payment_checkout_url}`
      : `SafariStay ${booking.id.slice(0, 8)}: Hakuna malipo yanayosubiri. Hali: ${booking.status}.`;
    return `SafariStay ${booking.id.slice(0, 8)}: ${booking.status === "confirmed" ? "imethibitishwa kwa malipo" : booking.status}. TSh ${booking.total_amount}.`;
  }
  if (!bookings.length) return "Hakuna nafasi zilizopatikana kwa namba hii. / No bookings found for this number.";
  if (bookings.length > 1) return `Una nafasi zaidi ya moja. Tuma ${command} ikifuatiwa na rejea ya nafasi (mfano ${command} ABC12345). / More than one booking found; include its 8-character reference.`;
  const booking = bookings[0];
  if (command === "PAY") return booking.status === "pending" && booking.payment_checkout_url
    ? `SafariStay ${booking.id.slice(0, 8)}: Lipa TSh ${booking.total_amount}: ${booking.payment_checkout_url}`
    : `SafariStay ${booking.id.slice(0, 8)}: Hakuna malipo yanayosubiri. Hali: ${booking.status}.`;
  return `SafariStay ${booking.id.slice(0, 8)}: ${booking.status === "confirmed" ? "imethibitishwa kwa malipo" : booking.status}. TSh ${booking.total_amount}.`;
}

const functionTools = [
  { type: "function", name: "update_trip", description: "Update only the guest-provided search details. Use ISO YYYY-MM-DD dates. Omit details not provided.", parameters: { type: "object", properties: { service_type: { type: "string", enum: ["accommodation", "ride", "event_hall"] }, city: { type: "string" }, check_in: { type: "string", description: "YYYY-MM-DD local Tanzania date" }, check_out: { type: "string", description: "YYYY-MM-DD local Tanzania date" }, guests: { type: "integer", minimum: 1, maximum: 30 }, budget_tzs: { type: "integer", minimum: 0 }, units: { type: "integer", minimum: 1, maximum: 60 } }, additionalProperties: false, required: [] }, strict: false },
  { type: "function", name: "search_options", description: "Search currently approved listings that fit the guest's trip. Call after required dates and guest count are known.", parameters: { type: "object", properties: {}, additionalProperties: false, required: [] }, strict: false },
  { type: "function", name: "confirm_trip_dates", description: "Record that the guest explicitly agreed to the proposed calendar dates. Use only when dates were resolved from relative weekdays and guest now says yes/correct. Do not use for booking confirmation.", parameters: { type: "object", properties: {}, additionalProperties: false, required: [] }, strict: false },
  { type: "function", name: "select_option", description: "Select an option by the number shown to the guest, including references like the second room.", parameters: { type: "object", properties: { option_number: { type: "integer", minimum: 1, maximum: 5 } }, required: ["option_number"], additionalProperties: false }, strict: false },
  { type: "function", name: "prepare_quote", description: "Calculate and store an authoritative quote for the selected option. Always show its terms and ask the guest to explicitly confirm before booking.", parameters: { type: "object", properties: {}, additionalProperties: false, required: [] }, strict: false },
  { type: "function", name: "confirm_booking", description: "Create the booking and payment session only when the guest explicitly confirms the latest quote in this message.", parameters: { type: "object", properties: {}, additionalProperties: false, required: [] }, strict: false },
  { type: "function", name: "booking_status", description: "Look up bookings owned by the sender phone number. Ask for reference if multiple bookings exist.", parameters: { type: "object", properties: { reference: { type: "string" } }, additionalProperties: false, required: [] }, strict: false },
  { type: "function", name: "payment_link", description: "Return a payment link only for an owned pending booking. Ask for reference if several bookings match.", parameters: { type: "object", properties: { reference: { type: "string" } }, additionalProperties: false, required: [] }, strict: false },
  { type: "function", name: "ask_staff", description: "Create a staff handoff for refunds, unsupported changes/cancellations, complaints, or requests needing a human.", parameters: { type: "object", properties: { reason: { type: "string", minLength: 3, maxLength: 200 } }, required: ["reason"], additionalProperties: false }, strict: false },
];

async function getListings(supabase: ReturnType<typeof createAdminClient>, request: Record<string, unknown>) {
  const kind = request.service_type as ServiceType;
  const config = serviceTables[kind];
  const fields = kind === "accommodation" ? "id,provider_id,title,description,type,location,city,amenities,price_per_night,max_guests,available,status" : kind === "ride" ? "id,provider_id,title,description,type,location,city,features,price_per_day,seats,available,status" : "id,provider_id,title,description,type,location,city,amenities,price_per_hour,capacity,available,status";
  let query = supabase.from(config.table).select(fields)
    .eq("status", "approved").eq("available", true).order(config.rate, { ascending: true }).limit(30);
  if (typeof request.city === "string" && request.city.trim()) query = query.ilike("city", `%${request.city.trim()}%`);
  const { data, error } = await query;
  if (error) throw error;
  if (!data?.length) return [];
  const ids = data.map((row) => row.id);
  const { data: busy, error: busyError } = await supabase.from("bookings").select("service_id,status,check_in,check_out,start_date,end_date,created_at")
    .in("service_id", ids).in("status", ["confirmed", "pending"]);
  if (busyError) throw busyError;
  const checkIn = String(request.check_in || "");
  const checkOut = String(request.check_out || "");
  const guests = Number(request.guests || 1);
  const budget = Number(request.budget_tzs || 0);
  return data.filter((row) => {
    const capacity = Number(row.max_guests || row.seats || row.capacity || 1);
    const price = Number(row[config.rate] || 0);
    if (guests > capacity) return false;
    const dateUnits = Math.max(1, (Date.parse(`${checkOut}T00:00:00Z`) - Date.parse(`${checkIn}T00:00:00Z`)) / 86400000);
    const units = kind === "event_hall" ? Number(request.units || 0) : dateUnits;
    if (budget && price * units > budget) return false;
    const conflicting = (busy || []).some((b) => b.service_id === row.id && (b.status === "confirmed" || Date.parse(b.created_at) > Date.now() - 60 * 60 * 1000) &&
      (kind === "accommodation" ? b.check_in < checkOut && b.check_out > checkIn : b.start_date < checkOut && b.end_date >= checkIn));
    return !conflicting;
  }).slice(0, 5);
}

async function runTool(supabase: ReturnType<typeof createAdminClient>, phone: string, channel: Channel, text: string, name: string, args: Record<string, unknown>, context: Context): Promise<unknown> {
  if (name === "update_trip") {
    if (args.service_type !== undefined && !["accommodation", "ride", "event_hall"].includes(String(args.service_type))) return { error: "unsupported service type" };
    if (args.city !== undefined && (typeof args.city !== "string" || args.city.trim().length < 2 || args.city.length > 80)) return { error: "city must be 2-80 characters" };
    if (args.guests !== undefined && (!Number.isInteger(args.guests) || Number(args.guests) < 1 || Number(args.guests) > 30)) return { error: "guest count must be a whole number from 1 to 30" };
    if (args.budget_tzs !== undefined && (!Number.isInteger(args.budget_tzs) || Number(args.budget_tzs) < 0 || Number(args.budget_tzs) > 1000000000)) return { error: "budget must be a whole TZS amount" };
    if (args.units !== undefined && (!Number.isInteger(args.units) || Number(args.units) < 1 || Number(args.units) > 60)) return { error: "duration must be a whole number from 1 to 60" };
    if (args.check_in !== undefined && !validISODate(args.check_in)) return { error: "invalid check_in; ask the guest to clarify the date" };
    if (args.check_out !== undefined && !validISODate(args.check_out)) return { error: "invalid check_out; ask the guest to clarify the date" };
    const current = context.request || {};
    const next = { ...current, ...args };
    if (typeof next.city === "string") next.city = next.city.trim();
    const datesChanged = ("check_in" in args && args.check_in !== current.check_in) || ("check_out" in args && args.check_out !== current.check_out);
    if (next.check_in && next.check_out && new Date(String(next.check_out)) <= new Date(String(next.check_in))) return { error: "check_out must be after check_in" };
    if (next.check_in && String(next.check_in) < currentTzDate()) return { error: "trip date is in the past in Tanzania" };
    context.request = next;
    if (datesChanged) next.dates_confirmed = includesCalendarDate(text);
    context.options = undefined;
    context.selected = undefined;
    context.quote = undefined;
    context.awaiting_confirmation = false;
    return { saved: Object.keys(args), date_timezone: "Africa/Dar_es_Salaam", request: next };
  }
  if (name === "confirm_trip_dates") {
    if (!context.request?.check_in || !context.request?.check_out || context.request.dates_confirmed || !explicitlyConfirmed(text)) return { error: "No pending proposed dates or the guest has not explicitly agreed. Ask them to confirm the dates before searching." };
    context.request.dates_confirmed = true;
    return { dates_confirmed: true, request: context.request };
  }
  if (name === "search_options") {
    const r = context.request || {};
    if (!r.service_type || !validISODate(r.check_in) || !validISODate(r.check_out) || !r.guests || (r.service_type === "event_hall" && !r.units)) return { error: "Need service type, check-in/start date, check-out/end date, guest count, and for event halls the number of hours first." };
    if (r.dates_confirmed === false) return { error: "The dates were inferred from relative weekdays. Present the exact proposed calendar dates and ask the guest to confirm them first." };
    const rows = await getListings(supabase, r);
    context.options = rows;
    context.selected = undefined;
    context.quote = undefined;
    if (!rows.length) return { options: [], message: "No suitable live listings found. Offer to change dates, location, or budget." };
    return { options: rows.map((row, index) => ({ option_number: index + 1, id: row.id, name: row.title, city: row.city, location: row.location, type: row.type, description: row.description, amenities: row.amenities || row.features || [], nightly_or_unit_price_tzs: row[serviceTables[r.service_type as ServiceType].rate], capacity: row.max_guests || row.seats || row.capacity })) };
  }
  if (name === "select_option") {
    if (!Number.isInteger(args.option_number) || Number(args.option_number) < 1 || Number(args.option_number) > 5) return { error: "option number must be from 1 to 5" };
    const selected = context.options?.[Number(args.option_number) - 1];
    if (!selected) return { error: "That option is no longer in the current result list. Search again." };
    context.selected = selected;
    context.quote = undefined;
    return { selected: { option_number: args.option_number, name: selected.title, location: selected.location, description: selected.description, amenities: selected.amenities || selected.features || [] }, request: context.request };
  }
  if (name === "prepare_quote") {
    const r = context.request || {};
    const selected = context.selected;
    if (!selected) return { error: "Ask the guest to choose an option first." };
    const kind = r.service_type as ServiceType;
    const cfg = serviceTables[kind];
    const price = Number(selected[cfg.rate] || 0);
    const dateUnits = Math.ceil((Date.parse(`${r.check_out}T00:00:00Z`) - Date.parse(`${r.check_in}T00:00:00Z`)) / 86400000);
    const units = kind === "event_hall" ? Number(r.units || 0) : dateUnits;
    if (!Number.isFinite(price) || price <= 0 || units < 1) return { error: "Could not calculate a valid total. Ask for missing dates or event hours." };
    const total = Math.round(price * units);
    const capacity = Number(selected.max_guests || selected.seats || selected.capacity || 1);
    if (Number(r.guests) > capacity) return { error: `This option supports at most ${capacity} guests.` };
    const quote = { id: selected.id, name: selected.title, description: selected.description || "", service_type: kind, check_in: r.check_in, check_out: r.check_out, guests: Number(r.guests), units, unit_price: price, total, capacity, terms: selected.amenities || selected.features || [], request_nonce: crypto.randomUUID() };
    context.quote = quote;
    context.awaiting_confirmation = true;
    return { quote, currency: "TZS", ask_for_explicit_confirmation: true };
  }
  if (name === "confirm_booking") {
    if (!context.awaiting_confirmation || !context.quote) return { error: "There is no current quote awaiting confirmation. Show a fresh quote first." };
    if (!explicitlyConfirmed(text)) return { error: "The guest has not explicitly confirmed this quote in the current message. Do not book; ask them to reply Yes/Confirm." };
    const q = context.quote;
    const requestKey = `${phone.replace(/\D/g, "")}-${q.request_nonce}`;
    const { data: result, error } = await supabase.rpc("assistant_quote_and_hold_booking", {
      p_request_key: requestKey, p_customer_phone: phone, p_channel: channel, p_service_type: q.service_type, p_service_id: q.id,
      p_check_in: q.check_in, p_check_out: q.check_out, p_guest_count: q.guests, p_units: q.units, p_quoted_total: q.total,
    });
    if (error) throw error;
    if (result?.price_changed || result?.available === false || result?.payment_minimum_not_met) {
      context.quote = { ...q, ...(result?.unit_price ? { unit_price: result.unit_price } : {}), ...(result?.total ? { total: result.total } : {}) };
      context.awaiting_confirmation = Boolean(result?.price_changed);
      return { ...result, ask_confirmation_again: Boolean(result?.price_changed), booking_not_created: true };
    }
    const bookingId = String(result.booking_id);
    context.booking_id = bookingId;
    context.awaiting_confirmation = false;
    const { data: initialBooking, error: bookingError } = await supabase.from("bookings").select("id,status,total_amount,payment_checkout_url,payment_reference,provider_id").eq("id", bookingId).eq("customer_phone", phone).single();
    if (bookingError) throw bookingError;
    let booking = initialBooking;
    if (!booking.payment_checkout_url) {
      const apiKey = requiredEnv("SNIPPE_API_KEY");
      const idempotency = `ss-${bookingId.replaceAll("-", "").slice(0, 27)}`;
      const session = await fetch("https://api.snippe.sh/api/v1/sessions", {
        method: "POST", headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json", "Idempotency-Key": idempotency },
        body: JSON.stringify({ amount: Math.round(Number(booking.total_amount)), currency: "TZS", allowed_methods: ["mobile_money"], customer: { phone },
          webhook_url: `${requiredEnv("SUPABASE_URL")}/functions/v1/snippe-webhook`, description: `SafariStay booking ${bookingId.slice(0, 8)}`,
          metadata: { booking_id: bookingId, service_type: q.service_type, service_name: q.name }, expires_in: 3600,
          line_items: [{ name: q.name, quantity: q.units, unit_price: Math.round(Number(q.unit_price)) }] }),
      });
      const sessionData = await session.json().catch(() => ({}));
      const checkout = sessionData?.data?.payment_link_url || sessionData?.data?.checkout_url;
      const reference = sessionData?.data?.reference;
      if (!session.ok || typeof checkout !== "string" || typeof reference !== "string") throw new Error("Payment provider did not create a checkout session");
      const { data: saved, error: saveError } = await supabase.from("bookings").update({ payment_checkout_url: checkout, payment_reference: reference }).eq("id", bookingId).eq("customer_phone", phone).is("payment_checkout_url", null)
        .select("id,status,total_amount,payment_checkout_url,payment_reference").maybeSingle();
      if (saveError) throw saveError;
      if (saved) booking = { ...booking, ...saved };
      else {
        const latest = await supabase.from("bookings").select("id,status,total_amount,payment_checkout_url,payment_reference").eq("id", bookingId).single();
        if (latest.error) throw latest.error;
        booking = latest.data;
      }
    }
    return { booking_reference: booking.id.slice(0, 8), status: booking.status, verified_total_tzs: booking.total_amount, checkout_url: booking.payment_checkout_url, next_step: "Guest must complete Snippe checkout; only the verified payment webhook confirms the booking." };
  }
  if (name === "booking_status" || name === "payment_link") return await bookingCommand(supabase, phone, name === "booking_status" ? "STATUS" : "PAY", typeof args.reference === "string" ? args.reference : undefined);
  if (name === "ask_staff") {
    if (typeof args.reason !== "string" || args.reason.trim().length < 3 || args.reason.length > 200) return { error: "handoff reason must be 3-200 characters" };
    const handoffContext = { request: context.request, booking_id: context.booking_id, recent_messages: context.recent_context };
    const { data: handoff, error } = await supabase.from("booking_assistant_handoffs").insert({ customer_phone: phone, channel, reason: args.reason.trim().slice(0, 200), conversation_context: handoffContext }).select("id").single();
    if (error) throw error;
    const staffEmail = Deno.env.get("BOOKING_ASSISTANT_HANDOFF_EMAIL");
    const resendKey = Deno.env.get("RESEND_API_KEY");
    let notified = false;
    if (staffEmail && resendKey) {
      try {
        const response = await fetch("https://api.resend.com/emails", { method: "POST", headers: { Authorization: `Bearer ${resendKey}`, "Content-Type": "application/json" }, body: JSON.stringify({ from: "SafariStay Assistant <noreply@safaristay.com>", to: [staffEmail], subject: `SafariStay guest handoff ${handoff.id}`, text: `Channel: ${channel}\nCustomer: ${phone}\nReason: ${args.reason}\nContext: ${JSON.stringify(handoffContext)}` }) });
        if (!response.ok) throw new Error(`Resend status ${response.status}`);
        notified = true;
        await supabase.from("booking_assistant_handoffs").update({ staff_notified_at: new Date().toISOString(), staff_notification_error: null }).eq("id", handoff.id);
      } catch {
        await supabase.from("booking_assistant_handoffs").update({ staff_notification_error: "email_send_failed" }).eq("id", handoff.id);
      }
    }
    return { handed_off: true, staff_notified: notified, message: notified ? "Staff was notified with the recent conversation." : "Handoff saved, but staff notification is not configured; do not claim that a staff member was contacted." };
  }
  return { error: "Unknown tool" };
}

export async function generateAssistantReply(supabase: ReturnType<typeof createAdminClient>, phone: string, channel: Channel, userText: string): Promise<string> {
  const { data: row, error: loadError } = await supabase.from("booking_assistant_conversations").select("id,state,history").eq("customer_phone", phone).eq("channel", channel).maybeSingle();
  if (loadError) throw loadError;
  const state = (row?.state || {}) as Context;
  const history = Array.isArray(row?.history) ? row!.history.slice(-12) : [];
  state.recent_context = [...history, { role: "user", content: userText }].slice(-8);
  const now = new Intl.DateTimeFormat("en-GB", { timeZone: "Africa/Dar_es_Salaam", dateStyle: "full" }).format(new Date());
  const system = `You are SafariStay's bilingual English/Kiswahili booking assistant for Tanzania. Reply in the guest's language; understand mixed English/Swahili. Today in Africa/Dar_es_Salaam is ${now}. Be concise, warm, and SMS-friendly. Use plain text without Markdown or emojis. Keep SMS responses brief and avoid filler. Never invent listing facts, policies, availability, booking IDs, payment status, links, or prices. Use tools for live facts. Collect service, city, dates, guest count, and budget if provided; ask clear follow-up questions for missing required fields. Convert relative dates to YYYY-MM-DD in the stated Tanzania timezone. For weekday-only/relative dates, propose exact calendar dates and ask the guest to confirm before searching; if ambiguous, ask which dates and never guess. Use confirm_trip_dates only for their clear date confirmation. For accommodation, check-in/check-out and guests are required. Select by option number when the guest says 'the second room' or equivalent. Use update_trip to save new details, and search_options after dates and guests are known and confirmed. Answer inclusions only from returned amenities/data; if missing, say the listing does not specify and offer a staff handoff. After selection, use prepare_quote and present title, local dates, guests, total TSh, and recorded amenities/terms, then request explicit confirmation. Only invoke confirm_booking on a clear affirmative reply to the currently stored quote; backend enforces this. Never state paid/confirmed until booking_status shows verified state. If user claims payment or sends a screenshot, check status using the tool. Never cancel/change/refund directly; use ask_staff unless a supported policy/tool exists. Do not expose internal tool names or secrets.`;
  const input: Record<string, unknown>[] = [...history.map((item) => ({ type: "message", role: item.role, content: [{ type: item.role === "assistant" ? "output_text" : "input_text", text: String(item.content || "") }] })), { type: "message", role: "user", content: [{ type: "input_text", text: userText }] }];
  const openAiKey = Deno.env.get("OPENAI_API_KEY");
  const geminiKey = Deno.env.get("GEMINI_API_KEY");
  const providerDeadline = Date.now() + 45_000;
  const requestSignal = (maxMs = 10_000) => {
    const remaining = providerDeadline - Date.now();
    if (remaining <= 0) throw new Error("AI request timed out");
    return AbortSignal.timeout(Math.min(maxMs, remaining));
  };
  const initialProvider = selectAssistantProvider(Boolean(openAiKey), Boolean(geminiKey));
  if (initialProvider === "none") return "SafariStay: Msaada wa AI haujapangwa bado. Tuma HELP, STATUS, au PAY / AI is not configured yet. You can still text HELP, STATUS, or PAY.";
  const model = Deno.env.get("OPENAI_MODEL") || "gpt-4.1-mini";

  async function finish(replyText: string): Promise<string> {
    const reply = (channel === "sms" ? sanitizeSmsText(replyText) : replyText.trim()) || "Samahani, sijaelewa. / Sorry, I didn’t understand. Please tell me your travel dates and destination.";
    const clippedHistory = [...history, { role: "user", content: userText }, { role: "assistant", content: reply.replace(/https?:\/\/\S+/g, "[checkout link sent]") }].slice(-12);
    const savedState = { ...state };
    delete savedState.recent_context;
    const { error } = await supabase.from("booking_assistant_conversations").upsert({ customer_phone: phone, channel, state: savedState, history: clippedHistory, last_inbound_at: new Date().toISOString(), updated_at: new Date().toISOString() }, { onConflict: "customer_phone,channel" });
    if (error) throw error;
    return reply;
  }

  let useGemini = initialProvider === "gemini";
  let executedTools = false;
  if (openAiKey) {
    for (let round = 0; round < 5; round++) {
      let payload: Record<string, unknown>;
      try {
        const requestStarted = Date.now();
        console.info("AI request initiated", { provider: "openai", channel, model, round });
        const response = await fetch("https://api.openai.com/v1/responses", { method: "POST", signal: requestSignal(18_000), headers: { Authorization: `Bearer ${openAiKey}`, "Content-Type": "application/json" }, body: JSON.stringify({ model, instructions: system, input, tools: functionTools, tool_choice: "auto", store: false, max_output_tokens: 450 }) });
        if (!response.ok) throw new Error(`OpenAI request failed with status ${response.status}`);
        payload = await response.json();
        console.info("AI response completed", { provider: "openai", channel, elapsedMs: Date.now() - requestStarted, outputItems: Array.isArray(payload.output) ? payload.output.length : 0 });
      } catch (error) {
        if (canFallbackToGemini(round, executedTools, Boolean(geminiKey))) {
          console.error("OpenAI unavailable; using Gemini fallback", { code: error instanceof Error ? error.message.slice(0, 80) : "provider_error" });
          useGemini = true;
          break;
        }
        throw error;
      }
      const output = Array.isArray(payload.output) ? payload.output as Record<string, unknown>[] : [];
      const toolCalls = output.filter((item) => item.type === "function_call");
      if (!output.length) {
        if (round === 0 && geminiKey) { useGemini = true; break; }
        throw new Error("AI response is missing output");
      }
      input.push(...output);
      if (!toolCalls.length) {
        return await finish(output.filter((item) => item.type === "message").flatMap((item) => Array.isArray(item.content) ? item.content : []).filter((item: Record<string, unknown>) => item.type === "output_text").map((item: Record<string, unknown>) => String(item.text || "")).join("\n"));
      }
      for (const call of toolCalls) {
        let args: Record<string, unknown> = {};
        try { args = JSON.parse(String(call.arguments || "{}")); } catch { /* tool receives empty validated input */ }
        executedTools = true;
        const result = await runTool(supabase, phone, channel, userText, String(call.name || ""), args, state);
        input.push({ type: "function_call_output", call_id: String(call.call_id), output: JSON.stringify(result) });
      }
    }
    if (!useGemini) throw new Error("OpenAI exceeded tool-call limit");
  }

  const geminiModel = (Deno.env.get("GEMINI_MODEL") || "gemini-3.8-flash").replace(/^models\//, "");
  const geminiContents: Record<string, unknown>[] = [
    ...history.map((item) => ({ role: item.role === "assistant" ? "model" : "user", parts: [{ text: String(item.content || "") }] })),
    { role: "user", parts: [{ text: userText }] },
  ];
  async function requestGemini(url: string, init: RequestInit): Promise<Response> {
    let lastError: unknown;
    for (let attempt = 0; attempt < 2; attempt++) {
      let response: Response | undefined;
      try {
        response = await fetch(url, { ...init, signal: requestSignal(18_000) });
      } catch (error) {
        lastError = error;
      }
      if (response && (!([408, 429, 500, 502, 503, 504].includes(response.status)) || attempt === 1)) return response;
      if (attempt === 1) break;
      const retryAfterSeconds = response ? Number(response.headers.get("retry-after")) : 0;
      const delayMs = Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0 ? Math.min(1000, retryAfterSeconds * 1000) : 500;
      if (providerDeadline - Date.now() < delayMs + 1000) break;
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
    if (lastError instanceof Error) throw lastError;
    throw new Error("Gemini request failed after transient retries");
  }
  for (let round = 0; round < 3; round++) {
    const requestStarted = Date.now();
    console.info("AI request initiated", { provider: "gemini", channel, model: geminiModel, round });
    const response = await requestGemini(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(geminiModel)}:generateContent`, {
      method: "POST",
      headers: { "x-goog-api-key": geminiKey!, "Content-Type": "application/json" },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: system }] },
        contents: geminiContents,
        tools: [{ functionDeclarations: geminiFunctionDeclarations() }],
        toolConfig: { functionCallingConfig: { mode: "AUTO" } },
        generationConfig: { maxOutputTokens: 450 },
      }),
    });
    if (!response.ok) throw new Error(`Gemini request failed with status ${response.status}`);
    const payload = await response.json();
    console.info("AI response completed", { provider: "gemini", channel, elapsedMs: Date.now() - requestStarted, candidates: Array.isArray(payload.candidates) ? payload.candidates.length : 0 });
    const candidate = payload?.candidates?.[0]?.content;
    if (!candidate || !Array.isArray(candidate.parts)) throw new Error("Gemini response is missing content");
    const functionCalls = candidate.parts.filter((part: Record<string, unknown>) => part.functionCall && typeof part.functionCall === "object");
    if (!functionCalls.length) {
      return await finish(candidate.parts.filter((part: Record<string, unknown>) => typeof part.text === "string").map((part: Record<string, unknown>) => String(part.text)).join("\n"));
    }
    geminiContents.push(candidate);
    const functionResponses: Record<string, unknown>[] = [];
    for (const part of functionCalls) {
      const call = part.functionCall as Record<string, unknown>;
      const args = call.args && typeof call.args === "object" ? call.args as Record<string, unknown> : {};
      const result = await runTool(supabase, phone, channel, userText, String(call.name || ""), args, state);
      functionResponses.push({ functionResponse: { name: String(call.name || ""), response: result } });
    }
    geminiContents.push(geminiFunctionResponseTurn(functionResponses));
  }
  throw new Error("Gemini exceeded tool-call limit");
}

export async function sendReply(channel: Channel, phone: string, message: string, idempotencyKey: string, linkId?: string, smsReplySender?: string): Promise<void> {
  const supabase = createAdminClient();
  const normalizedPhone = normalizePhone(phone);
  const body = channel === "sms" ? sanitizeSmsText(message) : message.slice(0, 4000);
  const { data: created, error } = await supabase.from("booking_assistant_outbox").upsert({ channel, idempotency_key: idempotencyKey, customer_phone: phone, body, delivery_status: "queued", attempt_count: 1 }, { onConflict: "idempotency_key", ignoreDuplicates: true }).select("id,delivery_status,provider_message_id,last_error_code,attempt_count,body").maybeSingle();
  if (error) throw error;
  let outbox = created;
  if (!outbox) {
    const { data: existing, error: lookupError } = await supabase.from("booking_assistant_outbox").select("id,delivery_status,provider_message_id,last_error_code,attempt_count,body,updated_at").eq("idempotency_key", idempotencyKey).maybeSingle();
    if (lookupError) throw lookupError;
    if (!existing) return;
    const staleQueued = existing.delivery_status === "queued" && Date.now() - Date.parse(existing.updated_at) > 30_000;
    const retryableGhala = channel === "whatsapp" && ((existing.delivery_status === "failed" && /\((429|5\d\d)\)/.test(String(existing.last_error_code || ""))) || staleQueued);
    if (!retryableGhala || existing.body !== body) return;
    const { data: claimed } = await supabase.from("booking_assistant_outbox").update({ delivery_status: "queued", attempt_count: Number(existing.attempt_count || 0) + 1, last_error_code: null, updated_at: new Date().toISOString() }).eq("id", existing.id).eq("delivery_status", existing.delivery_status).eq("updated_at", existing.updated_at).select("id,delivery_status,provider_message_id,last_error_code,attempt_count,body").maybeSingle();
    if (!claimed) return;
    outbox = claimed;
  }
  try {
    if (channel === "whatsapp") {
      const response = await fetch("https://v2.ghala.io/api/v2/messages", { method: "POST", headers: { Authorization: `Bearer ${requiredEnv("GHALA_ACCESS_TOKEN")}`, "Content-Type": "application/json", "Idempotency-Key": idempotencyKey }, body: JSON.stringify({ to: phone.replace(/\D/g, ""), type: "text", text: message.slice(0, 4000) }) });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok && payload?.code === "outside_messaging_window") {
        const templateName = Deno.env.get("GHALA_BOOKING_UPDATE_TEMPLATE");
        const language = Deno.env.get("GHALA_BOOKING_UPDATE_TEMPLATE_LANGUAGE") || "en_US";
        if (!templateName) throw new Error("WhatsApp outside the 24-hour window; configure an approved booking update template");
        const components = Deno.env.get("GHALA_BOOKING_UPDATE_TEMPLATE_COMPONENTS_JSON");
        const templateComponents = components ? fillTemplateMarkers(JSON.parse(components), message, phone) : undefined;
        const templateResponse = await fetch("https://v2.ghala.io/api/v2/messages", { method: "POST", headers: { Authorization: `Bearer ${requiredEnv("GHALA_ACCESS_TOKEN")}`, "Content-Type": "application/json", "Idempotency-Key": `${idempotencyKey}-tpl` }, body: JSON.stringify({ to: phone.replace(/\D/g, ""), type: "template", template_name: templateName, template_language: language, ...(templateComponents ? { template_components: templateComponents } : {}) }) });
        const templatePayload = await templateResponse.json().catch(() => ({}));
        if (!templateResponse.ok) throw new Error(`Ghala template send failed (${templateResponse.status})`);
        await supabase.from("booking_assistant_outbox").update({ provider_message_id: templatePayload.id, delivery_status: templatePayload.status || "SENT", updated_at: new Date().toISOString() }).eq("id", outbox.id);
        return;
      }
      if (!response.ok) throw new Error(`Ghala send failed (${response.status})`);
      await supabase.from("booking_assistant_outbox").update({ provider_message_id: payload.id, delivery_status: payload.status || "SENT", updated_at: new Date().toISOString() }).eq("id", outbox.id);
    } else {
      const config = resolveAfricaTalkingConfig((name) => Deno.env.get(name), "shortcode", smsReplySender);
      console.info("Outgoing Africa's Talking SMS initiated", { phoneSuffix: safePhoneSuffix(normalizedPhone), senderMode: config.senderMode, senderUsed: config.sender || "Africa's Talking default", environment: config.environment, messageLength: body.length, outboxId: outbox.id });
      const result = await sendAfricaTalkingSms(config, normalizedPhone, body, linkId);
      console.info("Africa's Talking SMS API response", { outboxId: outbox.id, accepted: result.accepted, statusCode: result.statusCode, status: result.status || "unknown", messageId: result.messageId, responseMessage: result.responseMessage });
      if (!result.accepted) throw new Error(`Africa's Talking rejected SMS (status ${result.statusCode || "unknown"})`);
      const deliveryStatus = result.statusCode === 101 ? "sent" : result.statusCode === 102 ? "queued" : "processed";
      const { error: updateError } = await supabase.from("booking_assistant_outbox").update({ provider_message_id: result.messageId, delivery_status: deliveryStatus, last_error_code: null, updated_at: new Date().toISOString() }).eq("id", outbox.id);
      if (updateError) throw updateError;
      if (result.messageId) {
        const { data: earlyReport } = await supabase.from("booking_assistant_delivery_reports").select("status,failure_reason").eq("provider_message_id", result.messageId).maybeSingle();
        if (earlyReport) {
          const normalizedStatus = normalizeDeliveryStatus(String(earlyReport.status || ""));
          await supabase.from("booking_assistant_outbox").update({ delivery_status: normalizedStatus, last_error_code: normalizedStatus === "failed" ? earlyReport.failure_reason : null, updated_at: new Date().toISOString() }).eq("id", outbox.id);
          console.info("Applied early Africa's Talking delivery report", { outboxId: outbox.id, messageId: result.messageId, normalizedStatus });
        }
      }
      console.info("Africa's Talking SMS accepted; delivery report pending", { outboxId: outbox.id, messageId: result.messageId, deliveryStatus });
    }
  } catch (error) {
    await supabase.from("booking_assistant_outbox").update({ delivery_status: "failed", last_error_code: error instanceof Error ? error.message.slice(0, 120) : "send_failed", updated_at: new Date().toISOString() }).eq("id", outbox.id);
    throw error;
  }
}

async function searchStayAndReply(
  supabase: ReturnType<typeof createAdminClient>, phone: string, channel: Channel, text: string,
  history: { role?: string; content?: string }[], state: Context, guests: number,
): Promise<string> {
  const request = { ...(state.request || {}), guests, dates_confirmed: true };
  const options = await getListings(supabase, request);
  const nights = Math.max(1, (Date.parse(`${request.check_out}T00:00:00Z`) - Date.parse(`${request.check_in}T00:00:00Z`)) / 86400000);
  const reply = options.length
    ? `Available ${request.check_in} to ${request.check_out} for ${guests} guest${guests === 1 ? "" : "s"}:\n${options.slice(0, 3).map((option, index) => `${index + 1}. ${option.title}, ${option.city} — TSh ${Math.round(Number(option.price_per_night || 0) * nights).toLocaleString("en-US")} total`).join("\n")}\nReply with an option number to continue.`
    : `No accommodation is available ${request.check_in} to ${request.check_out} for ${guests} guest${guests === 1 ? "" : "s"}. Would you like different dates or a city?`;
  const nextState = { ...state, request, options: options.slice(0, 5), awaiting_guest_count: false, awaiting_checkout_clarification: false, selected: undefined, quote: undefined, awaiting_confirmation: false };
  const { error } = await supabase.from("booking_assistant_conversations").upsert({ customer_phone: phone, channel, state: nextState, history: [...history, { role: "user", content: text }, { role: "assistant", content: reply }].slice(-12), last_inbound_at: new Date().toISOString(), updated_at: new Date().toISOString() }, { onConflict: "customer_phone,channel" });
  if (error) throw error;
  return reply;
}

async function continueAccommodationSearchFromReply(
  supabase: ReturnType<typeof createAdminClient>, phone: string, channel: Channel, text: string,
): Promise<string | null> {
  const { data: conversation, error } = await supabase.from("booking_assistant_conversations")
    .select("state,history").eq("customer_phone", phone).eq("channel", channel).maybeSingle();
  if (error) throw error;
  const history = Array.isArray(conversation?.history) ? conversation.history as { role?: string; content?: string }[] : [];
  const savedState = (conversation?.state || {}) as Context & { awaiting_checkout_clarification?: boolean; awaiting_guest_count?: boolean; requested_duration_days?: number; candidate_checkout?: string; pending_guest_count?: number };
  const lastAssistantText = [...history].reverse().find((item) => item.role === "assistant")?.content || "";
  const activeRequest = savedState.request || {};
  const explicitNewCheckIn = /\b(?:check[ -]?in|arrival date|start date)\b/i.test(text);
  if ((/no accommodation is available|no available accommodation matched/i.test(String(lastAssistantText)) || explicitNewCheckIn)
    && activeRequest.service_type === "accommodation" && typeof activeRequest.check_in === "string" && typeof activeRequest.check_out === "string" && Number(activeRequest.guests) > 0) {
    const currentYear = new Intl.DateTimeFormat("en", { timeZone: "Africa/Dar_es_Salaam", year: "numeric" }).format(new Date());
    let nextCheckIn = parseCalendarDate(text, currentYear);
    if (nextCheckIn && nextCheckIn <= currentTzDate() && !/\b20\d{2}\b/.test(text)) {
      const rollover = new Date(`${nextCheckIn}T00:00:00Z`);
      rollover.setUTCFullYear(rollover.getUTCFullYear() + 1);
      nextCheckIn = rollover.toISOString().slice(0, 10);
    }
    if (nextCheckIn && nextCheckIn > currentTzDate()) {
      const nights = Math.max(1, (Date.parse(`${activeRequest.check_out}T00:00:00Z`) - Date.parse(`${activeRequest.check_in}T00:00:00Z`)) / 86400000);
      const checkoutDate = new Date(`${nextCheckIn}T00:00:00Z`);
      checkoutDate.setUTCDate(checkoutDate.getUTCDate() + nights);
      const request = { ...activeRequest, check_in: nextCheckIn, check_out: checkoutDate.toISOString().slice(0, 10), dates_confirmed: true };
      const reply = await searchStayAndReply(supabase, phone, channel, text, history, { ...savedState, request }, Number(activeRequest.guests));
      return reply;
    }
  }
  if (savedState.awaiting_guest_count && savedState.request?.check_in && savedState.request?.check_out) {
    const count = text.match(/\b(\d{1,2}|one|two|three|four|five|mmoja|wawili|watatu|wanne|watano)\b/i)?.[1]?.toLowerCase();
    const numbers: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, mmoja: 1, wawili: 2, watatu: 3, wanne: 4, watano: 5 };
    const guests = count ? Number(count) || numbers[count] || 0 : 0;
    if (guests < 1 || guests > 30) return "How many guests will stay? Please reply with a number, for example 1 guest.";
    const request = { ...savedState.request, guests, dates_confirmed: true };
    const options = await getListings(supabase, request);
    const nights = Math.max(1, (Date.parse(`${request.check_out}T00:00:00Z`) - Date.parse(`${request.check_in}T00:00:00Z`)) / 86400000);
    const reply = options.length
      ? `Available ${request.check_in} to ${request.check_out} for ${guests} guest${guests === 1 ? "" : "s"}:\n${options.slice(0, 3).map((option, index) => `${index + 1}. ${option.title}, ${option.city} — TSh ${Math.round(Number(option.price_per_night || 0) * nights).toLocaleString("en-US")} total`).join("\n")}\nReply with an option number to continue.`
      : `No accommodation is available ${request.check_in} to ${request.check_out} for ${guests} guest${guests === 1 ? "" : "s"}. Would you like different dates or a city?`;
    const nextState = { ...savedState, request, options: options.slice(0, 5), awaiting_guest_count: false, awaiting_checkout_clarification: false, selected: undefined, quote: undefined, awaiting_confirmation: false };
    const { error: saveError } = await supabase.from("booking_assistant_conversations").upsert({ customer_phone: phone, channel, state: nextState, history: [...history, { role: "user", content: text }, { role: "assistant", content: reply }].slice(-12), last_inbound_at: new Date().toISOString(), updated_at: new Date().toISOString() }, { onConflict: "customer_phone,channel" });
    if (saveError) throw saveError;
    return reply;
  }

  if (savedState.awaiting_checkout_clarification && savedState.request?.check_in) {
    const parsed = parseStayFollowup(text);
    const checkInDate = String(savedState.request.check_in);
    let checkout: string | null = null;
    if (parsed.duration) {
      const date = new Date(`${checkInDate}T00:00:00Z`);
      date.setUTCDate(date.getUTCDate() + parsed.duration);
      checkout = date.toISOString().slice(0, 10);
    } else checkout = resolveStayCheckout(checkInDate, parsed);
    if (!checkout) {
      const nextState = { ...savedState, pending_guest_count: parsed.guests || savedState.pending_guest_count };
      const reply = parsed.guests
        ? `Thanks, I noted ${parsed.guests} guest${parsed.guests === 1 ? "" : "s"}. Please choose the checkout: ${savedState.candidate_checkout || "the date you mentioned"} or a ${savedState.requested_duration_days || "different"}-day stay.`
        : "Please choose the checkout date: reply with a date such as 27 Dec, or the stay length such as 3 days.";
      const { error: saveError } = await supabase.from("booking_assistant_conversations").upsert({ customer_phone: phone, channel, state: nextState, history: [...history, { role: "user", content: text }, { role: "assistant", content: reply }].slice(-12), last_inbound_at: new Date().toISOString(), updated_at: new Date().toISOString() }, { onConflict: "customer_phone,channel" });
      if (saveError) throw saveError;
      return reply;
    }
    if (!validISODate(checkout) || checkout <= checkInDate) return "That checkout date is invalid. Please send a date after check-in, for example 29 Dec.";
    const request = { ...savedState.request, check_out: checkout, dates_confirmed: true };
    const guestCount = parsed.guests || savedState.pending_guest_count || 0;
    const nextState = { ...savedState, request, awaiting_checkout_clarification: false, awaiting_guest_count: !guestCount, pending_guest_count: undefined };
    const reply = guestCount
      ? await searchStayAndReply(supabase, phone, channel, text, history, nextState, guestCount)
      : `Thanks. I have check-in ${checkInDate} and checkout ${checkout}. How many guests will stay?`;
    if (guestCount) return reply;
    const { error: saveError } = await supabase.from("booking_assistant_conversations").upsert({ customer_phone: phone, channel, state: nextState, history: [...history, { role: "user", content: text }, { role: "assistant", content: reply }].slice(-12), last_inbound_at: new Date().toISOString(), updated_at: new Date().toISOString() }, { onConflict: "customer_phone,channel" });
    if (saveError) throw saveError;
    return reply;
  }

  const askedForDetails = history.some((item) => item.role === "assistant" && /check[ -]?out|checkout/i.test(String(item.content || "")) && /guest|people|wageni|watu/i.test(String(item.content || "")));
  const hasPriorStayRequest = history.some((item) => item.role === "user" && /ac\w{0,4}modation|room|hotel|lodge|chumba|malazi|nyumba/i.test(String(item.content || "")));
  const hasStayContext = Boolean(savedState.awaiting_stay_details || askedForDetails || hasPriorStayRequest && history.some((item) => includesCalendarDate(String(item.content || ""))));
  if (!hasStayContext) return null;
  const stateCheckIn = typeof savedState.request?.check_in === "string" ? savedState.request.check_in : "";
  const currentYear = new Intl.DateTimeFormat("en", { timeZone: "Africa/Dar_es_Salaam", year: "numeric" }).format(new Date());
  const historyCheckIn = history.filter((item) => item.role === "user").map((item) => parseCalendarDate(String(item.content || ""), currentYear)).find(Boolean)
    || [...history].reverse().filter((item) => item.role === "assistant").map((item) => parseCalendarDate(String(item.content || ""), currentYear)).find(Boolean);
  const checkIn = validISODate(stateCheckIn) ? stateCheckIn : historyCheckIn || "";
  if (!checkIn) return null;
  if (!validISODate(checkIn) || checkIn < currentTzDate()) return null;

  if (/^\s*\d{1,2}\s*$/.test(text) && !savedState.awaiting_checkout_clarification) {
    const reply = `Is ${Number(text.trim())} your check-in or checkout day? Please send both dates and guests, for example: check-in 12 Jan, checkout 16 Jan, 5 guests.`;
    const state = { ...savedState, request: { ...(savedState.request || {}), service_type: "accommodation", check_in: checkIn }, awaiting_stay_details: true };
    const { error: saveError } = await supabase.from("booking_assistant_conversations").upsert({ customer_phone: phone, channel, state, history: [...history, { role: "user", content: text }, { role: "assistant", content: reply }].slice(-12), last_inbound_at: new Date().toISOString(), updated_at: new Date().toISOString() }, { onConflict: "customer_phone,channel" });
    if (saveError) throw saveError;
    return reply;
  }

  const parsed = parseStayFollowup(text);
  const duration = parsed.duration || 0;
  const guests = parsed.guests || 0;
  const checkOutDate = new Date(`${checkIn}T00:00:00Z`);
  checkOutDate.setUTCDate(checkOutDate.getUTCDate() + duration);
  const checkOut = checkOutDate.toISOString().slice(0, 10);
  const explicitCheckout = resolveStayCheckout(checkIn, parsed);
  const durationCheckout = duration ? checkOut : null;
  if (explicitCheckout && durationCheckout && validISODate(explicitCheckout) && explicitCheckout > checkIn && explicitCheckout !== durationCheckout) {
    const monthLabel = new Intl.DateTimeFormat("en", { timeZone: "Africa/Dar_es_Salaam", month: "short" }).format(new Date(`${explicitCheckout}T12:00:00Z`));
    const reply = `I understood check-in ${checkIn}. You mentioned checkout ${explicitCheckout} and staying ${duration} ${parsed.durationUnit || "days"}, which ends on ${durationCheckout}. Which checkout should I use: ${parsed.checkoutDay} ${monthLabel} or ${duration} days? Also, how many guests?`;
    const state = { request: { service_type: "accommodation", check_in: checkIn }, awaiting_stay_details: false, awaiting_checkout_clarification: true, requested_duration_days: duration, candidate_checkout: explicitCheckout };
    const { error: saveError } = await supabase.from("booking_assistant_conversations").upsert({ customer_phone: phone, channel, state, history: [...history, { role: "user", content: text }, { role: "assistant", content: reply }].slice(-12), last_inbound_at: new Date().toISOString(), updated_at: new Date().toISOString() }, { onConflict: "customer_phone,channel" });
    if (saveError) throw saveError;
    return reply;
  }
  const resolvedCheckout = explicitCheckout && validISODate(explicitCheckout) && explicitCheckout > checkIn ? explicitCheckout : durationCheckout;
  if (!resolvedCheckout) return null;
  if (!guests || guests > 30) {
    const state = { request: { service_type: "accommodation", check_in: checkIn, check_out: resolvedCheckout, dates_confirmed: true }, awaiting_stay_details: false, awaiting_guest_count: true };
    const nights = Math.max(1, (Date.parse(`${resolvedCheckout}T00:00:00Z`) - Date.parse(`${checkIn}T00:00:00Z`)) / 86400000);
    const reply = `I have check-in ${checkIn} and checkout ${resolvedCheckout} (${nights} nights). How many guests will stay?`;
    const { error: saveError } = await supabase.from("booking_assistant_conversations").upsert({ customer_phone: phone, channel, state, history: [...history, { role: "user", content: text }, { role: "assistant", content: reply }].slice(-12), last_inbound_at: new Date().toISOString(), updated_at: new Date().toISOString() }, { onConflict: "customer_phone,channel" });
    if (saveError) throw saveError;
    return reply;
  }
  const priorState = (conversation?.state || {}) as Context;
  const priorRequest = priorState.request || {};
  const request = { ...priorRequest, service_type: "accommodation", check_in: checkIn, check_out: resolvedCheckout, guests, dates_confirmed: true };
  const options = await getListings(supabase, request);
  let reply: string | null = null;
  if (!options.length) {
    reply = `I checked ${checkIn} to ${checkOut} for ${guests} guest${guests === 1 ? "" : "s"}, but no available accommodation matched. Would you like different dates or a city?`;
  } else {
    const rows = options.slice(0, 3).map((option, index) => {
      const rate = Number(option.price_per_night || 0);
      const nights = (Date.parse(`${resolvedCheckout}T00:00:00Z`) - Date.parse(`${checkIn}T00:00:00Z`)) / 86400000;
      return `${index + 1}. ${option.title}, ${option.city} — TSh ${Math.round(rate * nights).toLocaleString("en-US")} total`;
    });
    reply = `Available ${checkIn} to ${checkOut} for ${guests} guest${guests === 1 ? "" : "s"}:\n${rows.join("\n")}\nReply with an option number to continue.`;
  }
  const savedHistory = [...history, { role: "user", content: text }, { role: "assistant", content: reply }].slice(-12);
  const updatedState = { ...priorState, request, options: options.slice(0, 5), selected: undefined, quote: undefined, awaiting_stay_details: false, awaiting_confirmation: false };
  const { error: saveError } = await supabase.from("booking_assistant_conversations").upsert({ customer_phone: phone, channel, state: updatedState, history: savedHistory, last_inbound_at: new Date().toISOString(), updated_at: new Date().toISOString() }, { onConflict: "customer_phone,channel" });
  if (saveError) throw saveError;
  return reply;
}

function formatSwahiliDate(iso: string): string {
  return new Intl.DateTimeFormat("sw-TZ", { timeZone: "Africa/Dar_es_Salaam", weekday: "long", day: "numeric", month: "long", year: "numeric" }).format(new Date(`${iso}T12:00:00+03:00`));
}

async function beginSwahiliStayIntake(
  supabase: ReturnType<typeof createAdminClient>, phone: string, channel: Channel, text: string,
): Promise<string | null> {
  if (!/\b(hoteli|hotel|chumba|malazi|kulala|lodge)\b/i.test(text)) return null;
  const checkInToken = /\bkeshokutwa\b/i.test(text) ? 2 : /\bkesho\b/i.test(text) ? 1 : /\bleo\b/i.test(text) ? 0 : null;
  const checkoutJ = text.match(/\bj([1-7])\b/i);
  const checkoutWeekday = text.match(/\b(jumatatu|jumanne|jumatano|alhamisi|ijumaa|jumamosi|jumapili)\b/i);
  if (checkInToken === null || (!checkoutJ && !checkoutWeekday)) return null;

  const checkInDate = new Date(`${currentTzDate()}T00:00:00Z`);
  checkInDate.setUTCDate(checkInDate.getUTCDate() + checkInToken);
  const checkIn = checkInDate.toISOString().slice(0, 10);
  const weekdayIndex = checkoutJ ? Number(checkoutJ[1]) % 7 : ({ jumapili: 0, jumatatu: 1, jumanne: 2, jumatano: 3, alhamisi: 4, ijumaa: 5, jumamosi: 6 } as Record<string, number>)[checkoutWeekday![1].toLowerCase()];
  let daysUntilCheckout = (weekdayIndex - checkInDate.getUTCDay() + 7) % 7;
  if (daysUntilCheckout === 0) daysUntilCheckout = 7;
  const checkOutDate = new Date(checkInDate);
  checkOutDate.setUTCDate(checkOutDate.getUTCDate() + daysUntilCheckout);
  const checkOut = checkOutDate.toISOString().slice(0, 10);
  const state = { request: { service_type: "accommodation", check_in: checkIn, check_out: checkOut, dates_confirmed: false, room_count: 1 }, awaiting_local_swahili_confirmation: true };
  const reply = `Nimeelewa: hoteli, chumba 1. Kuingia ${formatSwahiliDate(checkIn)}, kutoka ${formatSwahiliDate(checkOut)} (${checkoutJ ? `J${checkoutJ[1]}` : checkoutWeekday![1]}). Je, tarehe hizi ziko sawa? Tafadhali taja pia idadi ya wageni.`;
  const { data: prior } = await supabase.from("booking_assistant_conversations").select("history").eq("customer_phone", phone).eq("channel", channel).maybeSingle();
  const history = Array.isArray(prior?.history) ? prior.history : [];
  const { error } = await supabase.from("booking_assistant_conversations").upsert({ customer_phone: phone, channel, state, history: [...history, { role: "user", content: text }, { role: "assistant", content: reply }].slice(-12), last_inbound_at: new Date().toISOString(), updated_at: new Date().toISOString() }, { onConflict: "customer_phone,channel" });
  if (error) throw error;
  return reply;
}

async function continueSwahiliStayIntake(
  supabase: ReturnType<typeof createAdminClient>, phone: string, channel: Channel, text: string,
): Promise<string | null> {
  const { data: conversation, error } = await supabase.from("booking_assistant_conversations").select("state,history").eq("customer_phone", phone).eq("channel", channel).maybeSingle();
  if (error) throw error;
  const state = (conversation?.state || {}) as Context & { awaiting_local_swahili_confirmation?: boolean };
  if (!state.awaiting_local_swahili_confirmation || !state.request?.check_in || !state.request?.check_out) return null;
  const numberWords: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, mmoja: 1, wawili: 2, watatu: 3, wanne: 4, watano: 5 };
  const guestMatch = text.match(/\b(?:wageni|watu|mgeni|guest|guests|people)\s*(?:ni\s*)?(\d+|mmoja|wawili|watatu|wanne|watano|one|two|three|four|five)\b/i)
    || text.match(/\b(\d+|mmoja|wawili|watatu|wanne|watano|one|two|three|four|five)\s+(?:wageni|watu|mgeni|guests?|people)\b/i);
  const token = guestMatch?.[1]?.toLowerCase();
  const guests = token ? Number(token) || numberWords[token] || 0 : 0;
  const affirmative = /\b(ndiyo|ndio|sawa|naam|yes|correct|zipo sawa)\b/i.test(text) && !/\b(sio|si\s+sawa|hapana|no|not)\b/i.test(text);
  if (guests < 1 || guests > 30 || !affirmative) {
    const reply = guests ? `Asante. Tafadhali thibitisha tarehe hizi: kuingia ${formatSwahiliDate(String(state.request.check_in))}, kutoka ${formatSwahiliDate(String(state.request.check_out))}.` : `Tafadhali taja wageni wangapi, na uthibitishe tarehe: kuingia ${formatSwahiliDate(String(state.request.check_in))}, kutoka ${formatSwahiliDate(String(state.request.check_out))}.`;
    const history = Array.isArray(conversation?.history) ? conversation.history : [];
    const { error: saveError } = await supabase.from("booking_assistant_conversations").upsert({ customer_phone: phone, channel, state, history: [...history, { role: "user", content: text }, { role: "assistant", content: reply }].slice(-12), last_inbound_at: new Date().toISOString(), updated_at: new Date().toISOString() }, { onConflict: "customer_phone,channel" });
    if (saveError) throw saveError;
    return reply;
  }
  const request = { ...state.request, guests, dates_confirmed: true };
  const options = await getListings(supabase, request);
  const reply = options.length
    ? `Asante. Nimepata malazi haya kwa tarehe ulizothibitisha (${formatSwahiliDate(String(request.check_in))} hadi ${formatSwahiliDate(String(request.check_out))}), wageni ${guests}:\n${options.slice(0, 3).map((option, index) => `${index + 1}. ${option.title}, ${option.city} — TSh ${Math.round(Number(option.price_per_night || 0) * (Date.parse(`${request.check_out}T00:00:00Z`) - Date.parse(`${request.check_in}T00:00:00Z`)) / 86400000).toLocaleString("en-US")} jumla`).join("\n")}\nJibu namba ya chaguo.`
    : `Samahani, hakuna malazi yaliyo wazi kwa tarehe hizo kwa wageni ${guests}. Ungependa kujaribu tarehe au mji mwingine?`;
  const savedState = { ...state, request, options: options.slice(0, 5), awaiting_local_swahili_confirmation: false, selected: undefined, quote: undefined, awaiting_confirmation: false };
  const history = Array.isArray(conversation?.history) ? conversation.history : [];
  const { error: saveError } = await supabase.from("booking_assistant_conversations").upsert({ customer_phone: phone, channel, state: savedState, history: [...history, { role: "user", content: text }, { role: "assistant", content: reply }].slice(-12), last_inbound_at: new Date().toISOString(), updated_at: new Date().toISOString() }, { onConflict: "customer_phone,channel" });
  if (saveError) throw saveError;
  return reply;
}

export async function processGuestMessage(channel: Channel, rawPhone: string, text: string, deliveryId: string, linkId?: string, smsReplySender?: string): Promise<void> {
  const phone = normalizePhone(rawPhone);
  const supabase = createAdminClient();
  const command = text.trim().match(/^(HELP|MENU|STATUS(?:\s+\S+)?|PAY(?:\s+\S+)?|START)$/i)?.[0];
  let reply: string;
  if (command) {
    const [verb, reference] = command.toUpperCase().split(/\s+/);
    reply = verb === "HELP" || verb === "MENU" || verb === "START"
      ? "SafariStay: Karibu! Tuma unachotafuta kwa Kiswahili au English. Mfano: chumba Dar Jumamosi hadi Jumapili, watu 2, bajeti TSh 120,000. Tuma STATUS kuangalia nafasi au PAY kupata kiungo cha malipo."
      : await bookingCommand(supabase, phone, verb as "STATUS" | "PAY", reference);
  } else if (/^(hi|hello|hey|habari|hujambo|mambo|jambo|shikamoo)[!.?\s]*$/i.test(text.trim())) {
    reply = "Hello! Karibu SafariStay. I can help you find accommodation, rides, or event venues in Tanzania. Tell me your destination and dates in English or Kiswahili.";
  } else if ((reply = await continueSwahiliStayIntake(supabase, phone, channel, text)) !== null) {
    // The guest is answering a locally tracked Swahili accommodation clarification.
  } else if ((reply = await beginSwahiliStayIntake(supabase, phone, channel, text)) !== null) {
    // Relative Swahili dates are resolved in Tanzania time and confirmed before search.
  } else if (isPaymentClaim(text)) {
    // A claim or screenshot can only trigger a server-side status check. It can
    // never alter the reservation's paid/confirmed state.
    reply = await bookingCommand(supabase, phone, "STATUS");
  } else {
    const continuation = await continueAccommodationSearchFromReply(supabase, phone, channel, text);
    if (continuation !== null) {
      reply = continuation;
    } else try { reply = await generateAssistantReply(supabase, phone, channel, text); }
    catch (error) {
      console.error("Assistant processing failed", { channel, code: error instanceof Error ? error.message.slice(0, 100) : "assistant_error" });
      const accommodationIntent = /\b(ac\w{0,4}modation|room|hotel|lodge|stay|chumba|malazi|nyumba)\b/i.test(text);
      const monthNames: Record<string, string> = { jan: "January", january: "January", feb: "February", february: "February", mar: "March", march: "March", apr: "April", april: "April", may: "May", jun: "June", june: "June", jul: "July", july: "July", aug: "August", august: "August", sep: "September", sept: "September", september: "September", oct: "October", october: "October", nov: "November", november: "November", dec: "December", december: "December" };
      const dateMatch = text.match(/\b(\d{1,2})(?:st|nd|rd|th)?\s+(?:of\s+)?(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)(?:\s+(?:this year|these year|of\s+(\d{4})|(\d{4})))?\b/i);
      const localYear = new Intl.DateTimeFormat("en", { timeZone: "Africa/Dar_es_Salaam", year: "numeric" }).format(new Date());
      const dateLabel = dateMatch ? `${Number(dateMatch[1])} ${monthNames[dateMatch[2].toLowerCase()]} ${dateMatch[3] || dateMatch[4] || localYear}` : null;
      const checkIn = parseCalendarDate(text, localYear);
      const roomCount = /\b(one|1)\s+rooms?\b/i.test(text) || /\bchumba\s+kimoja\b/i.test(text) ? "one room" : null;
      if (accommodationIntent && dateLabel) {
        reply = `I can help find accommodation${roomCount ? ` for ${roomCount}` : ""}. I noted check-in on ${dateLabel}. What date will you check out, and how many guests will stay? Example: 27 Dec, 2 guests.`;
        try {
          const { data: prior } = await supabase.from("booking_assistant_conversations").select("state,history").eq("customer_phone", phone).eq("channel", channel).maybeSingle();
          const history = Array.isArray(prior?.history) ? prior.history : [];
          const priorState = (prior?.state || {}) as Context;
          const state = checkIn && validISODate(checkIn)
            ? { ...priorState, request: { ...(priorState.request || {}), service_type: "accommodation", check_in: checkIn, room_count: roomCount ? 1 : undefined }, awaiting_stay_details: true }
            : priorState;
          await supabase.from("booking_assistant_conversations").upsert({ customer_phone: phone, channel, state, history: [...history, { role: "user", content: text }, { role: "assistant", content: reply }].slice(-12), last_inbound_at: new Date().toISOString(), updated_at: new Date().toISOString() }, { onConflict: "customer_phone,channel" });
        } catch (saveError) {
          console.warn("Could not save accommodation clarification context", { channel, code: saveError instanceof Error ? saveError.message.slice(0, 80) : "context_save_failed" });
        }
      } else {
        let priorState: Context = {};
        let previousHistory: { role?: string; content?: string }[] = [];
        try {
          const { data: prior } = await supabase.from("booking_assistant_conversations").select("state,history").eq("customer_phone", phone).eq("channel", channel).maybeSingle();
          priorState = (prior?.state || {}) as Context;
          previousHistory = Array.isArray(prior?.history) ? prior.history as { role?: string; content?: string }[] : [];
        } catch { /* keep a concise fallback even if context storage is unavailable */ }
        const pendingStay = Boolean(priorState.awaiting_stay_details || previousHistory.some((item) => item.role === "assistant" && /check[ -]?out/i.test(String(item.content || "")) && /guest|people/i.test(String(item.content || ""))));
        reply = pendingStay
          ? "Please send your checkout date and guest count, for example: 30 Dec, 5 guests. You can write in English or Kiswahili."
          : "Samahani, huduma ya mazungumzo haipatikani kwa sasa. Tuma HELP, STATUS, au PAY. / Sorry, chat is temporarily unavailable. Try HELP, STATUS, or PAY.";
        try {
          await supabase.from("booking_assistant_conversations").upsert({ customer_phone: phone, channel, state: priorState, history: [...previousHistory, { role: "user", content: text }, { role: "assistant", content: reply }].slice(-12), last_inbound_at: new Date().toISOString(), updated_at: new Date().toISOString() }, { onConflict: "customer_phone,channel" });
        } catch (saveError) {
          console.warn("Could not save assistant fallback context", { channel, code: saveError instanceof Error ? saveError.message.slice(0, 80) : "context_save_failed" });
        }
      }
    }
  }
  console.info("Guest assistant response ready", { channel, deliveryId, responseLength: reply?.length || 0 });
  await sendReply(channel, phone, reply || "Samahani, huduma ya mazungumzo haipatikani kwa sasa. Tuma HELP, STATUS, au PAY.", `${channel}-${deliveryId}`, linkId, smsReplySender);
}
