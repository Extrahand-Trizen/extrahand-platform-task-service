import assert from 'node:assert/strict';
import { formatPaymentCancellationError } from '../utils/paymentCancellationError';

const disabledRefundMessage =
  'Razorpay rejected the refund for the account or environment used for this payment. Your task and payment remain unchanged. Please contact ExtraHand support to verify the payment account and refund access, then retry cancellation.';

assert.equal(
  formatPaymentCancellationError(
    'Refund could not be processed, so the payment was not cancelled: Refunds cannot be created on your account.',
    'Refund failed for this service',
  ),
  disabledRefundMessage,
);

assert.equal(
  formatPaymentCancellationError('Razorpay is temporarily unavailable', 'Refund failed'),
  'Razorpay is temporarily unavailable',
);

assert.equal(formatPaymentCancellationError(undefined, 'Refund failed'), 'Refund failed');
