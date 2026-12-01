import assert from 'node:assert/strict';
import BookingItem from '../models/BookingItem';
import BookingOrder from '../models/BookingOrder';
import { assertBookNowSlotAvailable } from '../utils/bookNowSlotAvailability';

async function runTests() {
  const originalItemFind = Object.getOwnPropertyDescriptor(BookingItem, 'find');
  const originalOrderFind = Object.getOwnPropertyDescriptor(BookingOrder, 'find');
  const scheduledDate = new Date('2030-01-02T08:00:00.000+05:30');
  let orderQuery: Record<string, any> | null = null;
  let includeReservation = true;

  Object.defineProperty(BookingItem, 'find', {
    configurable: true,
    value: () => ({
      select: () => ({
        lean: async () =>
          includeReservation
            ? [
                {
                  orderId: 'prepared-order',
                  scheduledDate,
                  scheduledTimeStart: '8:00 AM',
                },
              ]
            : [],
      }),
    }),
  });
  Object.defineProperty(BookingOrder, 'find', {
    configurable: true,
    value: (query: Record<string, any>) => {
      orderQuery = query;
      const excludesPreparedOrder = query.orderId?.$ne === 'prepared-order';
      return {
        select: () => ({
          lean: async () =>
            includeReservation && !excludesPreparedOrder
              ? [
                  {
                    orderId: 'prepared-order',
                    scheduledDate,
                    scheduledTimeStart: '8:00 AM',
                    address: { city: 'Test City' },
                  },
                ]
              : [],
        }),
      };
    },
  });

  try {
    await assert.rejects(
      assertBookNowSlotAvailable({
        date: '2030-01-02',
        city: 'Test City',
        scheduledTimeStart: '8:00 AM',
        availabilityMode: 'standard',
        reserveCheckoutSlot: true,
      }),
      /SLOT_UNAVAILABLE/,
    );

    const activeStatusFilters = orderQuery?.$and?.[0]?.$or ?? [];
    assert.ok(
      activeStatusFilters.some(
        (filter: Record<string, any>) =>
          filter.status === 'awaiting_payment' &&
          filter.checkoutReservationExpiresAt?.$gt instanceof Date,
      ),
      'unexpired awaiting-payment orders are considered reservations',
    );

    await assert.doesNotReject(
      assertBookNowSlotAvailable({
        date: '2030-01-02',
        city: 'Test City',
        scheduledTimeStart: '8:00 AM',
        availabilityMode: 'standard',
        reserveCheckoutSlot: true,
        excludeOrderId: 'prepared-order',
      }),
    );

    includeReservation = false;
    await assert.doesNotReject(
      assertBookNowSlotAvailable({
        date: '2030-01-02',
        city: 'Test City',
        scheduledTimeStart: '8:00 AM',
        availabilityMode: 'standard',
        reserveCheckoutSlot: true,
      }),
    );
  } finally {
    if (originalItemFind) {
      Object.defineProperty(BookingItem, 'find', originalItemFind);
    } else {
      delete (BookingItem as { find?: unknown }).find;
    }
    if (originalOrderFind) {
      Object.defineProperty(BookingOrder, 'find', originalOrderFind);
    } else {
      delete (BookingOrder as { find?: unknown }).find;
    }
  }
}

runTests().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
