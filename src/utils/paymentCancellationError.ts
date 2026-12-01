const RAZORPAY_REFUND_REJECTED_MESSAGE =
  'Razorpay rejected the refund for the account or environment used for this payment. Your task and payment remain unchanged. Please contact ExtraHand support to verify the payment account and refund access, then retry cancellation.';

export function formatPaymentCancellationError(
  error: string | undefined,
  fallbackMessage: string,
): string {
  const message = error?.trim() || fallbackMessage;
  if (/refunds cannot be created on your account/i.test(message)) {
    return RAZORPAY_REFUND_REJECTED_MESSAGE;
  }
  return message;
}
