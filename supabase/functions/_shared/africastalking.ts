import { normalizePhone } from "./logic.ts";

export type SmsSenderMode = "default" | "sender_id" | "shortcode";
export type SmsEnvironment = "sandbox" | "production";

export type AfricaTalkingConfig = {
  username: string;
  apiKey: string;
  environment: SmsEnvironment;
  senderMode: SmsSenderMode;
  sender: string;
  endpoint: string;
};

export function resolveAfricaTalkingConfig(readEnv: (name: string) => string | undefined): AfricaTalkingConfig {
  const username = (readEnv("AFRICASTALKING_USERNAME") || readEnv("AT_USERNAME") || "sandbox").trim();
  const rawEnvironment = (readEnv("AFRICASTALKING_ENVIRONMENT") || (username === "sandbox" ? "sandbox" : "production")).trim().toLowerCase();
  if (rawEnvironment !== "sandbox" && rawEnvironment !== "production") throw new Error("AFRICASTALKING_ENVIRONMENT must be sandbox or production");
  const environment = rawEnvironment as SmsEnvironment;
  if (environment === "sandbox" && username !== "sandbox") throw new Error("Sandbox Africa's Talking requests must use username sandbox");
  if (environment === "production" && username === "sandbox") throw new Error("Production Africa's Talking requests require the production application username");

  // Africa's Talking Sandbox supplies its own default sender. Omit `from`
  // there so requests use that default instead of pretending a shortcode is
  // registered in the simulator.
  const senderMode = (readEnv("SMS_SENDER_MODE") || (environment === "sandbox" ? "default" : "shortcode")).trim().toLowerCase();
  if (senderMode !== "default" && senderMode !== "shortcode" && senderMode !== "sender_id") throw new Error("SMS_SENDER_MODE must be default, shortcode, or sender_id");
  if (senderMode === "default" && environment !== "sandbox") throw new Error("SMS_SENDER_MODE=default is only supported in Sandbox; configure a registered production sender");
  const sender = senderMode === "default" ? "" : senderMode === "shortcode"
    ? (readEnv("AFRICASTALKING_SHORTCODE") || readEnv("AT_SHORTCODE") || "").trim()
    : (readEnv("AFRICASTALKING_SENDER_ID") || "").trim();
  if (!sender && senderMode !== "default") throw new Error(senderMode === "shortcode" ? "AFRICASTALKING_SHORTCODE is required for shortcode mode" : "AFRICASTALKING_SENDER_ID is required for sender_id mode");
  const apiKey = (readEnv("AFRICASTALKING_API_KEY") || readEnv("AT_API_KEY") || "").trim();
  if (!apiKey) throw new Error("AFRICASTALKING_API_KEY is not configured");

  return {
    username,
    apiKey,
    environment,
    senderMode: senderMode as SmsSenderMode,
    sender,
    endpoint: environment === "sandbox"
      ? "https://api.sandbox.africastalking.com/version1/messaging"
      : "https://api.africastalking.com/version1/messaging",
  };
}

export type AfricaTalkingSendResult = {
  accepted: boolean;
  statusCode: number;
  status: string;
  messageId: string | null;
  number: string;
  responseMessage: string;
};

export async function sendAfricaTalkingSms(
  config: AfricaTalkingConfig,
  to: string,
  message: string,
  linkId?: string,
): Promise<AfricaTalkingSendResult> {
  const normalized = normalizePhone(to);
  const digits = normalized.replace(/\D/g, "");
  if (!/^\+[1-9]\d{7,14}$/.test(normalized) || digits.length < 8 || digits.length > 15) throw new Error("Invalid SMS destination number");
  if (!message.trim()) throw new Error("SMS message cannot be empty");
  const fields = new URLSearchParams({ username: config.username, to: normalized, message });
  if (config.sender) fields.set("from", config.sender);
  if (linkId && linkId.length < 200) fields.set("linkId", linkId);
  const response = await fetch(config.endpoint, {
    method: "POST",
    signal: AbortSignal.timeout(12_000),
    headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded", apiKey: config.apiKey },
    body: fields,
  });
  const payload = await response.json().catch(() => ({}));
  const recipient = payload?.SMSMessageData?.Recipients?.[0] || {};
  const statusCode = Number(recipient.statusCode || 0);
  const accepted = response.ok && [100, 101, 102].includes(statusCode);
  return {
    accepted,
    statusCode,
    status: String(recipient.status || ""),
    messageId: typeof recipient.messageId === "string" ? recipient.messageId : null,
    number: typeof recipient.number === "string" ? recipient.number : normalized,
    responseMessage: String(payload?.SMSMessageData?.Message || "").slice(0, 180),
  };
}

export function safePhoneSuffix(phone: string): string {
  const digits = phone.replace(/\D/g, "");
  return digits.slice(-4).padStart(4, "*");
}

export function normalizeDeliveryStatus(value: string): "delivered" | "failed" | "sent" | "queued" | "unknown" {
  const status = value.trim().toLowerCase();
  if (["success", "delivered"].includes(status)) return "delivered";
  if (["failed", "rejected", "expired", "deliveryfailure"].includes(status)) return "failed";
  if (["sent", "submitted"].includes(status)) return "sent";
  if (["queued", "buffered", "processed"].includes(status)) return "queued";
  return "unknown";
}
