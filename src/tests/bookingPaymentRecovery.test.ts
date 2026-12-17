import assert from 'node:assert/strict';
import test from 'node:test';
import type { Request, Response } from 'express';
import { BookingController } from '../controllers/BookingController';
import BookingItem from '../models/BookingItem';
import BookingOrder from '../models/BookingOrder';
import Task from '../models/Task';
import { ServiceUnavailableError } from '../errors/AppError';
import { PaymentClient } from '../services/PaymentClient';
import { BookingService } from '../services/BookingService';
import { abandonUnpaidBookingOrder } from '../services/bookingAbandonUnpaid';

function replaceMethod(target: object, key: string, value: unknown): () => void {
  const original = Object.getOwnPropertyDescriptor(target, key);
  Object.defineProperty(target, key, {
    configurable: true,
    writable: true,
    value,
  });
  return () => {
    if (original) Object.defineProperty(target, key, original);
    else Reflect.deleteProperty(target, key);
  };
}

function queryResult<T>(getValue: () => T) {
  return {
    select() {
      return this;
    },
    lean() {
      return Promise.resolve(getValue());
    },
    sort() {
      return Promise.resolve(getValue());
    },
    then(resolve: (value: T) => unknown, reject?: (reason: unknown) => unknown) {
      return Promise.resolve(getValue()).then(resolve, reject);
    },
  };
}

interface TestOrder extends Record<string, unknown> {
  orderId: string;
  customerUid: string;
  status: string;
  total: number;
  razorpayOrderId: string;
  paymentEscrowId: string;
  paymentStatus: string;
  pendingLines?: Array<Record<string, unknown>>;
  paidAt?: Date;
  cancellationReason?: string;
  save(): Promise<void>;
}

function makeOrder(overrides: Partial<TestOrder> = {}): TestOrder {
  return {
    orderId: 'booking-1',
    customerUid: 'customer-1',
    status: 'awaiting_payment',
    total: 100,
    razorpayOrderId: 'rzp-order-1',
    paymentEscrowId: 'escrow-1',
    paymentStatus: 'pending',
    pendingLines: [{ packageSlug: 'cleaning', title: 'Cleaning' }],
    async save() {},
    ...overrides,
  };
}

const failedEscrow = {
  bookingOrderId: 'booking-1',
  razorpayOrderId: 'rzp-order-1',
  amount: '10000',
  currency: 'INR',
  status: 'cancelled',
  paymentStatus: 'failed',
};
const capturedEscrow = {
  ...failedEscrow,
  escrowId: 'escrow-1',
  status: 'held',
  paymentStatus: 'captured',
  razorpayPaymentId: 'pay-1',
};

test('abandonment requires definitive failed payment and retains original booking data', async () => {
  const order = makeOrder();
  let updateFilter: Record<string, unknown> | undefined;
  let updateDocument: Record<string, unknown> | undefined;
  const restores = [
    replaceMethod(BookingOrder, 'findOne', async () => order),
    replaceMethod(BookingOrder, 'findOneAndUpdate', async (filter: Record<string, unknown>, update: Record<string, unknown>) => {
      updateFilter = filter;
      updateDocument = update;
      return { ...order, status: 'cancelled' };
    }),
    replaceMethod(PaymentClient, 'verifyAndMarkUnpaidBookingAbandoned', async () => ({
      success: true,
      canAbandon: true,
      escrow: failedEscrow,
    })),
  ];

  try {
    const result = await abandonUnpaidBookingOrder('booking-1', 'customer-1');
    assert.equal(result.abandoned, true);
    assert.equal(updateFilter?.status, 'awaiting_payment');
    assert.deepEqual(updateFilter?.paidAt, { $exists: false });
    assert.deepEqual(updateFilter?.paymentStatus, { $ne: 'captured' });
    assert.equal((updateDocument?.$set as Record<string, unknown>).status, 'cancelled');
    assert.equal('pendingLines' in (updateDocument?.$set as object), false);
    assert.equal('BookingItems' in (updateDocument || {}), false);
  } finally {
    restores.reverse().forEach((restore) => restore());
  }
});

test('unresolved or captured payment cannot be abandoned', async () => {
  const order = makeOrder();
  let updateCalls = 0;
  const restores = [
    replaceMethod(BookingOrder, 'findOne', async () => order),
    replaceMethod(BookingOrder, 'findOneAndUpdate', async () => {
      updateCalls += 1;
      return null;
    }),
    replaceMethod(PaymentClient, 'verifyAndMarkUnpaidBookingAbandoned', async () => ({
      success: true,
      canAbandon: false,
      escrow: { ...failedEscrow, status: 'held', paymentStatus: 'captured' },
    })),
  ];

  try {
    const result = await abandonUnpaidBookingOrder('booking-1', 'customer-1');
    assert.equal(result.abandoned, false);
    assert.equal(updateCalls, 0);

    replaceMethod(PaymentClient, 'verifyAndMarkUnpaidBookingAbandoned', async () => ({
      success: true,
      canAbandon: false,
      escrow: { ...failedEscrow, status: 'pending', paymentStatus: 'authorized' },
    }));
    const unresolved = await abandonUnpaidBookingOrder('booking-1', 'customer-1');
    assert.equal(unresolved.abandoned, false);
    assert.equal(updateCalls, 0);
  } finally {
    restores.reverse().forEach((restore) => restore());
  }
});

test('payment lookup failure and a concurrent capture fail closed during abandonment', async () => {
  const order = makeOrder();
  let reads = 0;
  const restores = [
    replaceMethod(BookingOrder, 'findOne', async () => {
      reads += 1;
      return reads === 1 ? order : { ...order, status: 'payment_processing', paymentStatus: 'captured' };
    }),
    replaceMethod(BookingOrder, 'findOneAndUpdate', async () => null),
    replaceMethod(PaymentClient, 'verifyAndMarkUnpaidBookingAbandoned', async () => ({
      success: false,
      canAbandon: false,
    })),
  ];

  try {
    await assert.rejects(
      abandonUnpaidBookingOrder('booking-1', 'customer-1'),
      ServiceUnavailableError,
    );
    replaceMethod(PaymentClient, 'verifyAndMarkUnpaidBookingAbandoned', async () => ({
      success: true,
      canAbandon: false,
      escrow: failedEscrow,
    }));
    const result = await abandonUnpaidBookingOrder('booking-1', 'customer-1');
    assert.equal(result.abandoned, false);
    assert.equal(result.order.status, 'payment_processing');
  } finally {
    restores.reverse().forEach((restore) => restore());
  }
});

test('capture recovers an eligible cancelled checkout and duplicate callbacks do not rematerialize', async () => {
  const order = makeOrder({
    status: 'cancelled',
    cancellationReason: 'Payment not completed',
    paymentStatus: 'failed',
  });
  let items: Array<Record<string, unknown>> = [{ taskId: null }];
  const tasks = [{ _id: 'task-1' }];
  let materializeCount = 0;
  const restores = [
    replaceMethod(BookingOrder, 'findOne', async () => order),
    replaceMethod(PaymentClient, 'getEscrowByBookingOrderId', async () => capturedEscrow),
    replaceMethod(BookingOrder, 'findOneAndUpdate', async (
      filter: Record<string, unknown>,
      update: Record<string, unknown>,
    ) => {
      assert.equal(filter.status, order.status);
      Object.assign(order, update.$set);
      if (update.$unset) {
        delete (order as Record<string, unknown>).cancellationReason;
      }
      return order;
    }),
    replaceMethod(BookingItem, 'find', () => queryResult(() => items)),
    replaceMethod(Task, 'find', () => queryResult(() => tasks)),
    replaceMethod(PaymentClient, 'linkTaskToBookingEscrow', async () => ({ success: true })),
    replaceMethod(BookingService, 'materializeBookingTasks', async () => {
      materializeCount += 1;
      order.pendingLines = undefined;
      items = [{ taskId: 'task-1', skuSnapshot: { slug: 'cleaning' } }];
      return tasks;
    }),
  ];

  try {
    const callback = {
      bookingOrderId: 'booking-1',
      escrowId: 'escrow-1',
      razorpayOrderId: 'rzp-order-1',
      taskId: 'booknow-pending-booking-1',
      razorpayPaymentId: 'pay-1',
    };
    const first = await BookingService.onPaymentCaptured(callback);
    assert.equal(first.success, true);
    assert.equal(materializeCount, 1);
    assert.equal(order.status, 'assigning');

    const duplicate = await BookingService.onPaymentCaptured(callback);
    assert.equal(duplicate.success, true);
    assert.equal(materializeCount, 1);
  } finally {
    restores.reverse().forEach((restore) => restore());
  }
});

test('capture retries its atomic claim when abandonment wins the initial race', async () => {
  const order = makeOrder();
  let items: Array<Record<string, unknown>> = [{ taskId: null }];
  const tasks = [{ _id: 'task-1' }];
  let updateCalls = 0;
  const restores = [
    replaceMethod(BookingOrder, 'findOne', async () => order),
    replaceMethod(PaymentClient, 'getEscrowByBookingOrderId', async () => capturedEscrow),
    replaceMethod(BookingOrder, 'findOneAndUpdate', async (
      _filter: Record<string, unknown>,
      update: Record<string, unknown>,
    ) => {
      updateCalls += 1;
      if (updateCalls === 1) {
        Object.assign(order, {
          status: 'cancelled',
          cancellationReason: 'Payment not completed',
        });
        return null;
      }
      Object.assign(order, update.$set);
      if (update.$unset) delete order.cancellationReason;
      return order;
    }),
    replaceMethod(BookingItem, 'find', () => queryResult(() => items)),
    replaceMethod(Task, 'find', () => queryResult(() => tasks)),
    replaceMethod(PaymentClient, 'linkTaskToBookingEscrow', async () => ({ success: true })),
    replaceMethod(BookingService, 'materializeBookingTasks', async () => {
      order.pendingLines = undefined;
      items = [{ taskId: 'task-1', skuSnapshot: { slug: 'cleaning' } }];
      return tasks;
    }),
  ];

  try {
    const result = await BookingService.onPaymentCaptured({
      bookingOrderId: 'booking-1',
      escrowId: 'escrow-1',
      razorpayOrderId: 'rzp-order-1',
      taskId: 'booknow-pending-booking-1',
      razorpayPaymentId: 'pay-1',
    });
    assert.equal(result.success, true);
    assert.equal(updateCalls, 2);
    assert.equal(order.status, 'assigning');
  } finally {
    restores.reverse().forEach((restore) => restore());
  }
});

test('customer confirmation does not materialize an abandoned order before backend capture verification', async () => {
  const order = makeOrder({
    status: 'cancelled',
    cancellationReason: 'Payment not completed',
    paymentStatus: 'failed',
  });
  let captureCalls = 0;
  const restores = [
    replaceMethod(BookingOrder, 'findOne', async () => order),
    replaceMethod(PaymentClient, 'getEscrowByBookingOrderId', async () => ({
      ...failedEscrow,
      status: 'pending',
      paymentStatus: 'authorized',
    })),
    replaceMethod(BookingService, 'onPaymentCaptured', async () => {
      captureCalls += 1;
      return { success: true };
    }),
  ];

  try {
    await assert.rejects(
      BookingService.confirmPaymentForCustomer('booking-1', 'customer-1'),
      ServiceUnavailableError,
    );
    assert.equal(captureCalls, 0);
  } finally {
    restores.reverse().forEach((restore) => restore());
  }
});

test('customer confirmation recovers an abandoned order only after verified capture', async () => {
  const order = makeOrder({
    status: 'cancelled',
    cancellationReason: 'Payment not completed',
    paymentStatus: 'failed',
  });
  let captureParams: Record<string, unknown> | undefined;
  const restores = [
    replaceMethod(BookingOrder, 'findOne', async () => order),
    replaceMethod(PaymentClient, 'getEscrowByBookingOrderId', async () => ({
      ...failedEscrow,
      escrowId: 'escrow-1',
      status: 'held',
      paymentStatus: 'captured',
      razorpayPaymentId: 'pay-1',
    })),
    replaceMethod(BookingService, 'onPaymentCaptured', async (params: Record<string, unknown>) => {
      captureParams = params;
      return { success: true };
    }),
  ];

  try {
    const result = await BookingService.confirmPaymentForCustomer('booking-1', 'customer-1');
    assert.equal(result.success, true);
    assert.equal(captureParams?.razorpayOrderId, 'rzp-order-1');
    assert.equal(captureParams?.razorpayPaymentId, 'pay-1');
  } finally {
    restores.reverse().forEach((restore) => restore());
  }
});

test('missing booking items are recreated idempotently from retained package lines', async () => {
  const order = makeOrder({
    status: 'payment_processing',
    pendingLines: [
      {
        packageSlug: 'cleaning',
        categorySlug: 'cleaning',
        categoryLabel: 'Cleaning',
        taskCategory: 'Cleaning',
        pricingUnit: 'fixed',
        quantity: 1,
        lineTotal: 100,
        durationMinutes: 60,
        title: 'Cleaning',
        snapshotName: 'Cleaning',
        addonIds: [],
        packageScheduleStatus: 'pending',
      },
    ],
  });
  let items: Array<Record<string, unknown>> = [];
  let itemUpserts = 0;
  const restores = [
    replaceMethod(BookingItem, 'find', () => queryResult(() => items)),
    replaceMethod(BookingItem, 'findOneAndUpdate', async (_filter: unknown, update: Record<string, unknown>) => {
      itemUpserts += 1;
      const payload = update.$setOnInsert as Record<string, unknown>;
      const item = {
        ...payload,
        _id: 'item-1',
        async save() {},
      };
      items = [item];
      return item;
    }),
    replaceMethod(Task, 'findOne', () => queryResult(() => null)),
  ];

  try {
    const materializer = BookingService as unknown as {
      materializeBookingTasks(order: TestOrder): Promise<unknown[]>;
    };
    const result = await materializer.materializeBookingTasks(order);
    assert.deepEqual(result, []);
    assert.equal(itemUpserts, 1);
    assert.equal(items[0].checkoutLineIndex, 0);
    assert.equal(items[0].packageScheduleStatus, 'pending');
    assert.equal(order.pendingLines?.length, 1);
  } finally {
    restores.reverse().forEach((restore) => restore());
  }
});

test('missing booking data cannot be acknowledged as a successful capture', async () => {
  const order = makeOrder({
    status: 'payment_processing',
    pendingLines: undefined,
  });
  const restores = [
    replaceMethod(BookingOrder, 'findOne', async () => order),
    replaceMethod(PaymentClient, 'getEscrowByBookingOrderId', async () => capturedEscrow),
    replaceMethod(BookingOrder, 'findOneAndUpdate', async (_filter: unknown, update: Record<string, unknown>) => {
      Object.assign(order, update.$set);
      return order;
    }),
    replaceMethod(BookingItem, 'find', () => queryResult(() => [])),
  ];

  try {
    await assert.rejects(
      BookingService.onPaymentCaptured({
        bookingOrderId: 'booking-1',
        escrowId: 'escrow-1',
        razorpayOrderId: 'rzp-order-1',
        taskId: 'booknow-pending-booking-1',
      }),
    );
  } finally {
    restores.reverse().forEach((restore) => restore());
  }
});

test('capture for a missing BookingOrder returns an explicit unsuccessful result', async () => {
  const restore = replaceMethod(BookingOrder, 'findOne', async () => null);
  try {
    const result = await BookingService.onPaymentCaptured({
      bookingOrderId: 'missing',
      escrowId: 'escrow-1',
      razorpayOrderId: 'rzp-order-1',
      taskId: 'booknow-pending-missing',
    });
    assert.equal(result.success, false);
    assert.equal(result.error, 'Booking not found');
  } finally {
    restore();
  }
});

test('database failure during capture state transition is surfaced', async () => {
  const order = makeOrder();
  const restores = [
    replaceMethod(BookingOrder, 'findOne', async () => order),
    replaceMethod(PaymentClient, 'getEscrowByBookingOrderId', async () => capturedEscrow),
    replaceMethod(BookingOrder, 'findOneAndUpdate', async () => {
      throw new Error('database unavailable');
    }),
  ];

  try {
    await assert.rejects(
      BookingService.onPaymentCaptured({
        bookingOrderId: 'booking-1',
        escrowId: 'escrow-1',
        razorpayOrderId: 'rzp-order-1',
        taskId: 'booknow-pending-booking-1',
      }),
      /database unavailable/,
    );
  } finally {
    restores.reverse().forEach((restore) => restore());
  }
});

test('database failure while loading booking items is surfaced for callback retry', async () => {
  const order = makeOrder();
  const restores = [
    replaceMethod(BookingOrder, 'findOne', async () => order),
    replaceMethod(PaymentClient, 'getEscrowByBookingOrderId', async () => capturedEscrow),
    replaceMethod(BookingOrder, 'findOneAndUpdate', async (
      _filter: unknown,
      update: Record<string, unknown>,
    ) => {
      Object.assign(order, update.$set);
      return order;
    }),
    replaceMethod(BookingItem, 'find', () => {
      throw new Error('MongoDB unavailable');
    }),
  ];

  try {
    await assert.rejects(
      BookingService.onPaymentCaptured({
        bookingOrderId: 'booking-1',
        escrowId: 'escrow-1',
        razorpayOrderId: 'rzp-order-1',
        taskId: 'booknow-pending-booking-1',
      }),
      /MongoDB unavailable/,
    );
  } finally {
    restores.reverse().forEach((restore) => restore());
  }
});

test('failed capture callback result is returned as non-success HTTP status', async () => {
  const restore = replaceMethod(BookingService, 'onPaymentCaptured', async () => ({
    success: false,
    error: 'Booking not found',
  }));
  let statusCode = 200;
  let responseBody: Record<string, unknown> | undefined;
  const response = {
    status(code: number) {
      statusCode = code;
      return this;
    },
    json(body: Record<string, unknown>) {
      responseBody = body;
      return this;
    },
  };

  try {
    await BookingController.paymentCaptured(
      {
        body: {
          bookingOrderId: 'missing',
          escrowId: 'escrow-1',
          razorpayOrderId: 'rzp-order-1',
          taskId: 'booknow-pending-missing',
        },
      } as Request,
      response as Response,
    );
    assert.equal(statusCode, 503);
    assert.equal(responseBody?.success, false);
  } finally {
    restore();
  }
});
