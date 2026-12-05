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

For the Edge Functions, set these in your Supabase project secrets:
- `SNIPPE_API_KEY` — payment provider key
- `SNIPPE_WEBHOOK_SECRET` — Snippe webhook signing key from the Snippe dashboard
- `AT_API_KEY` and `AT_USERNAME` — Africa's Talking SMS and voice API credentials
- `AT_SHORTCODE` — optional SMS sender ID/shortcode
- `AT_PHONE_NUMBER` — Africa's Talking voice number used as the outbound caller ID
- `AT_USSD_TOKEN` — long random token used to protect the public USSD callback URL

After configuring secrets, apply migrations and deploy `ussd-handler`, `send-booking-notification`, `create-payment-session`, `snippe-webhook`, `post-booking-call`, and `sms-inbound`. Set the Africa's Talking USSD callback to `https://<project-ref>.supabase.co/functions/v1/ussd-handler?token=<AT_USSD_TOKEN>`. Set a strong random `AT_SMS_CALLBACK_TOKEN` as a Supabase secret, then set the SMS Incoming Messages callback URL to `https://<project-ref>.supabase.co/functions/v1/sms-inbound?token=<AT_SMS_CALLBACK_TOKEN>`. The SMS handler accepts `HELP`, `STATUS`, and `PAY`; it matches the sender's phone number to booking records and replies from the configured sender/shortcode. The SMS endpoint will not process messages until the callback token is configured. Set the voice number's callback URL to `https://<project-ref>.supabase.co/functions/v1/post-booking-call`. Set `VITE_USSD_ENABLED=true` and `VITE_USSD_CODE` to the actual provisioned service code only after the provider confirms it is active. USSD request state is carried in Africa's Talking's cumulative `text` field. Voice calls require a live Africa's Talking username, API key, and issued voice phone number; the voice sandbox does not place calls. Two-way SMS requires an active shortcode/application configured to receive incoming messages in the target country; configure the callback URL under Africa's Talking SMS settings.
