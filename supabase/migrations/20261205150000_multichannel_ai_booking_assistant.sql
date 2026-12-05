ALTER TABLE public.bookings
  DROP CONSTRAINT IF EXISTS bookings_booking_source_check;

ALTER TABLE public.bookings
  ADD CONSTRAINT bookings_booking_source_check
  CHECK (booking_source IN ('web', 'ussd', 'assistant'));
ALTER TABLE public.bookings
  ADD COLUMN IF NOT EXISTS assistant_request_key TEXT;
ALTER TABLE public.bookings
  ADD COLUMN IF NOT EXISTS assistant_channel TEXT CHECK (assistant_channel IN ('whatsapp', 'sms'));
CREATE UNIQUE INDEX IF NOT EXISTS idx_bookings_assistant_request_key
  ON public.bookings(assistant_request_key) WHERE assistant_request_key IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_bookings_payment_reference
  ON public.bookings(payment_reference) WHERE payment_reference IS NOT NULL;

CREATE TABLE IF NOT EXISTS public.booking_assistant_conversations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_phone TEXT NOT NULL,
  channel TEXT NOT NULL CHECK (channel IN ('whatsapp', 'sms')),
  state JSONB NOT NULL DEFAULT '{}'::jsonb,
  history JSONB NOT NULL DEFAULT '[]'::jsonb,
  last_inbound_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (customer_phone, channel)
);

CREATE TABLE IF NOT EXISTS public.booking_assistant_events (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  provider TEXT NOT NULL CHECK (provider IN ('ghala', 'africas_talking')),
  delivery_id TEXT NOT NULL,
  customer_phone TEXT,
  status TEXT NOT NULL DEFAULT 'received' CHECK (status IN ('received', 'processing', 'processed', 'failed', 'ignored')),
  event_type TEXT,
  error_code TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  processed_at TIMESTAMPTZ,
  UNIQUE (provider, delivery_id)
);

CREATE TABLE IF NOT EXISTS public.booking_assistant_outbox (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  channel TEXT NOT NULL CHECK (channel IN ('whatsapp', 'sms')),
  idempotency_key TEXT NOT NULL UNIQUE,
  customer_phone TEXT NOT NULL,
  body TEXT NOT NULL,
  provider_message_id TEXT,
  delivery_status TEXT NOT NULL DEFAULT 'queued',
  attempt_count INTEGER NOT NULL DEFAULT 0,
  last_error_code TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.booking_assistant_handoffs (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  customer_phone TEXT NOT NULL,
  channel TEXT NOT NULL CHECK (channel IN ('whatsapp', 'sms')),
  reason TEXT NOT NULL,
  conversation_context JSONB NOT NULL DEFAULT '{}'::jsonb,
  staff_notified_at TIMESTAMPTZ,
  staff_notification_error TEXT,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'assigned', 'resolved')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE public.booking_assistant_handoffs ADD COLUMN IF NOT EXISTS staff_notified_at TIMESTAMPTZ;
ALTER TABLE public.booking_assistant_handoffs ADD COLUMN IF NOT EXISTS staff_notification_error TEXT;

ALTER TABLE public.booking_assistant_conversations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.booking_assistant_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.booking_assistant_outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.booking_assistant_handoffs ENABLE ROW LEVEL SECURITY;
-- These tables are accessed only by server-side Edge Functions using the service role.

CREATE OR REPLACE FUNCTION public.assistant_quote_and_hold_booking(
  p_request_key TEXT,
  p_customer_phone TEXT,
  p_channel TEXT,
  p_service_type public.service_type,
  p_service_id UUID,
  p_check_in DATE,
  p_check_out DATE,
  p_guest_count INTEGER,
  p_units INTEGER,
  p_quoted_total NUMERIC
) RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_provider_id UUID;
  v_title TEXT;
  v_price NUMERIC;
  v_capacity INTEGER;
  v_available BOOLEAN;
  v_status listing_status;
  v_total NUMERIC;
  v_booking bookings%ROWTYPE;
BEGIN
  IF p_request_key IS NULL OR length(p_request_key) < 8 OR length(p_request_key) > 100
    OR p_customer_phone IS NULL OR p_customer_phone !~ '^\+[1-9][0-9]{7,14}$'
    OR p_channel NOT IN ('whatsapp', 'sms')
    OR p_guest_count < 1 OR p_guest_count > 30 OR p_units < 1 OR p_units > 60
    OR p_check_in IS NULL OR p_check_out IS NULL OR p_check_out <= p_check_in
    OR p_check_in < (now() AT TIME ZONE 'Africa/Dar_es_Salaam')::date THEN
    RAISE EXCEPTION 'invalid booking details' USING ERRCODE = '22023';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(p_service_id::TEXT, 0));
  SELECT * INTO v_booking FROM bookings WHERE assistant_request_key = p_request_key;
  IF FOUND THEN
    IF v_booking.customer_phone <> p_customer_phone THEN
      RAISE EXCEPTION 'request owner mismatch' USING ERRCODE = '42501';
    END IF;
    RETURN jsonb_build_object('created', false, 'booking_id', v_booking.id, 'total', v_booking.total_amount, 'status', v_booking.status);
  END IF;

  IF p_service_type = 'accommodation' THEN
    SELECT provider_id, title, price_per_night, max_guests, available, status
      INTO v_provider_id, v_title, v_price, v_capacity, v_available, v_status
      FROM accommodations WHERE id = p_service_id FOR SHARE;
    v_total := v_price * (p_check_out - p_check_in);
  ELSIF p_service_type = 'ride' THEN
    SELECT provider_id, title, price_per_day, seats, available, status
      INTO v_provider_id, v_title, v_price, v_capacity, v_available, v_status
      FROM rides WHERE id = p_service_id FOR SHARE;
    v_total := v_price * p_units;
  ELSE
    SELECT provider_id, title, price_per_hour, capacity, available, status
      INTO v_provider_id, v_title, v_price, v_capacity, v_available, v_status
      FROM event_halls WHERE id = p_service_id FOR SHARE;
    v_total := v_price * p_units;
  END IF;

  IF v_provider_id IS NULL OR v_status <> 'approved' OR NOT v_available OR p_guest_count > COALESCE(v_capacity, 1) THEN
    RETURN jsonb_build_object('available', false, 'reason', 'listing_unavailable');
  END IF;
  v_total := round(v_total, 0);
  IF v_total <> round(p_quoted_total, 0) THEN
    RETURN jsonb_build_object('available', true, 'price_changed', true, 'title', v_title, 'unit_price', v_price, 'total', v_total);
  END IF;
  IF v_total < 500 THEN
    RETURN jsonb_build_object('available', true, 'price_changed', false, 'payment_minimum_not_met', true, 'total', v_total);
  END IF;

  IF EXISTS (
    SELECT 1 FROM bookings b WHERE b.service_id = p_service_id
      AND b.status IN ('confirmed', 'pending')
      AND (b.status = 'confirmed' OR b.created_at > now() - interval '60 minutes')
      AND ((p_service_type = 'accommodation' AND b.check_in < p_check_out AND b.check_out > p_check_in)
        OR (p_service_type <> 'accommodation' AND b.start_date < p_check_out AND b.end_date >= p_check_in))
  ) THEN
    RETURN jsonb_build_object('available', false, 'reason', 'dates_no_longer_available');
  END IF;

  INSERT INTO bookings (user_id, provider_id, service_type, service_id, check_in, check_out, start_date, end_date,
      guests, total_amount, status, notes, customer_phone, booking_source, assistant_request_key, assistant_channel)
    VALUES (NULL, v_provider_id, p_service_type, p_service_id,
      CASE WHEN p_service_type = 'accommodation' THEN p_check_in ELSE NULL END,
      CASE WHEN p_service_type = 'accommodation' THEN p_check_out ELSE NULL END,
      CASE WHEN p_service_type = 'accommodation' THEN NULL ELSE p_check_in END,
      CASE WHEN p_service_type = 'accommodation' THEN NULL ELSE p_check_out END,
      p_guest_count, v_total, 'pending',
      CASE WHEN p_service_type = 'event_hall' THEN 'AI chat booking; duration: ' || p_units || ' hours' ELSE 'AI chat booking' END,
      p_customer_phone, 'assistant', p_request_key, p_channel)
    RETURNING * INTO v_booking;
  RETURN jsonb_build_object('created', true, 'booking_id', v_booking.id, 'title', v_title, 'total', v_total, 'status', v_booking.status);
END;
$$;

CREATE OR REPLACE FUNCTION public.assistant_verify_payment(
  p_booking_id UUID, p_reference TEXT, p_paid_amount NUMERIC, p_currency TEXT, p_event_id TEXT
) RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_booking bookings%ROWTYPE;
  v_changed INTEGER;
BEGIN
  SELECT * INTO v_booking FROM bookings WHERE id = p_booking_id FOR UPDATE;
  IF NOT FOUND OR v_booking.payment_reference IS DISTINCT FROM p_reference
    OR v_booking.status NOT IN ('pending', 'confirmed')
    OR round(v_booking.total_amount, 0) <> round(p_paid_amount, 0) OR upper(p_currency) <> 'TZS' THEN
    RETURN jsonb_build_object('verified', false);
  END IF;
  UPDATE bookings SET status = 'confirmed' WHERE id = p_booking_id AND status = 'pending';
  GET DIAGNOSTICS v_changed = ROW_COUNT;
  RETURN jsonb_build_object('verified', true, 'booking_id', p_booking_id, 'customer_phone', v_booking.customer_phone,
    'confirmed_now', v_changed = 1, 'total', v_booking.total_amount);
END;
$$;

-- Apply the same price, listing, capacity, and date-conflict checks to browser and
-- USSD inserts, closing races between those existing booking paths and chat.
CREATE OR REPLACE FUNCTION public.guard_booking_insert()
RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_price NUMERIC;
  v_daily_price NUMERIC;
  v_capacity INTEGER;
  v_available BOOLEAN;
  v_status listing_status;
  v_units INTEGER;
  v_expected NUMERIC;
BEGIN
  IF NEW.status NOT IN ('pending', 'confirmed') THEN RETURN NEW; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(NEW.service_id::TEXT, 0));

  IF NEW.service_type = 'accommodation' THEN
    SELECT price_per_night, max_guests, available, status INTO v_price, v_capacity, v_available, v_status
      FROM accommodations WHERE id = NEW.service_id FOR SHARE;
    IF v_status IS DISTINCT FROM 'approved' OR v_available IS DISTINCT FROM TRUE OR NEW.check_in IS NULL OR NEW.check_out IS NULL OR NEW.check_out <= NEW.check_in THEN
      RAISE EXCEPTION 'listing or dates are unavailable' USING ERRCODE = 'P0001';
    END IF;
    v_units := NEW.check_out - NEW.check_in;
    v_expected := round(v_price * v_units, 0);
  ELSIF NEW.service_type = 'ride' THEN
    SELECT price_per_day, seats, available, status INTO v_price, v_capacity, v_available, v_status
      FROM rides WHERE id = NEW.service_id FOR SHARE;
    IF v_status IS DISTINCT FROM 'approved' OR v_available IS DISTINCT FROM TRUE OR NEW.start_date IS NULL OR NEW.end_date IS NULL OR NEW.end_date < NEW.start_date THEN
      RAISE EXCEPTION 'listing or dates are unavailable' USING ERRCODE = 'P0001';
    END IF;
    v_units := GREATEST(1, NEW.end_date - NEW.start_date);
    v_expected := round(v_price * v_units, 0);
  ELSE
    SELECT price_per_hour, price_per_day, capacity, available, status INTO v_price, v_daily_price, v_capacity, v_available, v_status
      FROM event_halls WHERE id = NEW.service_id FOR SHARE;
    IF v_status IS DISTINCT FROM 'approved' OR v_available IS DISTINCT FROM TRUE OR NEW.start_date IS NULL OR NEW.end_date IS NULL OR NEW.end_date < NEW.start_date THEN
      RAISE EXCEPTION 'listing or date is unavailable' USING ERRCODE = 'P0001';
    END IF;
    IF NEW.notes ~* 'duration:\s*[0-9]+\s*hours' THEN
      v_units := substring(NEW.notes from '(?i)duration:\s*([0-9]+)\s*hours')::INTEGER;
      IF v_units < 1 OR v_units > 60 THEN RAISE EXCEPTION 'invalid event duration' USING ERRCODE = '22023'; END IF;
      v_expected := round(v_price * v_units, 0);
    ELSE
      v_expected := round(v_daily_price, 0);
    END IF;
  END IF;

  IF NEW.guests < 1 OR NEW.guests > COALESCE(v_capacity, 1) OR v_expected IS NULL OR round(NEW.total_amount, 0) <> v_expected THEN
    RAISE EXCEPTION 'booking capacity or price changed' USING ERRCODE = 'P0001';
  END IF;
  IF EXISTS (
    SELECT 1 FROM bookings b WHERE b.service_id = NEW.service_id AND b.id <> NEW.id
      AND b.status IN ('confirmed', 'pending')
      AND (b.status = 'confirmed' OR b.created_at > now() - interval '60 minutes')
      AND ((NEW.service_type = 'accommodation' AND b.check_in < NEW.check_out AND b.check_out > NEW.check_in)
        OR (NEW.service_type <> 'accommodation' AND b.start_date <= NEW.end_date AND b.end_date >= NEW.start_date))
  ) THEN
    RAISE EXCEPTION 'dates are no longer available' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS guard_booking_insert_before_insert ON public.bookings;
CREATE TRIGGER guard_booking_insert_before_insert
  BEFORE INSERT ON public.bookings
  FOR EACH ROW EXECUTE FUNCTION public.guard_booking_insert();

REVOKE ALL ON FUNCTION public.assistant_quote_and_hold_booking(TEXT, TEXT, TEXT, public.service_type, UUID, DATE, DATE, INTEGER, INTEGER, NUMERIC) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.assistant_verify_payment(UUID, TEXT, NUMERIC, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.guard_booking_insert() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.assistant_quote_and_hold_booking(TEXT, TEXT, TEXT, public.service_type, UUID, DATE, DATE, INTEGER, INTEGER, NUMERIC) TO service_role;
GRANT EXECUTE ON FUNCTION public.assistant_verify_payment(UUID, TEXT, NUMERIC, TEXT, TEXT) TO service_role;
