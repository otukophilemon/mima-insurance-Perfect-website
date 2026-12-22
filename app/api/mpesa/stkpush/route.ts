import { NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { createClient as createServerClient } from '@/lib/supabase-server';

const adminSupabase = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.SUPABASE_SECRET_KEY!
);

// Step 1: Get OAuth access token from Safaricom
async function getAccessToken(): Promise<string> {
  const consumerKey = process.env.MPESA_CONSUMER_KEY!;
  const consumerSecret = process.env.MPESA_CONSUMER_SECRET!;
  const auth = Buffer.from(`${consumerKey}:${consumerSecret}`).toString('base64');

  const res = await fetch(
    'https://sandbox.safaricom.co.ke/oauth/v1/generate?grant_type=client_credentials',
    {
      headers: { Authorization: `Basic ${auth}` },
    }
  );

  if (!res.ok) {
    const errText = await res.text();
    console.error('M-Pesa OAuth error:', errText);
    throw new Error('Failed to get M-Pesa access token');
  }

  const data = await res.json();
  return data.access_token;
}

export async function POST(request: Request) {
  try {
    const { phone, amount, policyNumber } = await request.json();

    if (!phone || !amount) {
      return NextResponse.json(
        { error: 'Phone and amount are required' },
        { status: 400 }
      );
    }

    // Normalize phone: 0712345678 -> 254712345678
    let normalizedPhone = phone.replace(/\s+/g, '');
    if (normalizedPhone.startsWith('0')) {
      normalizedPhone = '254' + normalizedPhone.slice(1);
    } else if (normalizedPhone.startsWith('+')) {
      normalizedPhone = normalizedPhone.slice(1);
    }

    const accessToken = await getAccessToken();

    const shortcode = process.env.MPESA_SHORTCODE!;
    const passkey = process.env.MPESA_PASSKEY!;
    const timestamp = new Date()
      .toISOString()
      .replace(/[^0-9]/g, '')
      .slice(0, 14); // YYYYMMDDHHmmss
    const password = Buffer.from(`${shortcode}${passkey}${timestamp}`).toString('base64');

    const callbackUrl = process.env.MPESA_CALLBACK_URL!;

    const stkRes = await fetch(
      'https://sandbox.safaricom.co.ke/mpesa/stkpush/v1/processrequest',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          BusinessShortCode: shortcode,
          Password: password,
          Timestamp: timestamp,
          TransactionType: 'CustomerPayBillOnline',
          Amount: amount,
          PartyA: normalizedPhone,
          PartyB: shortcode,
          PhoneNumber: normalizedPhone,
          CallBackURL: callbackUrl,
          AccountReference: (policyNumber || 'MIMA').slice(0, 12),
          TransactionDesc: 'MIMA Premium',
        }),
      }
    );

    const stkData = await stkRes.json();

    if (!stkRes.ok) {
      console.error('STK Push error:', stkData);
      return NextResponse.json(
        { error: stkData.errorMessage || 'STK Push failed' },
        { status: 500 }
      );
    }

    console.log('STK Push success:', JSON.stringify(stkData));

    // Get the currently logged-in user (if any)
    const supabase = await createServerClient();
    const { data: { user } } = await supabase.auth.getUser();

    // Save pending payment to Supabase
    const { data: insertedRow, error: insertError } = await adminSupabase
      .from('payments')
      .insert({
        user_id: user?.id || null,
        checkout_request_id: stkData.CheckoutRequestID,
        amount: amount,
        phone: normalizedPhone,
        method: 'mpesa',
        status: 'pending',
        notes: policyNumber ? `Policy: ${policyNumber}` : null,
        reference: stkData.CheckoutRequestID,
      })
      .select()
      .single();

    if (insertError) {
      console.error('Payment insert failed:', JSON.stringify(insertError));
      return NextResponse.json(
        {
          error: 'Payment record could not be saved',
          detail: insertError.message,
          code: insertError.code,
        },
        { status: 500 }
      );
    }

    console.log('Payment row inserted:', JSON.stringify(insertedRow));

    return NextResponse.json({
      checkoutRequestId: stkData.CheckoutRequestID,
      message: 'Check your phone for the M-Pesa prompt',
    });
  } catch (error: any) {
    console.error('STK Push API error:', error);
    return NextResponse.json(
      { error: error.message || 'Internal server error' },
      { status: 500 }
    );
  }
}