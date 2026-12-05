CREATE TABLE IF NOT EXISTS public.booking_assistant_delivery_reports (
  provider_message_id TEXT PRIMARY KEY,
  status TEXT NOT NULL,
  failure_reason TEXT,
  network_code TEXT,
  received_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE public.booking_assistant_delivery_reports ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.booking_assistant_delivery_reports FROM PUBLIC, anon, authenticated;
