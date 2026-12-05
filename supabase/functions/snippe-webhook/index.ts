import { serve } from "https://deno.land/std@0.190.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { headers: corsHeaders });
  }

  try {
    const webhookSecret = Deno.env.get('SNIPPE_WEBHOOK_SECRET');
    if (!webhookSecret) {
      console.error('SNIPPE_WEBHOOK_SECRET is not configured');
      return new Response(JSON.stringify({ error: 'Webhook is not configured' }), {
        status: 503,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    const timestamp = req.headers.get('X-Webhook-Timestamp') || '';
    const signature = req.headers.get('X-Webhook-Signature') || '';
    const timestampSeconds = Number(timestamp);
    if (!/^\d+$/.test(timestamp) || !signature || Math.abs(Date.now() / 1000 - timestampSeconds) > 300) {
      return new Response(JSON.stringify({ error: 'Invalid or expired webhook signature' }), {
        status: 401,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    const rawBody = await req.text();
    const key = await crypto.subtle.importKey(
      'raw',
      new TextEncoder().encode(webhookSecret),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign'],
    );
    const digest = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${timestamp}.${rawBody}`)));
    const expectedSignature = [...digest].map((byte) => byte.toString(16).padStart(2, '0')).join('');
    const normalizedSignature = signature.toLowerCase();
    const signaturesMatch = expectedSignature.length === normalizedSignature.length &&
      [...expectedSignature].reduce((difference, char, index) => difference | (char.charCodeAt(0) ^ normalizedSignature.charCodeAt(index)), 0) === 0;
    if (!signaturesMatch) {
      return new Response(JSON.stringify({ error: 'Invalid or expired webhook signature' }), {
        status: 401,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    const body = JSON.parse(rawBody);
    const eventType = req.headers.get('X-Webhook-Event') || body.type;

    const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
    const supabase = createClient(
      Deno.env.get('SUPABASE_URL')!,
      serviceRoleKey
    );

    if (eventType === 'payment.completed') {
      const payment = body.data;
      const bookingId = payment?.metadata?.booking_id;
      const paymentReference = String(payment?.reference || '');
      const paidAmount = Number(payment?.amount?.value);
      const currency = String(payment?.amount?.currency || '');

      if (bookingId && paymentReference && Number.isFinite(paidAmount)) {
        const { data: verification, error } = await supabase.rpc('assistant_verify_payment', {
          p_booking_id: bookingId,
          p_reference: paymentReference,
          p_paid_amount: paidAmount,
          p_currency: currency,
          p_event_id: String(body.id || ''),
        });
        if (error) throw error;
        if (!verification?.verified) {
          console.error('Verified Snippe event did not match a booking payment', { bookingId });
        } else {
          const { data: booking, error: bookingError } = await supabase.from('bookings').select('*').eq('id', bookingId).single();
          if (bookingError) throw bookingError;
          const customerPhone = booking.customer_phone || '';
          const serviceType = booking.service_type;
          const listingTable = serviceType === 'accommodation' ? 'accommodations' : serviceType === 'ride' ? 'rides' : 'event_halls';
          const { data: listing, error: listingError } = await supabase.from(listingTable).select('title').eq('id', booking.service_id).maybeSingle();
          if (listingError) throw listingError;
          const serviceName = listing?.title || 'SafariStay booking';
          const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
          const language = customerPhone.startsWith('+255') ? 'sw' : 'en';

          if (booking.assistant_channel && customerPhone) {
            const { sendReply } = await import('../_shared/assistant.ts');
            const receipt = `SafariStay: Malipo yamethibitishwa. Nafasi yako ${booking.id.slice(0, 8)} imethibitishwa. Jumla: TSh ${booking.total_amount}. / Payment verified. Booking ${booking.id.slice(0, 8)} is confirmed for TSh ${booking.total_amount}.`;
            await sendReply(booking.assistant_channel, customerPhone, receipt, `booking-paid-${booking.id}`).catch(() => {
              console.error('Assistant booking confirmation could not be queued', { bookingId });
            });
          } else if (verification.confirmed_now && customerPhone) {
            await fetch(`${supabaseUrl}/functions/v1/send-booking-notification`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', apikey: serviceRoleKey, Authorization: `Bearer ${serviceRoleKey}` },
              body: JSON.stringify({
                type: serviceType, serviceName, customerPhone, totalAmount: booking.total_amount,
                bookingStatus: 'confirmed', bookingId: booking.id, checkIn: booking.check_in, checkOut: booking.check_out,
                startDate: booking.start_date, endDate: booking.end_date, guests: booking.guests, language,
              }),
            }).catch(() => console.error('Payment SMS notification failed', { bookingId }));
          }

          if (verification.confirmed_now && customerPhone) {
            await fetch(`${supabaseUrl}/functions/v1/post-booking-call`, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                apikey: serviceRoleKey,
                Authorization: `Bearer ${serviceRoleKey}`,
              },
              body: JSON.stringify({
                bookingId: booking.id,
                customerPhone,
                serviceName,
                type: serviceType,
                totalAmount: booking.total_amount,
                checkIn: booking.check_in,
                checkOut: booking.check_out,
                startDate: booking.start_date,
                endDate: booking.end_date,
                guests: booking.guests,
                language,
              }),
            }).catch(() => console.error('Voice call trigger failed', { bookingId: booking.id }));
          }
        }
      }
    } else if (['payment.failed', 'payment.expired', 'payment.voided'].includes(eventType)) {
      // Payment failure does not cancel a reservation or prove a refund. Keep it pending/unpaid.
      console.log('Snippe payment was not completed; reservation remains pending');
    }

    return new Response(JSON.stringify({ received: true }), {
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  } catch {
    console.error('Snippe webhook processing failed');
    return new Response(JSON.stringify({ error: 'Webhook processing failed' }), {
      status: 500,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  }
});
