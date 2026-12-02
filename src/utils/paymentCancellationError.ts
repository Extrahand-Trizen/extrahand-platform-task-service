const RAZORPAY_REFUND_REJECTED_MESSAGE =
  'We are unable to process your refund at the moment. Please contact our support team for assistance. Your cancellation has not been completed.';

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
