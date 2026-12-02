export type CancellationRefundStatus = 'not_required' | 'initiated' | 'pending_admin';

export function resolveCancellationRefundStatus(
  result: unknown,
  fallbackRefundAmountPaise = 0,
  followUpStatus?: CancellationRefundStatus,
): CancellationRefundStatus {
  if (followUpStatus === 'pending_admin') return 'pending_admin';

  const paymentResult =
    result && typeof result === 'object'
      ? (result as {
          refundPending?: unknown;
          refundRequired?: unknown;
          refund?: { amount?: unknown; refundAmount?: unknown; refundId?: unknown } | null;
        })
      : {};
  if (paymentResult.refundPending === true) return 'pending_admin';

  const refund = paymentResult.refund;
  const rawRefundAmount = refund?.refundAmount ?? refund?.amount;
  if (rawRefundAmount != null && String(rawRefundAmount).trim() !== '') {
    const refundAmount = Number(rawRefundAmount);
    if (Number.isFinite(refundAmount)) {
      return refundAmount > 0 ? 'initiated' : 'not_required';
    }
  }

  if (typeof paymentResult.refundRequired === 'boolean') {
    return paymentResult.refundRequired ? 'initiated' : 'not_required';
  }
  if (String(refund?.refundId || '').trim()) return 'initiated';
  if (fallbackRefundAmountPaise > 0 || followUpStatus === 'initiated') {
    return 'initiated';
  }
  return 'not_required';
}
