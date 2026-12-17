/**
 * Shared unpaid Book Now abandon — used by BookingService and hourly cancellation orchestrator.
 * Keeps abandon logic out of a circular BookingService ↔ orchestrator import.
 */

import BookingOrder from '../models/BookingOrder';
import { PaymentClient } from './PaymentClient';
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  ServiceUnavailableError,
} from '../errors/AppError';
import logger from '../config/logger';

export async function abandonUnpaidBookingOrder(orderId: string, customerUid: string) {
  const order = await BookingOrder.findOne({ orderId });
  if (!order) throw new NotFoundError('Booking not found');
  if (order.customerUid !== customerUid) throw new ForbiddenError('Not your booking');
  if (order.status !== 'awaiting_payment' || order.paidAt) {
    return { order, abandoned: false };
  }

  const paymentCheck = await PaymentClient.verifyAndMarkUnpaidBookingAbandoned(
    orderId,
    customerUid,
  );
  const escrow = paymentCheck.escrow;
  if (!paymentCheck.success || !escrow) {
    throw new ServiceUnavailableError(
      'Payment status could not be verified. Booking details have been retained.',
    );
  }

  const escrowBookingOrderId = String(escrow.bookingOrderId || '').trim();
  if (escrowBookingOrderId !== orderId) {
    throw new ConflictError('Payment record does not belong to this booking');
  }
  const escrowRazorpayOrderId = String(escrow.razorpayOrderId || '').trim();
  if (!escrowRazorpayOrderId) {
    throw new ServiceUnavailableError(
      'Payment order details are unavailable. Booking details have been retained.',
    );
  }
  if (
    order.razorpayOrderId &&
    escrowRazorpayOrderId !== order.razorpayOrderId
  ) {
    throw new ConflictError('Payment order does not match this booking');
  }
  const expectedAmountPaise = Math.round(Number(order.total) * 100);
  const escrowAmountPaise = Number(escrow.amount);
  if (
    String(escrow.currency || '').toUpperCase() !== 'INR' ||
    !Number.isSafeInteger(expectedAmountPaise) ||
    !Number.isSafeInteger(escrowAmountPaise) ||
    escrowAmountPaise !== expectedAmountPaise
  ) {
    throw new ConflictError('Payment amount or currency does not match this booking');
  }

  const escrowStatus = String(escrow.status || '').toLowerCase();
  const paymentStatus = String(escrow.paymentStatus || '').toLowerCase();
  if (
    !paymentCheck.canAbandon ||
    paymentStatus !== 'failed' ||
    !['cancelled', 'failed'].includes(escrowStatus)
  ) {
    return {
      order,
      abandoned: false,
      paymentStatus: paymentStatus || escrowStatus || 'unknown',
    };
  }

  const abandonedAt = new Date();
  const abandonedOrder = await BookingOrder.findOneAndUpdate(
    {
      orderId,
      customerUid,
      status: 'awaiting_payment',
      paidAt: { $exists: false },
      paymentStatus: { $ne: 'captured' },
    },
    {
      $set: {
        status: 'cancelled',
        cancelledAt: abandonedAt,
        cancellationReason: 'Payment not completed',
      },
      $unset: { checkoutReservationExpiresAt: 1 },
    },
    { new: true },
  );
  if (!abandonedOrder) {
    const latestOrder = await BookingOrder.findOne({ orderId });
    if (!latestOrder) throw new NotFoundError('Booking not found');
    return { order: latestOrder, abandoned: false };
  }

  logger.info('Abandoned definitively failed Book Now checkout', { orderId, customerUid });
  return { order: abandonedOrder, abandoned: true, paymentStatus };
}
