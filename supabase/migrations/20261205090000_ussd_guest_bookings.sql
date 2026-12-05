-- USSD users are not authenticated in the web app, so retain their phone and
-- allow a pending booking request to exist without an auth.users row.
ALTER TABLE public.bookings
  ALTER COLUMN user_id DROP NOT NULL;

ALTER TABLE public.bookings
  ADD COLUMN IF NOT EXISTS customer_phone TEXT,
  ADD COLUMN IF NOT EXISTS booking_source TEXT NOT NULL DEFAULT 'web',
  ADD COLUMN IF NOT EXISTS ussd_session_id TEXT;

ALTER TABLE public.bookings
  ADD CONSTRAINT bookings_booking_source_check
  CHECK (booking_source IN ('web', 'ussd'));

CREATE INDEX IF NOT EXISTS idx_bookings_customer_phone_created_at
  ON public.bookings(customer_phone, created_at DESC)
  WHERE customer_phone IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_bookings_ussd_session_id
  ON public.bookings(ussd_session_id)
  WHERE ussd_session_id IS NOT NULL;
