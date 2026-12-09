import assert from 'node:assert/strict';
import test from 'node:test';
import BookingItem from '../models/BookingItem';
import BookingOrder from '../models/BookingOrder';
import Task from '../models/Task';
import { PaymentClient } from '../services/PaymentClient';
import { BookingService } from '../services/BookingService';
import { ProfileUtils } from '../utils/ProfileUtils';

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

function queryResult<T>(value: T) {
  return {
    select() {
      return this;
    },
    lean() {
      return Promise.resolve(value);
    },
    sort() {
      return this;
    },
    limit() {
      return this;
    },
    exec() {
      return Promise.resolve(value);
    },
  };
}

function makeEscrow(overrides: Record<string, unknown> = {}) {
  return {
    escrowId: 'escrow-current',
    bookingOrderId: 'booking-1',
    taskId: 'task-1',
    posterUid: 'customer-1',
    status: 'held',
    paymentStatus: 'captured',
    currency: 'INR',
    amountInRupees: 469,
    razorpayOrderId: 'rzp-order-current',
    razorpayPaymentId: 'pay_current',
    ...overrides,
  };
}

test('links the verified destination escrow when the booking payment reference is stale', async () => {
  const order = {
    orderId: 'booking-1',
    customerUid: 'customer-1',
    customerProfileId: 'profile-1',
    operationsCreated: true,
    status: 'assigning',
    total: 469,
    subtotal: 397.46,
    paymentEscrowId: 'escrow-stale',
    razorpayOrderId: 'rzp-order-stale',
    razorpayPaymentId: 'pay_current',
    paidAt: new Date('2026-12-07T12:00:00.000Z'),
    async save() {},
  };
  const task = { _id: 'task-1', bookingOrderId: 'booking-1' };
  const escrow = makeEscrow();
  let linkParams: Record<string, unknown> | undefined;
  const restores = [
    replaceMethod(BookingOrder, 'findOne', () => queryResult(order)),
    replaceMethod(Task, 'find', () => queryResult([task])),
    replaceMethod(Task, 'updateMany', async () => ({ matchedCount: 1 })),
    replaceMethod(BookingItem, 'find', () => queryResult([])),
    replaceMethod(PaymentClient, 'getEscrowByRazorpayPaymentId', async () => escrow),
    replaceMethod(PaymentClient, 'getEscrowByBookingOrderId', async () => null),
    replaceMethod(PaymentClient, 'getEscrowByEscrowId', async () => null),
    replaceMethod(PaymentClient, 'linkExistingOperationsBookingEscrow', async (params: Record<string, unknown>) => {
      linkParams = params;
      return { success: true, escrow };
    }),
    replaceMethod(PaymentClient, 'linkTaskToBookingEscrow', async () => ({ success: true })),
  ];

  try {
    const result = await BookingService.linkOperationsBookingPayment({
      orderId: 'booking-1',
      paymentReference: 'pay_current',
      linkedByAdminId: 'admin-1',
    });

    assert.equal(result.escrow.escrowId, 'escrow-current');
    assert.equal(linkParams?.replaceDestinationEscrowId, undefined);
    assert.equal(order.paymentEscrowId, 'escrow-current');
    assert.equal(order.razorpayPaymentId, 'pay_current');
  } finally {
    restores.reverse().forEach((restore) => restore());
  }
});

test('lists existing task links before moving a payment to another booking', async () => {
  const destinationTask = {
    _id: '507f1f77bcf86cd799439011',
    bookingOrderId: 'booking-new',
  };
  const sourceTask = {
    _id: '507f1f77bcf86cd799439012',
    title: 'Old plumbing task',
    bookingOrderId: 'booking-old',
  };
  const order = {
    orderId: 'booking-new',
    customerUid: 'customer-1',
    operationsCreated: true,
  };
  const escrow = makeEscrow({
    bookingOrderId: 'booking-old',
    taskId: sourceTask._id,
  });
  const restores = [
    replaceMethod(BookingOrder, 'findOne', () => queryResult(order)),
    replaceMethod(Task, 'find', (filter: Record<string, unknown>) =>
      queryResult(
        filter.bookingOrderId === 'booking-new'
          ? [destinationTask]
          : [sourceTask],
      ),
    ),
    replaceMethod(PaymentClient, 'getEscrowByRazorpayPaymentId', async () => escrow),
  ];

  try {
    const result = await BookingService.getOperationsBookingPaymentLinks({
      orderId: 'booking-new',
      paymentReference: 'pay_current',
    });
    assert.deepEqual(result.linkedTasks, [
      {
        taskId: sourceTask._id,
        title: sourceTask.title,
        bookingOrderId: 'booking-old',
      },
    ]);
  } finally {
    restores.reverse().forEach((restore) => restore());
  }
});

test('moves a confirmed captured payment and clears its old booking and task links', async () => {
  const destinationTask = {
    _id: '507f1f77bcf86cd799439011',
    bookingOrderId: 'booking-new',
    title: 'New task',
  };
  const sourceTask = {
    _id: '507f1f77bcf86cd799439012',
    bookingOrderId: 'booking-old',
  };
  const order = {
    orderId: 'booking-new',
    customerUid: 'customer-1',
    customerProfileId: 'profile-1',
    operationsCreated: true,
    status: 'awaiting_payment',
    total: 469,
    subtotal: 397.46,
    async save() {},
  };
  const sourceOrder = {
    _id: '507f1f77bcf86cd799439013',
    orderId: 'booking-old',
    customerUid: 'customer-1',
    status: 'assigned',
    total: 469,
    paymentEscrowId: 'escrow-current',
    paidAt: new Date('2026-12-07T12:00:00.000Z'),
  };
  const escrow = makeEscrow({
    bookingOrderId: 'booking-old',
    taskId: sourceTask._id,
    amountInRupees: 469,
  });
  let taskFindCount = 0;
  let linkParams: Record<string, unknown> | undefined;
  let sourceOrderUpdate: Record<string, any> | undefined;
  const taskUpdates: Array<Record<string, any>> = [];
  const restores = [
    replaceMethod(BookingOrder, 'findOne', () => queryResult(order)),
    replaceMethod(BookingOrder, 'find', () => queryResult([sourceOrder])),
    replaceMethod(BookingOrder, 'updateOne', async (_filter: unknown, update: unknown) => {
      sourceOrderUpdate = update as Record<string, any>;
      return { matchedCount: 1 };
    }),
    replaceMethod(Task, 'find', () =>
      queryResult(taskFindCount++ === 0 ? [destinationTask] : [sourceTask]),
    ),
    replaceMethod(Task, 'updateMany', async (filter: unknown, update: unknown) => {
      taskUpdates.push({ filter, update });
      return { matchedCount: 1 };
    }),
    replaceMethod(BookingItem, 'find', () => queryResult([])),
    replaceMethod(PaymentClient, 'getEscrowByRazorpayPaymentId', async () => escrow),
    replaceMethod(
      PaymentClient,
      'linkExistingOperationsBookingEscrow',
      async (params: Record<string, unknown>) => {
        linkParams = params;
        return { success: true, escrow };
      },
    ),
    replaceMethod(PaymentClient, 'linkTaskToBookingEscrow', async () => ({ success: true })),
  ];

  try {
    await BookingService.linkOperationsBookingPayment({
      orderId: 'booking-new',
      paymentReference: 'pay_current',
      reassignExistingTask: true,
      linkedByAdminId: 'admin-1',
    });

    assert.equal(linkParams?.allowOrphanedCapturedPayment, true);
    assert.equal(sourceOrderUpdate?.$unset?.paymentEscrowId, 1);
    assert.equal(sourceOrderUpdate?.$unset?.razorpayPaymentId, 1);
    assert.equal(sourceOrderUpdate?.$unset?.paidAt, 1);
    assert.equal(
      taskUpdates.some(
        (update) =>
          update.filter?._id?.$in?.includes(sourceTask._id) &&
          update.update?.$set?.operationsPaymentStatus === 'pending',
      ),
      true,
    );
  } finally {
    restores.reverse().forEach((restore) => restore());
  }
});

test('preserves the Razorpay payment ID when linking a pending escrow found by payment reference', async () => {
  const order = {
    orderId: 'booking-1',
    customerUid: 'customer-1',
    customerProfileId: 'profile-1',
    operationsCreated: true,
    status: 'assigning',
    total: 553.42,
    subtotal: 469,
    async save() {},
  };
  const task = { _id: 'task-1', bookingOrderId: 'booking-1' };
  const escrow = makeEscrow({
    bookingOrderId: 'booking-1',
    taskId: 'booknow-pending-booking-1',
    status: 'pending',
    paymentStatus: 'pending',
    amountInRupees: 553.42,
    razorpayPaymentId: null,
  });
  let linkParams: Record<string, unknown> | undefined;
  const restores = [
    replaceMethod(BookingOrder, 'findOne', () => queryResult(order)),
    replaceMethod(Task, 'find', () => queryResult([task])),
    replaceMethod(Task, 'updateMany', async () => ({ matchedCount: 1 })),
    replaceMethod(BookingItem, 'find', () => queryResult([])),
    replaceMethod(PaymentClient, 'getEscrowByRazorpayPaymentId', async () => escrow),
    replaceMethod(PaymentClient, 'getEscrowByBookingOrderId', async () => null),
    replaceMethod(PaymentClient, 'getEscrowByEscrowId', async () => null),
    replaceMethod(
      PaymentClient,
      'linkExistingOperationsBookingEscrow',
      async (params: Record<string, unknown>) => {
        linkParams = params;
        return {
          success: true,
          escrow: { ...escrow, razorpayPaymentId: 'pay_current', paymentStatus: 'captured', status: 'held' },
        };
      },
    ),
    replaceMethod(PaymentClient, 'linkTaskToBookingEscrow', async () => ({ success: true })),
  ];

  try {
    await BookingService.linkOperationsBookingPayment({
      orderId: 'booking-1',
      paymentReference: 'pay_current',
      linkedByAdminId: 'admin-1',
    });

    assert.equal(linkParams?.escrowId, 'pay_current');
  } finally {
    restores.reverse().forEach((restore) => restore());
  }
});

test('still blocks an unverified payment when destination payment state exists', async () => {
  const order = {
    orderId: 'booking-1',
    customerUid: 'customer-1',
    operationsCreated: true,
    status: 'assigning',
    total: 469,
    paymentEscrowId: 'escrow-stale',
    razorpayPaymentId: 'pay_other',
    paidAt: new Date('2026-12-07T12:00:00.000Z'),
  };
  const restores = [
    replaceMethod(BookingOrder, 'findOne', () => queryResult(order)),
    replaceMethod(Task, 'find', () => queryResult([{ _id: 'task-1' }])),
    replaceMethod(BookingItem, 'find', () => queryResult([])),
    replaceMethod(
      PaymentClient,
      'getEscrowByRazorpayPaymentId',
      async () =>
        makeEscrow({
          bookingOrderId: 'booking-other',
          taskId: 'task-other',
        }),
    ),
    replaceMethod(PaymentClient, 'getEscrowByEscrowId', async () => null),
  ];

  try {
    await assert.rejects(
      BookingService.linkOperationsBookingPayment({
        orderId: 'booking-1',
        paymentReference: 'pay_current',
        linkedByAdminId: 'admin-1',
      }),
      /Destination booking payment could not be verified as pending/,
    );
  } finally {
    restores.reverse().forEach((restore) => restore());
  }
});

test('verifies a Razorpay payment when an assigning booking has no stored payment references', async () => {
  const order = {
    orderId: 'booking-1',
    customerUid: 'customer-1',
    customerProfileId: 'profile-1',
    operationsCreated: true,
    status: 'assigning',
    total: 553.42,
    subtotal: 469,
    async save() {},
  };
  const task = { _id: 'task-1', bookingOrderId: 'booking-1' };
  const escrow = makeEscrow({ amountInRupees: 553.42 });
  let verifiedPaymentId: string | undefined;
  let verifiedAmount: number | undefined;
  const restores = [
    replaceMethod(BookingOrder, 'findOne', () => queryResult(order)),
    replaceMethod(Task, 'find', () => queryResult([task])),
    replaceMethod(Task, 'updateMany', async () => ({ matchedCount: 1 })),
    replaceMethod(BookingItem, 'find', () => queryResult([])),
    replaceMethod(ProfileUtils, 'getByProfileId', async () => ({
      email: 'customer@example.test',
      phone: '9999999999',
    })),
    replaceMethod(PaymentClient, 'getEscrowByRazorpayPaymentId', async () => null),
    replaceMethod(PaymentClient, 'getEscrowByBookingOrderId', async () => null),
    replaceMethod(PaymentClient, 'getEscrowByEscrowId', async () => null),
    replaceMethod(
      PaymentClient,
      'verifyCapturedBookingPayment',
      async (params: { razorpayPaymentId: string; amount: number }) => {
        verifiedPaymentId = params.razorpayPaymentId;
        verifiedAmount = params.amount;
        return { success: true };
      },
    ),
    replaceMethod(
      PaymentClient,
      'createBookingEscrowFromCapturedPayment',
      async () => ({
        success: true,
        escrow,
        order: { id: escrow.razorpayOrderId },
      }),
    ),
    replaceMethod(PaymentClient, 'linkTaskToBookingEscrow', async () => ({ success: true })),
  ];

  try {
    const result = await BookingService.linkOperationsBookingPayment({
      orderId: 'booking-1',
      paymentReference: 'pay_current',
      linkedByAdminId: 'admin-1',
    });

    assert.equal(verifiedPaymentId, 'pay_current');
    assert.equal(verifiedAmount, 553.42);
    assert.equal(result.escrow.escrowId, 'escrow-current');
    assert.equal('paymentEscrowId' in order, true);
  } finally {
    restores.reverse().forEach((restore) => restore());
  }
});
