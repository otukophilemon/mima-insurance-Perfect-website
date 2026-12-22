import { NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';

const adminSupabase = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.SUPABASE_SECRET_KEY!
);

export async function POST(request: Request) {
  try {
    const body = await request.json();
    console.log('M-Pesa callback received:', JSON.stringify(body));

    const stkCallback = body?.Body?.stkCallback;
    if (!stkCallback) {
      return NextResponse.json(
        { error: 'Invalid callback payload' },
        { status: 400 }
      );
    }

    const checkoutRequestId = stkCallback.CheckoutRequestID;
    const resultCode = stkCallback.ResultCode;
    const resultDesc = stkCallback.ResultDesc;

    // ResultCode 0 = success
    if (resultCode === 0) {
      const items = stkCallback.CallbackMetadata?.Item || [];
      const getItem = (name: string) =>
        items.find((i: any) => i.Name === name)?.Value;

      const amount = getItem('Amount');
      const receipt = getItem('MpesaReceiptNumber');
      const phone = getItem('PhoneNumber');

      // Look up the pending payment using maybeSingle() to avoid PGRST116 error
      const { data: payment, error: fetchError } = await adminSupabase
        .from('payments')
        .select('*')
        .eq('checkout_request_id', checkoutRequestId)
        .maybeSingle();

      if (fetchError) {
        console.error('Error fetching payment:', fetchError);
        return NextResponse.json(
          { error: 'Database fetch error' },
          { status: 500 }
        );
      }

      if (!payment) {
        console.error('Payment record not found for:', checkoutRequestId);
        // Return 200 to Safaricom so it doesn't keep retrying
        return NextResponse.json({ ResultCode: 0, ResultDesc: 'Accepted' });
      }

      // Verify amount matches what we stored
      if (Number(amount) !== Number(payment.amount)) {
        console.error(
          'Amount mismatch. Expected:',
          payment.amount,
          'Received:',
          amount
        );
        await adminSupabase
          .from('payments')
          .update({ status: 'amount_mismatch' })
          .eq('checkout_request_id', checkoutRequestId);

        return NextResponse.json({ ResultCode: 0, ResultDesc: 'Accepted' });
      }

      // Update payment status to paid
      const { error: updateError } = await adminSupabase
        .from('payments')
        .update({
          status: 'paid',
          mpesa_receipt: receipt,
          reference: receipt,
          paid_at: new Date().toISOString(),
        })
        .eq('checkout_request_id', checkoutRequestId);

      if (updateError) {
        console.error('Callback DB update error:', updateError);
        return NextResponse.json(
          { error: 'Database update error' },
          { status: 500 }
        );
      }

      console.log('Payment marked as paid:', checkoutRequestId, receipt);
    } else {
      // Payment failed or cancelled by user
      console.log(
        'STK Push failed/cancelled:',
        checkoutRequestId,
        resultCode,
        resultDesc
      );

      const { error: failError } = await adminSupabase
        .from('payments')
        .update({ status: 'failed' })
        .eq('checkout_request_id', checkoutRequestId);

      if (failError) {
        console.error('Error marking payment as failed:', failError);
      }
    }

    return NextResponse.json({ ResultCode: 0, ResultDesc: 'Accepted' });
  } catch (error: any) {
    console.error('Callback error:', error);
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    );
  }
}