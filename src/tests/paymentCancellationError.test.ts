import assert from 'node:assert/strict';
import { formatPaymentCancellationError } from '../utils/paymentCancellationError';

const disabledRefundMessage =
  'We are unable to process your refund at the moment. Please contact our support team for assistance. Your cancellation has not been completed.';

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
