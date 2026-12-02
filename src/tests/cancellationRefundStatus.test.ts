import assert from 'assert';
import { resolveCancellationRefundStatus } from '../utils/cancellationRefundStatus';

assert.strictEqual(
  resolveCancellationRefundStatus({
    refundRequired: true,
    refund: { refundId: 'fee-only-refund', amount: '0.00' },
  }),
  'not_required',
  'zero-amount settlements must not appear as refunds',
);
assert.strictEqual(
  resolveCancellationRefundStatus({
    refundRequired: false,
    refund: { amount: '125.00' },
  }),
  'initiated',
  'a positive refund amount takes precedence over a stale false flag',
);
assert.strictEqual(
  resolveCancellationRefundStatus(null, 0, 'pending_admin'),
  'pending_admin',
);
assert.strictEqual(resolveCancellationRefundStatus(null, 500), 'initiated');
assert.strictEqual(resolveCancellationRefundStatus(null), 'not_required');

console.log('cancellationRefundStatus.test.ts: all tests passed');
