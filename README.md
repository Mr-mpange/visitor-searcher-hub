# Find Place

> Discover and book accommodations, rides, and event venues across Africa — online or offline.

**Live site:** [https://mr-mpange.github.io/visitor-searcher-hub/](https://mr-mpange.github.io/visitor-searcher-hub/)

---

## The Problem

Travelers and locals across Africa struggle to find and book quality accommodations, transport, and event venues in one place. Existing platforms are either too expensive, require stable internet, or simply don't cover the region well. Millions of potential customers are locked out because they don't have smartphones or reliable data.

## The Solution

Find Place is a booking platform for stays, rides, and event venues. Web booking is available; USSD booking requires a provisioned shortcode and configured Africa's Talking account.

---

## Features

**For Visitors**
- Search and book accommodations, rides, and event venues
- Filter by location, date, guests, and price
- Payments through the configured Snippe payment flow
- Booking notifications via SMS and voice call when provider credentials are configured
- Save favorites and manage your profile
- Multi-language support

**For Service Providers (Owners)**
- Dashboard to manage listings, bookings, and availability
- Add and edit accommodations, rides, and event venues
- Image uploads for listings
- Booking notifications

**USSD Booking**
- Callers can browse approved listings, receive a Snippe checkout link by SMS, and pay online
- A successful Snippe webhook confirms the booking and sends a confirmation SMS
- A shortcode, Africa's Talking configuration, and Supabase function deployment are required before callers can use it

**Admin**
- User and listing management
- Platform-wide oversight dashboard

---

## How It Works

1. **Search** — Enter your location, dates, and number of guests
2. **Select** — Browse listings with photos, ratings, and pricing
3. **Book** — Choose your payment method and confirm
4. **Enjoy** — Receive status updates when SMS and voice credentials are configured

---

## Tech Stack

| Layer | Technology |
|---|---|
| Frontend | React 18 + TypeScript |
| Build tool | Vite |
| Styling | Tailwind CSS + shadcn/ui |
| Routing | React Router v6 |
| Backend | Supabase (PostgreSQL + Auth + Storage) |
| Payments | Snippe (M-Pesa, card, QR) |
| USSD | Africa's Talking / custom Supabase Edge Function |
| Notifications | Edge Functions (SMS + voice call) |
| Deployment | GitHub Pages |

---

## Getting Started

```bash
# Install dependencies
npm install

# Create .env and set VITE_SUPABASE_URL and VITE_SUPABASE_PUBLISHABLE_KEY

# Start dev server
npm run dev
```

---

## Deployment

```bash
npm run build
npx gh-pages -d dist
```

---

## Project Structure

```
src/
├── pages/          # Route-level page components
│   ├── admin/      # Admin dashboard
│   ├── owner/      # Provider/owner portal
│   └── ...         # Public pages
├── components/     # Reusable UI components
│   ├── home/       # Landing page sections
│   ├── layout/     # Navbar, Footer
│   └── ui/         # shadcn/ui primitives
├── contexts/       # Language context
├── hooks/          # Auth, favorites, mobile detection
└── integrations/   # Supabase client + types

supabase/
├── functions/      # Edge functions
│   ├── create-payment-session/   # Snippe payment integration
│   ├── ussd-handler/             # USSD booking flow
│   ├── ghala-webhook/            # Signed WhatsApp event subscription
│   ├── sms-inbound/              # Africa's Talking inbound SMS callback
│   ├── _shared/assistant.ts      # Shared AI tools and booking workflow
│   ├── send-booking-notification/
│   └── post-booking-call/
└── migrations/     # Database schema
```

---

## Environment Variables

```env
VITE_SUPABASE_URL=your_supabase_project_url
VITE_SUPABASE_PUBLISHABLE_KEY=your_supabase_publishable_key
# Set only after the shortcode is provisioned and the callback is deployed
VITE_USSD_ENABLED=false
VITE_USSD_CODE=
```

For the Edge Functions, set these in Supabase project secrets (never in browser variables):
- `SNIPPE_API_KEY` — payment provider key
- `SNIPPE_WEBHOOK_SECRET` — Snippe webhook signing key from the Snippe dashboard
- `AFRICASTALKING_API_KEY` and `AFRICASTALKING_USERNAME` — Africa's Talking application credentials (`sandbox` username in Sandbox)
- `AFRICASTALKING_ENVIRONMENT` — `sandbox` or `production`; selects the matching API endpoint
- `AFRICASTALKING_SHORTCODE` — registered shortcode for two-way conversational SMS
- `AFRICASTALKING_SENDER_ID` — registered alphanumeric sender ID for branded outbound SMS
- `SMS_SENDER_MODE` — `default` (Sandbox only; omits `from` to use Africa's Talking's Sandbox default sender), `shortcode` for reply-capable traffic, or `sender_id` for branded outbound traffic
- `AT_API_KEY`, `AT_USERNAME`, and `AT_SHORTCODE` — legacy aliases still accepted during migration
- `AT_PHONE_NUMBER` — Africa's Talking voice number used as the outbound caller ID
- `AT_USSD_TOKEN` — long random token used to protect the public USSD callback URL
- `AT_SMS_CALLBACK_TOKEN` — strong random token for the Africa's Talking SMS callback URL
- `AT_SMS_DELIVERY_TOKEN` — optional distinct token for Africa's Talking delivery reports (defaults to `AT_SMS_CALLBACK_TOKEN`)
- `AT_SMS_KEYWORD` — optional reserved shortcode keyword stripped from the start of incoming messages
- `GHALA_ACCESS_TOKEN` — Ghala connected WhatsApp number access token
- `GHALA_WEBHOOK_SECRET` — one-time secret shown when creating Ghala event subscription
- `OPENAI_API_KEY` — OpenAI API key for bilingual message understanding and tool selection
- `OPENAI_MODEL` — optional model override (defaults to `gpt-4.1-mini`)
- `GEMINI_API_KEY` — optional Google AI Studio key used when OpenAI is unavailable or not configured
- `GEMINI_MODEL` — optional Gemini fallback model (defaults to `gemini-3.8-flash`)
- `GHALA_BOOKING_UPDATE_TEMPLATE` — approved WhatsApp utility template used outside the 24-hour window
- `GHALA_BOOKING_UPDATE_TEMPLATE_LANGUAGE` — exact approved locale, e.g. `en_US` or `sw`
- `GHALA_BOOKING_UPDATE_TEMPLATE_COMPONENTS_JSON` — optional approved Meta template components as JSON
- `BOOKING_ASSISTANT_HANDOFF_EMAIL` and `RESEND_API_KEY` — optional staff escalation email; handoffs are stored in Supabase regardless

Apply the new SQL migration and deploy the Edge Functions:

```sh
npx supabase@latest db push --project-ref wawsexujzlvmalrotksu
npx supabase@latest functions deploy ussd-handler --project-ref wawsexujzlvmalrotksu
npx supabase@latest functions deploy ghala-webhook --project-ref wawsexujzlvmalrotksu
npx supabase@latest functions deploy sms-inbound --project-ref wawsexujzlvmalrotksu
npx supabase@latest functions deploy sms-delivery-report --project-ref wawsexujzlvmalrotksu
npx supabase@latest functions deploy snippe-webhook --project-ref wawsexujzlvmalrotksu
npx supabase@latest functions deploy create-payment-session --project-ref wawsexujzlvmalrotksu
npx supabase@latest functions deploy send-booking-notification --project-ref wawsexujzlvmalrotksu
npx supabase@latest functions deploy post-booking-call --project-ref wawsexujzlvmalrotksu
```

Set Africa's Talking SMS Incoming Messages callback to `https://wawsexujzlvmalrotksu.supabase.co/functions/v1/sms-inbound?token=<AT_SMS_CALLBACK_TOKEN>`. Set the SMS Delivery Reports callback to `https://wawsexujzlvmalrotksu.supabase.co/functions/v1/sms-delivery-report?token=<AT_SMS_DELIVERY_TOKEN>` (or reuse the inbound token). Incoming callbacks accept form-encoded and JSON fields including `from`, `to`, `text`, `id`, and `date`, validate/normalize the originating phone, deduplicate by provider ID, acknowledge promptly, and process AI/replies in the Supabase Edge Runtime background task. SMS outbox records use the inbound provider ID as an idempotency key, preventing duplicate replies when callbacks retry. The sender's normalized phone number is the owner key across channels; when multiple bookings exist, commands require a booking reference.

Africa's Talking's REST `version1/messaging` endpoint accepts an optional `from` field for a registered shortcode or alphanumeric sender ID. In Sandbox, leave `SMS_SENDER_MODE` unset or set it to `default`; the code omits `from` and Africa's Talking uses its Sandbox default sender. This is a simulator default, not SafariStay's branded Sender ID and not evidence that a production sender ID is registered. `SMS_SENDER_MODE=shortcode` selects `AFRICASTALKING_SHORTCODE`; `SMS_SENDER_MODE=sender_id` selects `AFRICASTALKING_SENDER_ID` and fails closed if it is not set or rejected. Shortcodes support two-way messages; sender IDs require approval per country/operator and are generally one-way. The Sandbox uses its simulator and test resources; it does not prove that a Tanzania sender ID is registered or will display on a handset. Keep Sandbox credentials with `AFRICASTALKING_ENVIRONMENT=sandbox` and username `sandbox`; use the production app username, production API key, approved sender, and `production` environment only for live traffic. The REST send response indicates `Processed`, `Sent`, or `Queued` acceptance; only the asynchronous delivery report can confirm delivery or report a failure.

For WhatsApp, enable API access for the connected Ghala number. In Ghala Dashboard → Developer → Events, add `https://wawsexujzlvmalrotksu.supabase.co/functions/v1/ghala-webhook`, subscribe to `message.received` and `message.status`, and save the secret as `GHALA_WEBHOOK_SECRET` immediately (Ghala only displays it once). Turn off Ghala's dashboard AI Auto-Reply/agent for this number so this assistant is its only automated responder. Event subscriptions are additive and keep the Ghala inbox working; do not configure a WhatsApp callback override. Text replies require an open 24-hour WhatsApp window; create and approve a utility booking update template in both needed languages and configure its exact name, locale, and components for proactive confirmations outside that window.

The assistant supports stays, rides, and event venues based on approved live listings. It prefers OpenAI and falls back to Gemini when OpenAI is absent or its initial request fails; configure at least one provider key. Both providers use the same validated booking tools. Relative weekday dates are resolved in `Africa/Dar_es_Salaam` and confirmed before searching. Availability and current rates are rechecked inside a database-locked booking RPC when the guest confirms the quote. Snippe creates checkout sessions; only a signed `payment.completed` webhook with the booking reference, exact TZS amount, and currency can confirm a booking. Failed or expired payment events leave it unpaid. Unsupported cancellations, changes, and refunds are saved as staff handoffs; set the optional email variables for notification. Set `VITE_USSD_ENABLED=true` and `VITE_USSD_CODE` only after the service code is provisioned. Existing USSD and voice callbacks remain separate. In Tanzania, Africa's Talking advertises shortcode/SMS service, but production two-way SMS needs an activated keyword/shortcode and live callback configuration; sandbox SMS does not prove carrier delivery. Select an inbound service that forwards the full message text (not a subscription keyword-only product), configure `AT_SMS_KEYWORD` only when AT prepends a reserved keyword, and verify live routing with AT. Shared shortcode onboarding, cost, and setup depend on the approved AT product and carrier; see the current [Tanzania shortcode guidance](https://help.africastalking.com/en/articles/4161210-shortcode-tanzania-2-way-sms).
