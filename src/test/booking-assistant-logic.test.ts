import { describe, expect, it } from "vitest";
import { canFallbackToGemini, constantTimeHexEqual, explicitlyConfirmed, extractGhalaInbound, formatPendingBookingSms, formatProviderFailure, geminiFunctionResponseTurn, includesCalendarDate, isPaymentClaim, normalizePhone, parseCalendarDate, parseStayFollowup, resolveStayCheckout, selectAssistantProvider, validISODate, verifyGhalaSignature } from "../../supabase/functions/_shared/logic";
import { normalizeDeliveryStatus, resolveAfricaTalkingConfig, safePhoneSuffix } from "../../supabase/functions/_shared/africastalking";

describe("booking assistant input validation", () => {
  it("selects an explicit Africa's Talking environment and sender mode without fallback", () => {
    const sandbox = {
      AFRICASTALKING_USERNAME: "sandbox",
      AFRICASTALKING_API_KEY: "server-key",
      AFRICASTALKING_ENVIRONMENT: "sandbox",
      AFRICASTALKING_SHORTCODE: "12345",
      AFRICASTALKING_SENDER_ID: "SafariStay",
      SMS_SENDER_MODE: "sender_id",
    } as Record<string, string>;
    const config = resolveAfricaTalkingConfig((name) => sandbox[name]);
    expect(config.endpoint).toBe("https://api.sandbox.africastalking.com/version1/messaging");
    expect(config.senderMode).toBe("sender_id");
    expect(config.sender).toBe("SafariStay");
    expect(() => resolveAfricaTalkingConfig((name) => ({ ...sandbox, AFRICASTALKING_SENDER_ID: "", AT_SHORTCODE: "12345" }[name]))).toThrow(/AFRICASTALKING_SENDER_ID/);
  });

  it("uses shortcode mode for two-way replies and rejects conflicting production credentials", () => {
    const env = { AFRICASTALKING_USERNAME: "sandbox", AFRICASTALKING_API_KEY: "key", AFRICASTALKING_SHORTCODE: "12345", SMS_SENDER_MODE: "shortcode" };
    expect(resolveAfricaTalkingConfig((name) => env[name as keyof typeof env]).sender).toBe("12345");
    expect(() => resolveAfricaTalkingConfig((name) => ({ AFRICASTALKING_USERNAME: "sandbox", AFRICASTALKING_API_KEY: "key", AFRICASTALKING_ENVIRONMENT: "production", AFRICASTALKING_SHORTCODE: "12345" }[name as keyof typeof env]))).toThrow(/production application username/);
  });

  it("uses Africa's Talking's default sender in Sandbox by omitting the configured sender", () => {
    const env = { AFRICASTALKING_USERNAME: "sandbox", AFRICASTALKING_API_KEY: "key", AFRICASTALKING_SHORTCODE: "12345" };
    const config = resolveAfricaTalkingConfig((name) => env[name as keyof typeof env]);
    expect(config.senderMode).toBe("default");
    expect(config.sender).toBe("");
    const smsReply = resolveAfricaTalkingConfig((name) => env[name as keyof typeof env], "shortcode");
    expect(smsReply.senderMode).toBe("shortcode");
    expect(smsReply.sender).toBe("12345");
    const ussdNotification = resolveAfricaTalkingConfig((name) => env[name as keyof typeof env], "default");
    expect(ussdNotification.sender).toBe("");
  });

  it("normalizes delivery reports distinctly from API acceptance", () => {
    expect(normalizeDeliveryStatus("Success")).toBe("delivered");
    expect(normalizeDeliveryStatus("Failed")).toBe("failed");
    expect(normalizeDeliveryStatus("Sent")).toBe("sent");
    expect(normalizeDeliveryStatus("Queued")).toBe("queued");
    expect(normalizeDeliveryStatus("Processing")).toBe("unknown");
    expect(safePhoneSuffix("+255683859574")).toBe("9574");
  });

  it("normalizes Tanzanian numbers consistently across SMS and WhatsApp", () => {
    expect(normalizePhone("0683859574")).toBe("+255683859574");
    expect(normalizePhone("255683859574")).toBe("+255683859574");
    expect(normalizePhone("+255 683 859 574")).toBe("+255683859574");
    expect(normalizePhone("006836000000")).toBe("+6836000000");
  });

  it("accepts explicit English and Swahili confirmations only", () => {
    expect(explicitlyConfirmed("Yes, book it")).toBe(true);
    expect(explicitlyConfirmed("Ndiyo")).toBe(true);
    expect(explicitlyConfirmed("Sawa, tarehe hizo ziko sawa")).toBe(true);
    expect(explicitlyConfirmed("Yes, but I need to check")).toBe(false);
    expect(explicitlyConfirmed("Maybe later")).toBe(false);
  });

  it("routes payment claims and screenshots to verified status lookup", () => {
    expect(isPaymentClaim("nimelipa tayari")).toBe(true);
    expect(isPaymentClaim("I sent a payment screenshot")).toBe(true);
    expect(isPaymentClaim("I will pay tomorrow")).toBe(false);
  });

  it("prefers OpenAI and uses Gemini only as a safe fallback", () => {
    expect(selectAssistantProvider(true, true)).toBe("openai");
    expect(selectAssistantProvider(false, true)).toBe("gemini");
    expect(selectAssistantProvider(false, false)).toBe("none");
    expect(canFallbackToGemini(0, false, true)).toBe(true);
    expect(canFallbackToGemini(1, false, true)).toBe(false);
    expect(canFallbackToGemini(0, true, true)).toBe(false);
    expect(canFallbackToGemini(0, false, false)).toBe(false);
  });

  it("requires relative weekday dates to be confirmed and validates ISO dates", () => {
    expect(includesCalendarDate("chumba Jumamosi hadi Jumapili")).toBe(false);
    expect(includesCalendarDate("Saturday 2026-12-12 to 2026-12-13")).toBe(true);
    expect(includesCalendarDate("13 December mpaka 14 December")).toBe(true);
    expect(validISODate("2026-12-13")).toBe(true);
    expect(validISODate("2026-02-30")).toBe(false);
    expect(validISODate("next Saturday")).toBe(false);
  });

  it("parses mixed checkout-date and stay-length follow-ups", () => {
    expect(parseStayFollowup("27 and i will stay for 3 days")).toEqual({ checkoutDay: 27, checkoutMonth: null, checkoutYear: null, duration: 3, durationUnit: "days", guests: null });
    expect(parseStayFollowup("checkout after 2 days and just 1 guest")).toEqual({ checkoutDay: null, checkoutMonth: null, checkoutYear: null, duration: 2, durationUnit: "days", guests: 1 });
    expect(parseStayFollowup("3 days")).toEqual({ checkoutDay: null, checkoutMonth: null, checkoutYear: null, duration: 3, durationUnit: "days", guests: null });
    const dateReply = parseStayFollowup("in dec of 30 and we will be 5 people");
    expect(dateReply).toMatchObject({ checkoutDay: 30, checkoutMonth: 12, guests: 5 });
    expect(resolveStayCheckout("2026-12-26", dateReply)).toBe("2026-12-30");
    expect(resolveStayCheckout("2026-12-26", parseStayFollowup("12 od january"))).toBe("2027-01-12");
    expect(resolveStayCheckout("2026-12-26", parseStayFollowup("Jan 2 and 2 guests"))).toBe("2027-01-02");
    expect(parseCalendarDate("accormodation for 26 of dec these year a place with one room", "2026")).toBe("2026-12-26");
    expect(parseCalendarDate("12 od january", "2027")).toBe("2027-01-12");
  });

  it("formats concise bilingual checkout SMS with the payment link intact", () => {
    const sw = formatPendingBookingSms("sw", 340000, "Arusha Garden Lodge", "8c114cda-1234", "https://snippe.me/p/checkout");
    expect(sw).toBe("SafariStay: Lipa TSh 340,000, Arusha Garden Lodge. Ref 8c114cda. Lipa: https://snippe.me/p/checkout. Tutathibitisha baada ya malipo.");
    expect(sw.length).toBeLessThan(160);
    expect(formatPendingBookingSms("en", 340000, "Arusha Garden Lodge", "8c114cda-1234", "https://snippe.me/p/checkout")).toContain("Pay: https://snippe.me/p/checkout");
  });

  it("compares Ghala signatures as exact hex values", () => {
    expect(constantTimeHexEqual("aabbcc", "sha256=AABBCC")).toBe(true);
    expect(constantTimeHexEqual("aabbcc", "aabbcd")).toBe(false);
    expect(constantTimeHexEqual("aabbcc", "aabbc")).toBe(false);
    expect(constantTimeHexEqual("aabbcc", "not-hex")).toBe(false);
  });

  it("extracts inbound Ghala messages from the documented event envelope", () => {
    expect(extractGhalaInbound({
      event: "message.received",
      data: {
        message: { id: "message-id", direction: "INBOUND", type: "text", text: "hi" },
        contact: { phone_number: "255683859574", name: "Guest" },
      },
    })).toEqual({ phone: "+255683859574", text: "hi", id: "message-id" });
  });

  it("keeps provider failure details from Ghala delivery status events", () => {
    expect(formatProviderFailure("Account locked. Check your WhatsApp Business account status.", [131031]))
      .toBe("131031 Account locked. Check your WhatsApp Business account status.");
    expect(formatProviderFailure(null, null)).toBe("failed");
  });

  it("sends Gemini function results as a user turn", () => {
    const parts = [{ functionResponse: { name: "search_options", response: { options: [] } } }];
    expect(geminiFunctionResponseTurn(parts)).toEqual({ role: "user", parts });
  });

  it("verifies timestamped Ghala HMACs against the exact raw body", async () => {
    const rawBody = '{ "type":"message.received", "data": {"text":"Habari"} }';
    const timestamp = "1796500000";
    const nowMs = Number(timestamp) * 1000;
    const secret = "fixture-ghala-webhook-secret";
    const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const digest = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${timestamp}.${rawBody}`));
    const signature = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
    expect(await verifyGhalaSignature(rawBody, timestamp, `sha256=${signature}`, secret, nowMs)).toBe(true);
    expect(await verifyGhalaSignature(`${rawBody} `, timestamp, signature, secret, nowMs)).toBe(false);
    expect(await verifyGhalaSignature(rawBody, timestamp, signature, secret, nowMs + 301_000)).toBe(false);
  });
});
