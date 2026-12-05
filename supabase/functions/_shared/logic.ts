export function normalizePhone(value: string): string {
  const digits = value.replace(/\D/g, "");
  if (digits.startsWith("00")) return `+${digits.slice(2)}`;
  if (digits.length === 9) return `+255${digits}`;
  if (digits.startsWith("0") && digits.length === 10) return `+255${digits.slice(1)}`;
  return `+${digits}`;
}

export function extractGhalaInbound(payload: unknown): { phone: string; text: string; id: string } | null {
  const object = (value: unknown): Record<string, unknown> => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
  const envelope = object(object(payload).payload);
  const root = object(payload);
  const data = object(root.data || envelope.data);
  const message = object(data.message || root.message || envelope.message || data);
  const contact = object(data.contact || message.from || message.sender || data.from || root.from);
  const phone = typeof message.from === "string" ? message.from
    : typeof message.phone === "string" ? message.phone
    : typeof contact.phone_number === "string" ? contact.phone_number
    : typeof contact.phone === "string" ? contact.phone
    : typeof contact.wa_id === "string" ? contact.wa_id
    : typeof data.from === "string" ? data.from
    : typeof root.from === "string" ? root.from : "";
  const content = object(message.text);
  const interactive = object(message.interactive || message.button_reply || message.list_reply);
  const messageType = String(message.type || message.message_type || "").toLowerCase();
  const text = typeof message.text === "string" ? message.text
    : typeof content.body === "string" ? content.body
    : typeof message.body === "string" ? message.body
    : typeof message.content === "string" ? message.content
    : typeof interactive.title === "string" ? interactive.title
    : typeof interactive.id === "string" ? interactive.id
    : messageType === "image" ? "I sent a payment screenshot; please check my booking payment status." : "";
  const rawId = message.id || data.message_id || root.message_id || envelope.message_id || root.id;
  if (!phone || !text.trim() || !rawId) return null;
  return { phone: normalizePhone(phone), text: text.trim(), id: String(rawId) };
}

export function formatProviderFailure(error: unknown, metaCodes: unknown): string {
  const details: string[] = [];
  if (Array.isArray(metaCodes)) details.push(...metaCodes.filter((code) => typeof code === "string" || typeof code === "number").map(String));
  if (typeof error === "string" && error.trim()) details.push(error.trim());
  else if (error && typeof error === "object") {
    const value = error as Record<string, unknown>;
    const message = typeof value.message === "string" ? value.message : typeof value.error === "string" ? value.error : "";
    if (message) details.push(message.trim());
    if (typeof value.code === "string" || typeof value.code === "number") details.push(String(value.code));
  }
  return details.join(" ").slice(0, 120) || "failed";
}

export function geminiFunctionResponseTurn(parts: Record<string, unknown>[]): Record<string, unknown> {
  return { role: "user", parts };
}

export type AssistantProvider = "openai" | "gemini" | "none";

export function selectAssistantProvider(openAiConfigured: boolean, geminiConfigured: boolean): AssistantProvider {
  if (openAiConfigured) return "openai";
  if (geminiConfigured) return "gemini";
  return "none";
}

export function canFallbackToGemini(round: number, hasExecutedTools: boolean, geminiConfigured: boolean): boolean {
  return round === 0 && !hasExecutedTools && geminiConfigured;
}

export function explicitlyConfirmed(message: string): boolean {
  const normalized = message.trim().toLowerCase().replace(/[.!]+$/g, "");
  if (/\b(if|but|unless|maybe|not yet|sijui|labda|baadaye)\b/.test(normalized)) return false;
  return /^(?:(?:yes|yeah|yep|ndiyo|ndio|sawa|endelea|nakubali|nathibitisha)(?:[, ]+(?:book it|confirm(?: it)?|go ahead|proceed|those dates(?: are correct| are fine)?|tarehe hizo(?: ziko sawa)?))?|book it|confirm(?: it)?|go ahead|proceed)( please)?$/i.test(normalized);
}

export function isPaymentClaim(message: string): boolean {
  return /\b(?:nimelipa|nimeshalipa|nimelipia|nimetuma malipo|nimelipa tayari|i paid|i have paid|payment screenshot|screenshot ya malipo|nimelipa kwa simu)\b/i.test(message);
}

export function includesCalendarDate(text: string): boolean {
  return /\b20\d{2}-\d{2}-\d{2}\b/.test(text) || /\b\d{1,2}(?:st|nd|rd|th)?\s+(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?|mwezi)\b/i.test(text) || /\b(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+\d{1,2}\b/i.test(text);
}

export function validISODate(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.valueOf()) && d.toISOString().slice(0, 10) === value;
}

export function parseCalendarDate(text: string, defaultYear: string): string | null {
  const iso = text.match(/\b(20\d{2})-(\d{2})-(\d{2})\b/);
  if (iso) {
    const value = iso[0];
    return validISODate(value) ? value : null;
  }
  const monthNumbers: Record<string, string> = { jan: "01", january: "01", feb: "02", february: "02", mar: "03", march: "03", apr: "04", april: "04", may: "05", jun: "06", june: "06", jul: "07", july: "07", aug: "08", august: "08", sep: "09", sept: "09", september: "09", oct: "10", october: "10", nov: "11", november: "11", dec: "12", december: "12" };
  const monthPattern = "jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?";
  const dayFirst = text.match(new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:(?:of|od)\\s+)?(${monthPattern})(?:\\s+(?:(?:this|these)\\s+year|(?:of|od)\\s+(20\\d{2})|(20\\d{2})))?\\b`, "i"));
  const monthFirst = text.match(new RegExp(`\\b(${monthPattern})\\s+(?:(?:of|od)\\s+)?(\\d{1,2})(?:st|nd|rd|th)?(?:\\s*,?\\s*(20\\d{2}))?\\b`, "i"));
  const match = dayFirst || monthFirst;
  if (!match) return null;
  const monthName = dayFirst ? dayFirst[2] : monthFirst![1];
  const day = Number(dayFirst ? dayFirst[1] : monthFirst![2]);
  const year = (dayFirst ? dayFirst[3] || dayFirst[4] : monthFirst?.[3]) || defaultYear;
  const value = `${year}-${monthNumbers[monthName.toLowerCase()]}-${String(day).padStart(2, "0")}`;
  return validISODate(value) ? value : null;
}

export type StayFollowup = { checkoutDay: number | null; checkoutMonth: number | null; checkoutYear: number | null; duration: number | null; durationUnit: "days" | "nights" | null; guests: number | null };

export function parseStayFollowup(text: string): StayFollowup {
  const numberWords: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, mmoja: 1, wawili: 2, watatu: 3, wanne: 4, watano: 5, moja: 1, mbili: 2 };
  const durationMatch = text.match(/\b(?:stay(?:ing)?(?:\s+for)?|for|after)\s+(\d+|one|two|three|four|five|moja|mbili|mmoja|wawili|watatu|wanne|watano)\s+(days?|nights?|siku)\b/i)
    || text.match(/\b(\d+|one|two|three|four|five|moja|mbili|mmoja|wawili|watatu|wanne|watano)\s+(days?|nights?|siku)\b/i);
  const durationToken = durationMatch?.[1]?.toLowerCase();
  const duration = durationToken ? Number(durationToken) || numberWords[durationToken] || null : null;
  const durationUnit = durationMatch?.[2]?.toLowerCase().startsWith("night") ? "nights" : durationMatch ? "days" : null;
  const guestMatch = text.match(/\b(?:just\s+)?(\d+|one|two|three|four|five|mmoja|wawili|watatu|wanne|watano)\s*(?:guest|people|persons?|adults?|wageni|watu)\b/i);
  const guestToken = guestMatch?.[1]?.toLowerCase();
  const guests = guestToken ? Number(guestToken) || numberWords[guestToken] || null : null;
  const monthNumbers: Record<string, number> = { jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3, apr: 4, april: 4, may: 5, jun: 6, june: 6, jul: 7, july: 7, aug: 8, august: 8, sep: 9, sept: 9, september: 9, oct: 10, october: 10, nov: 11, november: 11, dec: 12, december: 12 };
  const monthPattern = "jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?";
  const dayFirstDate = text.match(new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:(?:of|od)\\s+)?(${monthPattern})(?:\\s+(?:(?:of|od)\\s+)?(20\\d{2}))?\\b`, "i"));
  const monthFirstDate = text.match(new RegExp(`\\b(${monthPattern})\\s+(?:(?:of|od)\\s+)?(\\d{1,2})(?:st|nd|rd|th)?(?:\\s*,?\\s*(20\\d{2}))?\\b`, "i"));
  const dateMatch = dayFirstDate || monthFirstDate;
  const monthToken = dayFirstDate ? dayFirstDate[2] : monthFirstDate?.[1];
  const checkoutDayFromDate = dayFirstDate ? Number(dayFirstDate[1]) : monthFirstDate ? Number(monthFirstDate[2]) : null;
  const explicitCheckoutMatch = text.match(/\b(?:check[ -]?out|leaving|leave|until)\s+(?:on\s+)?(\d{1,2})(?:st|nd|rd|th)?\b/i);
  const firstNumber = text.match(/^\s*(\d{1,2})(?:st|nd|rd|th)?\b/i);
  const firstNumberToken = firstNumber?.[1];
  const isDurationNumber = Boolean(durationMatch && firstNumberToken === durationMatch[1]);
  const isGuestNumber = Boolean(guestMatch && firstNumberToken === guestMatch[1]);
  const checkoutMatch = explicitCheckoutMatch || (isDurationNumber || isGuestNumber ? null : firstNumber);
  const checkoutDay = checkoutDayFromDate || (checkoutMatch ? Number(checkoutMatch[1]) : null);
  const checkoutMonth = monthToken ? monthNumbers[monthToken.toLowerCase()] || null : null;
  const checkoutYear = dateMatch ? Number((dayFirstDate ? dayFirstDate[3] : monthFirstDate?.[3]) || 0) || null : null;
  return { checkoutDay: checkoutDay && checkoutDay >= 1 && checkoutDay <= 31 ? checkoutDay : null, checkoutMonth, checkoutYear, duration: duration && duration >= 1 && duration <= 30 ? duration : null, durationUnit, guests: guests && guests >= 1 && guests <= 30 ? guests : null };
}

export function resolveStayCheckout(checkIn: string, followup: StayFollowup): string | null {
  if (!validISODate(checkIn) || !followup.checkoutDay) return null;
  let year = followup.checkoutYear || Number(checkIn.slice(0, 4));
  let month = followup.checkoutMonth || Number(checkIn.slice(5, 7));
  if (!followup.checkoutYear && followup.checkoutMonth && month < Number(checkIn.slice(5, 7))) {
    year++;
  } else if (!followup.checkoutYear && !followup.checkoutMonth && followup.checkoutDay < Number(checkIn.slice(8, 10))) {
    month++;
    if (month > 12) { month = 1; year++; }
  }
  const checkout = `${year}-${String(month).padStart(2, "0")}-${String(followup.checkoutDay).padStart(2, "0")}`;
  return validISODate(checkout) && checkout > checkIn ? checkout : null;
}

export function formatPendingBookingSms(language: "en" | "sw", amount: number, serviceName: string, bookingId: string | undefined, checkoutUrl: string): string {
  const price = `TSh ${Math.round(Number(amount) || 0).toLocaleString("en-US")}`;
  const reference = bookingId ? ` Ref ${bookingId.slice(0, 8)}.` : "";
  return language === "sw"
    ? `SafariStay: Lipa ${price}, ${serviceName}.${reference} Lipa: ${checkoutUrl}. Tutathibitisha baada ya malipo.`
    : `SafariStay: Pay ${price}, ${serviceName}.${reference} Pay: ${checkoutUrl}. Booking confirms after payment.`;
}

export function constantTimeHexEqual(expected: string, received: string): boolean {
  const left = expected.toLowerCase();
  const right = received.toLowerCase().replace(/^sha256=/, "");
  if (!/^[a-f0-9]+$/.test(right) || left.length !== right.length) return false;
  let diff = 0;
  for (let i = 0; i < left.length; i++) diff |= left.charCodeAt(i) ^ right.charCodeAt(i);
  return diff === 0;
}

export async function verifyGhalaSignature(rawBody: string, timestamp: string, signature: string, secret: string, nowMs = Date.now()): Promise<boolean> {
  const seconds = Number(timestamp);
  if (!Number.isFinite(seconds) || Math.abs(nowMs / 1000 - seconds) > 300) return false;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const digest = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${timestamp}.${rawBody}`));
  const expected = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  return constantTimeHexEqual(expected, signature);
}
