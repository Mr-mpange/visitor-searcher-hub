import { serve } from "https://deno.land/std@0.190.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version',
};

const SNIPPE_API_URL = 'https://api.snippe.sh';

serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { headers: corsHeaders });
  }

  try {
    const authHeader = req.headers.get('Authorization');
    if (!authHeader?.startsWith('Bearer ')) {
      return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
    }

    const supabase = createClient(
      Deno.env.get('SUPABASE_URL')!,
      Deno.env.get('SUPABASE_ANON_KEY')!,
      { global: { headers: { Authorization: authHeader } } }
    );

    const token = authHeader.replace('Bearer ', '');
    const { data: claimsData, error: claimsError } = await supabase.auth.getClaims(token);
    if (claimsError || !claimsData?.claims) {
      return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
    }

    const userId = claimsData.claims.sub;
    const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
    const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
    if (!serviceRoleKey) throw new Error('Payment service is not configured');
    const admin = createClient(supabaseUrl, serviceRoleKey, { auth: { persistSession: false } });

    const SNIPPE_API_KEY = Deno.env.get('SNIPPE_API_KEY');
    if (!SNIPPE_API_KEY) {
      return new Response(JSON.stringify({ error: 'SNIPPE_API_KEY not configured' }), { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
    }

    const body = await req.json();
    const { bookingId, totalAmount, currency = 'TZS', customerName, customerEmail } = body;

    if (!bookingId || currency !== 'TZS' || !Number.isFinite(Number(totalAmount)) || Number(totalAmount) < 500) {
      return new Response(JSON.stringify({ error: 'Missing required fields' }), { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
    }

    const { data: booking, error: bookingError } = await admin.from('bookings')
      .select('id,user_id,service_type,service_id,total_amount,status,customer_phone,payment_checkout_url,payment_reference')
      .eq('id', bookingId).maybeSingle();
    if (bookingError) throw bookingError;
    if (!booking || booking.user_id !== userId) {
      return new Response(JSON.stringify({ error: 'Booking not found' }), { status: 404, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
    }
    if (booking.status !== 'pending' || Math.round(Number(booking.total_amount)) !== Math.round(Number(totalAmount))) {
      return new Response(JSON.stringify({ error: 'Booking status or amount changed; refresh the booking details' }), { status: 409, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
    }
    if (booking.payment_checkout_url && booking.payment_reference) {
      return new Response(JSON.stringify({ success: true, checkout_url: booking.payment_checkout_url, payment_link_url: booking.payment_checkout_url, reference: booking.payment_reference }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
    }
    const listingTable = booking.service_type === 'accommodation' ? 'accommodations' : booking.service_type === 'ride' ? 'rides' : 'event_halls';
    const { data: listing, error: listingError } = await admin.from(listingTable).select('title').eq('id', booking.service_id).maybeSingle();
    if (listingError) throw listingError;
    if (!listing?.title) return new Response(JSON.stringify({ error: 'Booking service no longer exists' }), { status: 409, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
    const verifiedServiceName = String(listing.title);
    const verifiedPhone = String(booking.customer_phone || '');

    const webhookUrl = `${supabaseUrl}/functions/v1/snippe-webhook`;

    // Build metadata to pass booking context through payment
    const metadata: Record<string, string> = {
      booking_id: bookingId || '',
      user_id: userId,
      service_type: booking.service_type,
      service_name: verifiedServiceName,
    };

    // Create Snippe payment session
    const sessionResponse = await fetch(`${SNIPPE_API_URL}/api/v1/sessions`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${SNIPPE_API_KEY}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': `ss-${String(bookingId).replaceAll('-', '').slice(0, 27)}`,
      },
      body: JSON.stringify({
        amount: Math.round(totalAmount),
        currency: 'TZS',
        allowed_methods: ['mobile_money'],
        customer: {
          ...(customerName ? { name: customerName } : {}),
          ...(verifiedPhone ? { phone: verifiedPhone } : {}),
          ...(customerEmail ? { email: customerEmail } : {}),
        },
        ...(body.redirectUrl ? { redirect_url: body.redirectUrl } : {}),
        webhook_url: webhookUrl,
        description: `Booking: ${verifiedServiceName}`,
        metadata,
        expires_in: 3600,
        line_items: [{
          name: verifiedServiceName,
          quantity: 1,
          unit_price: Math.round(totalAmount),
        }],
        display: {
          show_line_items: true,
          show_description: true,
          theme: 'light',
          success_message: 'Payment successful! Your booking is confirmed.',
          button_text: 'Pay Now',
        },
      }),
    });

    const sessionData = await sessionResponse.json();

    if (!sessionResponse.ok) {
      console.error('Snippe session creation failed', { status: sessionResponse.status });
      return new Response(JSON.stringify({ error: 'Payment session creation failed' }), { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
    }

    const checkoutUrl = sessionData.data?.payment_link_url || sessionData.data?.checkout_url;
    const paymentReference = sessionData.data?.reference;
    if (typeof checkoutUrl !== 'string' || typeof paymentReference !== 'string') {
      return new Response(JSON.stringify({ error: 'Payment provider returned an incomplete checkout session' }), { status: 502, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
    }
    const { error: saveError } = await admin.from('bookings').update({ payment_checkout_url: checkoutUrl, payment_reference: paymentReference })
      .eq('id', booking.id).eq('user_id', userId).eq('status', 'pending');
    if (saveError) throw saveError;

    return new Response(JSON.stringify({
      success: true,
      checkout_url: checkoutUrl,
      reference: paymentReference,
      payment_link_url: checkoutUrl,
    }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });

  } catch {
    console.error('Error creating payment session');
    return new Response(JSON.stringify({ error: 'Payment session creation failed' }), { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
  }
});
