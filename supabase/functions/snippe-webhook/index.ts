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
    console.log('Verified Snippe webhook received:', body.type || req.headers.get('X-Webhook-Event'));

    const eventType = req.headers.get('X-Webhook-Event') || body.type;

    const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
    const supabase = createClient(
      Deno.env.get('SUPABASE_URL')!,
      serviceRoleKey
    );

    if (eventType === 'payment.completed') {
      const payment = body.data;
      const bookingId = payment?.metadata?.booking_id;

      if (bookingId) {
        // Update booking status to confirmed
        const { data: confirmedBooking, error } = await supabase
          .from('bookings')
          .update({ status: 'confirmed' })
          .eq('id', bookingId)
          .eq('status', 'pending')
          .select('id')
          .maybeSingle();

        if (error) {
          console.error('Error updating booking:', error);
        } else if (confirmedBooking) {
          console.log(`Booking ${bookingId} confirmed via Snippe payment`);
        } else {
          console.log(`Booking ${bookingId} was already processed or is no longer pending`);
        }

        // Fetch full booking details
        const { data: booking } = confirmedBooking ? await supabase
          .from('bookings')
          .select('*')
          .eq('id', bookingId)
          .maybeSingle() : { data: null };

        if (booking && payment?.metadata) {
          const customerPhone = payment.customer_phone || payment?.customer?.phone || booking.customer_phone || '';
          const customerEmail = payment.customer_email || payment?.customer?.email || '';
          const serviceName = payment.metadata.service_name || 'SafariStay booking';
          const serviceType = payment.metadata.service_type || booking.service_type;
          const supabaseUrl = Deno.env.get('SUPABASE_URL')!;

          // Detect language: default to Swahili for TZ numbers, English otherwise
          const language = customerPhone.startsWith('+255') ? 'sw' : 'en';

          // 1. Send thank-you SMS + email notification
          await fetch(`${supabaseUrl}/functions/v1/send-booking-notification`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              apikey: serviceRoleKey,
              Authorization: `Bearer ${serviceRoleKey}`,
            },
            body: JSON.stringify({
              type: serviceType,
              serviceName,
              customerPhone,
              customerEmail,
              totalAmount: booking.total_amount,
              bookingStatus: 'confirmed',
              bookingId: booking.id,
              checkIn: booking.check_in,
              checkOut: booking.check_out,
              startDate: booking.start_date,
              endDate: booking.end_date,
              guests: booking.guests,
              language,
            }),
          }).catch(err => console.log('SMS notification error:', err));

          // 2. Trigger bilingual voice call (thank you + welcome back)
          if (customerPhone) {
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
            }).catch(err => console.log('Voice call trigger error:', err));
          }
        }
      }
    } else if (['payment.failed', 'payment.expired', 'payment.voided'].includes(eventType)) {
      const payment = body.data;
      const bookingId = payment?.metadata?.booking_id;
      if (bookingId) {
        await supabase
          .from('bookings')
          .update({ status: 'cancelled' })
          .eq('id', bookingId)
          .eq('status', 'pending');
        console.log(`Booking ${bookingId} cancelled due to ${eventType}`);
      }
    }

    return new Response(JSON.stringify({ received: true }), {
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  } catch (error) {
    console.error('Webhook error:', error);
    return new Response(JSON.stringify({ error: error.message }), {
      status: 500,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  }
});
