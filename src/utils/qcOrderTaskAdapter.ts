import mongoose from 'mongoose';
import logger from '../config/logger';
import { QcDatabase } from '../config/qcDatabase';
import { QC_DEFAULT_DELIVERY_FEE_INR } from '../constants/quickCommerce';

export function unassignedQcOrderFilter(): Record<string, unknown> {
  const noAssignmentValue = { $in: [null, ''] };
  return {
    partnerId: noAssignmentValue,
    assigneeId: noAssignmentValue,
    partnerUid: noAssignmentValue,
    assigneeUid: noAssignmentValue,
    'assignedTo.userId': noAssignmentValue,
    'assignedTo.profileId': noAssignmentValue,
    assignmentStatus: { $in: ['pending', 'PENDING', '', null] },
  };
}

const QC_AVAILABLE_ORDER_STATUSES = [
  'PAID',
  'PLACED',
  'CONFIRMED',
  'PENDING_ACCEPT',
  'ACCEPTED',
  'OPEN',
  'open',
];

const QC_TERMINAL_ORDER_STATUSES = new Set([
  'CANCELLED',
  'FAILED',
  'DELIVERED',
  'COMPLETED',
]);

const QC_TERMINAL_FULFILLMENT_STATUSES = new Set([
  'CANCELLED',
  'FAILED',
  'COMPLETED',
  'REJECTED',
]);

const QC_TERMINAL_FULFILLMENT_STATUS_PATTERN =
  /^(CANCELLED|FAILED|COMPLETED|REJECTED|IN_TRANSIT|OUT_FOR_DELIVERY|HANDED_OVER|PICKED_UP)$/i;

const QC_PICKUP_STARTED_STATUSES = new Set([
  'STARTED',
  'IN_PROGRESS',
  'IN_TRANSIT',
  'OUT_FOR_DELIVERY',
  'HANDED_OVER',
  'PICKED_UP',
]);

const QC_PICKUP_STARTED_FULFILLMENT_STATUSES = new Set([
  'IN_TRANSIT',
  'OUT_FOR_DELIVERY',
  'HANDED_OVER',
  'PICKED_UP',
]);

interface QcOrderAssignmentState {
  status?: unknown;
  fulfillmentStatus?: unknown;
  assignmentStatus?: unknown;
  fulfillmentEvents?: unknown;
  executionPhase?: unknown;
  onTheWayAt?: unknown;
  pickedUpAt?: unknown;
  scannedAt?: unknown;
  customerTransitStartedAt?: unknown;
  partnerId?: unknown;
  assigneeId?: unknown;
  partnerUid?: unknown;
  assigneeUid?: unknown;
  partnerAcceptedAt?: unknown;
  confirmed?: unknown;
  assignedTo?: {
    userId?: unknown;
    profileId?: unknown;
  } | null;
}

function hasQcOrderAssignment(order: QcOrderAssignmentState): boolean {
  return [
    order.partnerId,
    order.assigneeId,
    order.partnerUid,
    order.assigneeUid,
    order.assignedTo?.userId,
    order.assignedTo?.profileId,
  ].some((value) => value !== null && value !== undefined && String(value).trim() !== '');
}

export function isTerminalQcOrder(order: QcOrderAssignmentState): boolean {
  const status = String(order.status || '').toUpperCase();
  const fulfillmentStatus = String(order.fulfillmentStatus || '').toUpperCase();
  return (
    QC_TERMINAL_ORDER_STATUSES.has(status) ||
    QC_TERMINAL_FULFILLMENT_STATUSES.has(fulfillmentStatus)
  );
}

export function isQcOrderPastPickupOrHandover(order: QcOrderAssignmentState): boolean {
  const status = String(order.status || '').toUpperCase();
  const fulfillmentStatus = String(order.fulfillmentStatus || '').toUpperCase();
  const executionPhase = String(order.executionPhase || '').toUpperCase();
  const hasPickupTimestamp = [
    order.onTheWayAt,
    order.pickedUpAt,
    order.scannedAt,
    order.customerTransitStartedAt,
  ].some((value) => value !== null && value !== undefined && value !== '');
  const hasPickupEvent =
    Array.isArray(order.fulfillmentEvents) &&
    order.fulfillmentEvents.some((event) => {
      if (!event || typeof event !== 'object' || Array.isArray(event)) return false;
      const action = String((event as { action?: unknown }).action || '').toUpperCase();
      return action === 'PICKED_UP' || action === 'HANDED_OVER';
    });

  return (
    QC_PICKUP_STARTED_STATUSES.has(status) ||
    QC_PICKUP_STARTED_FULFILLMENT_STATUSES.has(fulfillmentStatus) ||
    executionPhase === 'ON_THE_WAY' ||
    hasPickupTimestamp ||
    hasPickupEvent
  );
}

export function qcFulfillmentStatusAfterUnassignment(
  order: QcOrderAssignmentState,
): string {
  const fulfillmentStatus = String(order.fulfillmentStatus || '').toUpperCase();
  const partnerHasAccepted = Boolean(order.partnerAcceptedAt || order.confirmed);
  if (fulfillmentStatus === 'ACCEPTED' && partnerHasAccepted) {
    return 'PENDING_ACCEPT';
  }
  return fulfillmentStatus || 'PENDING_ACCEPT';
}

export function qcFulfillmentStatusAfterPartnerAssignment(
  order: QcOrderAssignmentState,
): string {
  const fulfillmentStatus = String(order.fulfillmentStatus || '').toUpperCase();
  return ['PREPARING', 'READY'].includes(fulfillmentStatus)
    ? fulfillmentStatus
    : 'PENDING_ACCEPT';
}

export function qcFulfillmentStatusAfterPartnerAcceptance(
  currentFulfillmentStatus: unknown,
): string {
  const fulfillmentStatus = String(currentFulfillmentStatus || '').toUpperCase();
  return ['PENDING_ACCEPT', 'ACCEPTED'].includes(fulfillmentStatus)
    ? 'ACCEPTED'
    : fulfillmentStatus || 'ACCEPTED';
}

export function isQcOrderAvailableForAssignment(order: QcOrderAssignmentState): boolean {
  const status = String(order.status || '').toUpperCase();
  const assignmentStatus = String(order.assignmentStatus || '').toLowerCase();

  return (
    !isTerminalQcOrder(order) &&
    !isQcOrderPastPickupOrHandover(order) &&
    QC_AVAILABLE_ORDER_STATUSES.includes(status) &&
    !hasQcOrderAssignment(order) &&
    (assignmentStatus === '' || assignmentStatus === 'pending')
  );
}

export function normalizeQcCity(city: unknown): string {
  return String(city || '')
    .trim()
    .toLowerCase()
    .replace(/[.,]/g, '')
    .replace(/\s+/g, ' ');
}

export function isSameQcCity(firstCity: unknown, secondCity: unknown): boolean {
  const first = normalizeQcCity(firstCity);
  const second = normalizeQcCity(secondCity);
  return Boolean(first && second && first === second);
}

export function isQcOrderWithinAvailableRadiusOrSameCity(
  distanceKm: number | null,
  partnerCity: unknown,
  shopCity: unknown,
  maxDistanceKm: number,
): boolean {
  if (distanceKm !== null) {
    return Number.isFinite(distanceKm) && distanceKm <= maxDistanceKm;
  }
  return isSameQcCity(partnerCity, shopCity);
}

export function canNotifyQcPartnerWithCityFallback(
  distanceKm: number | null,
  partnerCity: unknown,
  shopCity: unknown,
  eligibilityReasons: string[],
): boolean {
  const locationReasons = new Set([
    'Partner GPS coordinates are missing or invalid',
    'Shop coordinates are missing or invalid',
  ]);
  return (
    distanceKm === null &&
    isSameQcCity(partnerCity, shopCity) &&
    eligibilityReasons.length > 0 &&
    eligibilityReasons.every((reason) => locationReasons.has(reason))
  );
}

export function isQcOrderAvailableForReassignment(
  order: QcOrderAssignmentState,
): boolean {
  const status = String(order.status || '').toUpperCase();
  const assignmentStatus = String(order.assignmentStatus || '').toLowerCase();

  return (
    !isTerminalQcOrder(order) &&
    !isQcOrderPastPickupOrHandover(order) &&
    status === 'ASSIGNED' &&
    hasQcOrderAssignment(order) &&
    (assignmentStatus === '' || assignmentStatus === 'assigned')
  );
}

export function availableQcOrderFilter(): Record<string, unknown> {
  const noPickupTimestamp = { $in: [null, ''] };
  return {
    ...unassignedQcOrderFilter(),
    status: { $in: QC_AVAILABLE_ORDER_STATUSES },
    fulfillmentStatus: { $not: QC_TERMINAL_FULFILLMENT_STATUS_PATTERN },
    executionPhase: { $not: /^ON_THE_WAY$/i },
    onTheWayAt: noPickupTimestamp,
    pickedUpAt: noPickupTimestamp,
    scannedAt: noPickupTimestamp,
    customerTransitStartedAt: noPickupTimestamp,
    $nor: [
      {
        fulfillmentEvents: {
          $elemMatch: {
            action: { $in: ['PICKED_UP', 'HANDED_OVER'] },
          },
        },
      },
    ],
  };
}

export function buildQcOrderUnassignmentFields(
  order: Record<string, any>,
  reason: string,
  now: Date = new Date(),
  unassignedByUid?: string,
): Record<string, any> {
  const attempts = Array.isArray(order.assignmentAttempts)
    ? order.assignmentAttempts.map((attempt: Record<string, any>) => ({ ...attempt }))
    : [];
  const partnerId =
    order.partnerId || order.assigneeId || order.assignedTo?.profileId || order.assignedTo?.userId;
  const partnerUid =
    order.partnerUid || order.assigneeUid || order.assignedTo?.userId;
  const partnerName =
    order.partnerName ||
    order.assigneeName ||
    order.assignedHelperName ||
    order.assignedToName ||
    order.assignedTo?.name ||
    null;
  const isAssigned = Boolean(
    partnerId ||
      partnerUid ||
      order.assignedAt ||
    order.assignedTo?.name ||
    order.assignedHelperName ||
    order.assignedToName ||
    order.assigneeName ||
    order.partnerName ||
      String(order.assignmentStatus || '').toLowerCase() === 'assigned' ||
      String(order.status || '').toLowerCase() === 'assigned',
  );

  if (isAssigned) {
    let activeAttemptIndex = -1;
    for (let index = attempts.length - 1; index >= 0; index -= 1) {
      const attempt = attempts[index];
      const active = attempt.status === 'assigned' || attempt.status === 'accepted';
      const samePartner =
        (!partnerUid && !partnerId) ||
        (partnerUid && String(attempt.partnerUid || '') === String(partnerUid)) ||
        (partnerId && String(attempt.partnerId || '') === String(partnerId));
      if (active && samePartner) {
        activeAttemptIndex = index;
        break;
      }
    }

    if (activeAttemptIndex >= 0) {
      attempts[activeAttemptIndex] = {
        ...attempts[activeAttemptIndex],
        status: 'unassigned',
        cancelledAt: now,
        cancellationReason: reason,
        cancelledByUid: unassignedByUid || null,
      };
    } else {
      attempts.push({
        attempt: attempts.length + 1,
        partnerId: partnerId || null,
        partnerUid: partnerUid || null,
        partnerName,
        partnerPhone: order.partnerPhone || order.assignedTo?.phone || null,
        assignedAt: order.assignedAt || order.assignedTo?.assignedAt || now,
        status: 'unassigned',
        cancelledAt: now,
        cancellationReason: reason,
        cancelledByUid: unassignedByUid || null,
      });
    }
  }

  return {
    partnerId: null,
    partnerUid: null,
    partnerName: null,
    partnerPhone: null,
    assigneeId: null,
    assigneeUid: null,
    assigneeName: null,
    assignedHelperName: null,
    assignedToName: null,
    assignedTo: null,
    assignedAt: null,
    partnerAcceptedAt: null,
    assignmentStatus: 'pending',
    assignmentAttempts: attempts,
    confirmed: false,
    confirmedAt: null,
    confirmed_at: null,
    status: 'open',
    fulfillmentStatus: qcFulfillmentStatusAfterUnassignment(order),
    updatedAt: now,
  };
}

/**
 * Normalizes a raw customerorders document into an ITask-compatible shape
 * so that all task endpoints, workflows, and mobile screens handle Quick Commerce works
 * identically to Book Now tasks.
 */
export function normalizeQcOrderToTask(order: Record<string, any>): Record<string, any> {
  if (!order) return order;

  const orderIdStr = String(order._id);
  const deliveryFee = (order.deliveryFeePaise ?? 0) / 100;
  const totalAmount = (order.amountPaise ?? (order.amount ? order.amount * 100 : 0)) / 100;
  const budgetAmount =
    typeof order.budget === 'object' && order.budget?.amount
      ? order.budget.amount
      : typeof order.budget === 'object' && order.budget?.max
        ? order.budget.max
          : deliveryFee > 0
          ? deliveryFee
          : QC_DEFAULT_DELIVERY_FEE_INR;

  let customerCoordinates: [number, number] | undefined = undefined;
  if (order.location?.coordinates && Array.isArray(order.location.coordinates)) {
    customerCoordinates = order.location.coordinates;
  } else if (order.address?.coordinates && Array.isArray(order.address.coordinates)) {
    customerCoordinates = order.address.coordinates;
  }

  const customerAddress =
    order.location?.address ||
    [order.address?.line1, order.address?.line2, order.address?.city, order.address?.state, order.address?.pinCode]
      .filter(Boolean)
      .join(', ') ||
    '6-6-7, B-57-7, Thagarapuvalasa, Andhra Pradesh 531162';

  const customerName = order.address?.name || order.customerName || 'Testing User';

  const shopName = order.shopName || 'ABC Supermarket';
  const shopAddress = order.shopAddress || '6-6-7, Main Road, Thagarapuvalasa, Andhra Pradesh 531162';
  const shopCoordinates = order.shopCoordinates || [83.3650814, 18.5717122];

  const itemsList = Array.isArray(order.items)
    ? order.items.map((i: any) => ({
        name: i.name || 'Item',
        unit: i.unit || 'pcs',
        quantity: i.quantity || 1,
        unitPricePaise: i.unitPricePaise || 0,
        lineTotalPaise: i.lineTotalPaise || 0,
        imageUrl: i.imageUrl || '',
      }))
    : [];

  const itemsSummary = itemsList.map((i: any) => `${i.quantity}x ${i.name}`).join(', ');

  const orderNum = order.orderNumber ? String(order.orderNumber).replace(/^#/, '') : orderIdStr.slice(-5);
  const title = order.title || 'Quick Commerce Order';
  const description =
    order.description ||
    (itemsSummary
      ? `Quick commerce delivery: ${itemsSummary}`
      : `Quick commerce delivery #${orderNum}`);

  // Resolve status to TaskStatus enum
  let status = order.status || 'assigned';
  const hasPartnerAssigned = Boolean(
    order.assigneeId ||
      order.partnerId ||
      order.assignedTo?.userId ||
      order.assignedTo?.profileId ||
      order.assigneeUid ||
      order.partnerUid,
  );

  if (
    [
      'PAID',
      'PLACED',
      'CONFIRMED',
      'PENDING_ACCEPT',
      'ACCEPTED',
      'PREPARING',
      'READY',
    ].includes(status)
  ) {
    status = hasPartnerAssigned ? 'assigned' : 'open';
  } else if (status === 'HANDED_OVER' || status === 'OUT_FOR_DELIVERY') {
    status = 'in_progress';
  } else if (status === 'DELIVERED') {
    status = 'completed';
  }

  const assigneeProfileId =
    order.assigneeId ||
    order.partnerId ||
    (order.assignedTo?.profileId
      ? mongoose.Types.ObjectId.isValid(order.assignedTo.profileId)
        ? new mongoose.Types.ObjectId(order.assignedTo.profileId)
        : order.assignedTo.profileId
      : null);

  const assigneeUid =
    order.assigneeUid ||
    order.partnerUid ||
    order.assignedTo?.userId ||
    null;

  const requesterProfileId =
    order.requesterId ||
    (order.userId && mongoose.Types.ObjectId.isValid(order.userId)
      ? new mongoose.Types.ObjectId(order.userId)
      : null);

  const city = order.address?.city || order.location?.city || order.shopCity || 'Thagarapuvalasa';

  return {
    _id: order._id,
    id: orderIdStr,
    title,
    description,
    category: 'delivery',
    categorySlug: 'quick_commerce',
    categoryLabel: 'Quick Commerce',
    subcategory: 'quick_commerce_delivery',
    status,
    budget: {
      min: budgetAmount,
      max: budgetAmount,
      currency: 'INR',
      amount: budgetAmount,
      type: 'fixed',
    },
    location: {
      type: 'Point',
      coordinates: customerCoordinates || [83.3641136, 18.5723811],
      address: customerAddress,
      city,
      locality: city,
      taskArea: order.location?.taskArea || order.address?.area || city,
    },
    scheduledDate: (() => {
      const placedEvent = Array.isArray(order.fulfillmentEvents)
        ? order.fulfillmentEvents.find((e: any) => e?.action === 'PLACED')
        : null;
      return (
        placedEvent?.at ||
        order.confirmedAt ||
        order.confirmed_at ||
        order.placedAt ||
        order.paidAt ||
        order.scheduledDate ||
        order.createdAt ||
        new Date()
      );
    })(),
    scheduledTimeStart:
      order.scheduledTimeStart ||
      (() => {
        const placedEvent = Array.isArray(order.fulfillmentEvents)
          ? order.fulfillmentEvents.find((e: any) => e?.action === 'PLACED')
          : null;
        const placedDate =
          placedEvent?.at ||
          order.confirmedAt ||
          order.confirmed_at ||
          order.placedAt ||
          order.paidAt ||
          order.scheduledDate ||
          order.createdAt ||
          new Date();
        return new Date(placedDate).toLocaleTimeString('en-IN', {
          hour: 'numeric',
          minute: '2-digit',
          hour12: true,
          timeZone: 'Asia/Kolkata',
        });
      })(),
    scheduledTimeEnd: order.scheduledTimeEnd || '',
    dateOption: 'specific',
    urgency: order.urgency || 'urgent',
    priority: order.priority || 'high',
    bookingSource: 'quick_commerce',
    bookingOrderId: order.bookingOrderId || orderNum,
    bookingItemId:
      order.bookingItemId ||
      (order.items?.[0]?._id ? String(order.items[0]._id) : orderIdStr),
    requesterId: requesterProfileId,
    requesterUid: order.requesterUid || order.userId || 'system_qc',
    requesterName: customerName,
    assigneeId: assigneeProfileId,
    assigneeUid,
    partnerId: assigneeProfileId,
    partnerUid: assigneeUid,
    assignedHelperName: order.assignedHelperName || order.assignedTo?.name || null,
    assignedToName: order.assignedToName || order.assignedTo?.name || null,
    assigneeName: order.assigneeName || order.assignedTo?.name || null,
    assignedAt: order.assignedAt || order.assignedTo?.assignedAt || order.createdAt,
    assignmentStatus: order.assignmentStatus || (assigneeProfileId ? 'assigned' : 'pending'),
    confirmed: Boolean(order.confirmed),
    confirmedAt: order.confirmedAt || order.confirmed_at || null,
    confirmed_at: order.confirmedAt || order.confirmed_at || null,
    // Customer live journey uses explicit executionPhase from start-otp/send + mark-arrived.
    // Do not infer on_the_way/arrived from Book Now lead statuses (started = to store, in_progress = picked up).
    executionPhase:
      order.executionPhase ||
      (order.arrivedAt ? 'arrived' : order.onTheWayAt ? 'on_the_way' : 'assigned'),
    journeyStarted: order.journeyStarted,
    onTheWayAt: order.onTheWayAt,
    arrivedAt: order.arrivedAt,
    startOtp: order.startOtp,
    startedAt: order.startedAt,
    inProgressAt: order.inProgressAt,
    reviewAt: order.reviewAt,
    completedAt: order.completedAt,
    completionStatus: order.completionStatus || (status === 'completed' ? 'approved' : null),
    completionApprovedAt: order.completionApprovedAt,
    createdAt: order.createdAt || new Date(),
    updatedAt: order.updatedAt || new Date(),
    isQCommerce: true,
    fulfillmentStatus: order.fulfillmentStatus || null,
    items: itemsList,
    shopName,
    shopAddress,
    shopCoordinates,
    customerName,
    customerAddress,
    customerCoordinates: customerCoordinates || [83.3641136, 18.5723811],
    orderNumber: orderNum,
    amount: totalAmount,
    amountPaise: order.amountPaise,
    deliveryFee: budgetAmount,
    deliveryFeePaise: order.deliveryFeePaise || budgetAmount * 100,
    address: order.address,
    equals(otherId: any) {
      return String(order._id) === String(otherId);
    },
  };
}

async function getQcCollections() {
  const conn = await QcDatabase.getQcConnection();
  return {
    CustomerOrders: conn.collection('customerorders'),
    SellerOnboardings: conn.collection('selleronboardings'),
  };
}

async function enrichOrderWithSeller(order: any, SellerOnboardings: any) {
  if (!order) return order;
  try {
    let seller: any = null;
    if (order.sellerId) {
      const sId = String(order.sellerId);
      const query = mongoose.Types.ObjectId.isValid(sId)
        ? { $or: [{ sellerId: new mongoose.Types.ObjectId(sId) }, { _id: new mongoose.Types.ObjectId(sId) }, { sellerId: sId }] }
        : { sellerId: sId };
      seller = await SellerOnboardings.findOne(query);
    }
    if (!seller && order.shopName) {
      seller = await SellerOnboardings.findOne({ shopName: order.shopName });
    }
    if (seller) {
      if (!order.shopName && seller.shopName) order.shopName = seller.shopName;
      if (!order.shopAddress) {
        order.shopAddress =
          seller.formattedAddress ||
          seller.address ||
          [seller.area, seller.locality, seller.city, seller.state, seller.pincode].filter(Boolean).join(', ');
      }
      if (seller.longitude && seller.latitude && !order.shopCoordinates) {
        order.shopCoordinates = [seller.longitude, seller.latitude];
      }
    }
  } catch (err) {
    logger.debug('[qcOrderTaskAdapter] Could not enrich order with seller details:', err);
  }

  return order;
}

/**
 * Find a quick commerce order by ID from customerorders collection
 */
export async function findQcOrderById(taskId: string | mongoose.Types.ObjectId): Promise<any | null> {
  const { CustomerOrders, SellerOnboardings } = await getQcCollections();
  const taskIdString = String(taskId);
  const orderNumber = taskIdString.replace(/^#/, '');
  const query = mongoose.Types.ObjectId.isValid(taskIdString)
    ? { _id: new mongoose.Types.ObjectId(taskIdString) }
    : { orderNumber: { $in: [taskIdString, orderNumber, `#${orderNumber}`] } };
  const order = await CustomerOrders.findOne(query);
  if (!order) return null;
  return await enrichOrderWithSeller(order, SellerOnboardings);
}

export async function readQcOrdersWithPrimaryFallback<T>(
  readQc: () => Promise<T>,
  readPrimary: () => Promise<T>,
  onQcFailure: (error: unknown) => void,
  onPrimaryFailure: (error: unknown) => void,
): Promise<T | null> {
  try {
    return await readQc();
  } catch (qcError) {
    onQcFailure(qcError);
    try {
      return await readPrimary();
    } catch (primaryError) {
      onPrimaryFailure(primaryError);
      return null;
    }
  }
}

/**
 * Find all assigned quick commerce orders for a partner
 */
export async function findQcOrdersForPartner(
  partnerOid: mongoose.Types.ObjectId,
  uid: string,
): Promise<any[]> {
  const query = {
    $or: [
      { partnerId: partnerOid },
      { assigneeId: partnerOid },
      ...(uid
        ? [
            { partnerUid: uid },
            { assigneeUid: uid },
            { 'assignedTo.userId': uid },
          ]
        : []),
      { 'assignedTo.profileId': String(partnerOid) },
    ],
    status: {
      $in: [
        'assigned',
        'started',
        'in_progress',
        'review',
        'completed',
        'DELIVERED',
        'cancelled',
        'PAID',
        'open',
      ],
    },
  };
  const readOrders = async (collections: {
    CustomerOrders: any;
    SellerOnboardings: any;
  }) => {
    const orders = await collections.CustomerOrders.find(query)
      .sort({ partnerAcceptedAt: -1, assignedAt: -1, createdAt: -1 })
      .toArray();
    return await Promise.all(
      orders.map((order: any) => enrichOrderWithSeller(order, collections.SellerOnboardings)),
    );
  };
  const readFromPrimary = async () =>
    readOrders({
      CustomerOrders: mongoose.connection.collection('customerorders'),
      SellerOnboardings: mongoose.connection.collection('selleronboardings'),
    });

  const orders = await readQcOrdersWithPrimaryFallback(
    async () => readOrders(await getQcCollections()),
    readFromPrimary,
    (error) =>
      logger.warn('[qcOrderTaskAdapter] QC partner-order lookup failed; trying primary database', {
        partnerOid: String(partnerOid),
        uid,
        error,
      }),
    (error) =>
      logger.error('[qcOrderTaskAdapter] Partner-order lookup failed in both databases', {
        partnerOid: String(partnerOid),
        uid,
        error,
      }),
  );
  return orders ?? [];
}

/**
 * Update only if the order still matches the snapshot used for eligibility.
 */
export async function updateQcOrderIfUnchanged(
  orderSnapshot: Record<string, any>,
  updateFields: Record<string, any>,
): Promise<any | null> {
  const { CustomerOrders } = await getQcCollections();
  const filter = buildQcOrderAssignmentSnapshotFilter(orderSnapshot);

  const result = await CustomerOrders.updateOne(filter, { $set: updateFields });
  if (result.matchedCount !== 1) return null;
  return await CustomerOrders.findOne({ _id: orderSnapshot._id });
}

export function buildQcOrderAssignmentSnapshotFilter(
  orderSnapshot: Record<string, any>,
): Record<string, any> {
  const filter: Record<string, any> = { _id: orderSnapshot._id };
  const snapshotFields = [
    'updatedAt',
    'status',
    'fulfillmentStatus',
    'partnerId',
    'partnerName',
    'partnerUid',
    'assigneeId',
    'assigneeName',
    'assigneeUid',
    'assignedHelperName',
    'assignedToName',
    'assignedTo.userId',
    'assignedTo.profileId',
    'assignedAt',
    'partnerAcceptedAt',
    'assignmentStatus',
    'assignmentAttempts',
    'confirmed',
    'confirmedAt',
    'confirmed_at',
    'fulfillmentEvents',
    'executionPhase',
    'onTheWayAt',
    'pickedUpAt',
    'scannedAt',
    'customerTransitStartedAt',
  ];

  for (const field of snapshotFields) {
    const segments = field.split('.');
    let parent: any = orderSnapshot;
    for (const segment of segments.slice(0, -1)) {
      parent = parent?.[segment];
    }
    const leaf = segments[segments.length - 1];
    filter[field] =
      parent && Object.prototype.hasOwnProperty.call(parent, leaf)
        ? parent[leaf]
        : { $exists: false };
  }

  return filter;
}

/**
 * Update quick commerce order document in customerorders collection
 */
export async function updateQcOrderById(
  orderId: string | mongoose.Types.ObjectId,
  updateFields: Record<string, any>,
): Promise<any | null> {
  try {
    const { CustomerOrders } = await getQcCollections();
    const query = mongoose.Types.ObjectId.isValid(String(orderId))
      ? { _id: new mongoose.Types.ObjectId(String(orderId)) }
      : { orderNumber: orderId };
    await CustomerOrders.updateOne(query, { $set: updateFields });
    return await CustomerOrders.findOne(query);
  } catch (err) {
    logger.error('[qcOrderTaskAdapter] Error updating QC order:', { orderId, error: err });
    return null;
  }
}

export async function incrementQcStartOtpAttempts(
  orderId: string | mongoose.Types.ObjectId,
  maxAttempts: number,
): Promise<number | null> {
  const { CustomerOrders } = await getQcCollections();
  const query = mongoose.Types.ObjectId.isValid(String(orderId))
    ? { _id: new mongoose.Types.ObjectId(String(orderId)) }
    : { orderNumber: orderId };
  const result = await CustomerOrders.updateOne(
    {
      ...query,
      'startOtp.attempts': { $lt: maxAttempts },
      'startOtp.codeHash': { $exists: true },
      'startOtp.verifiedAt': { $exists: false },
    },
    { $inc: { 'startOtp.attempts': 1 } },
  );
  if (result.modifiedCount !== 1) return null;
  const updated = await CustomerOrders.findOne(query);
  return Number(updated?.startOtp?.attempts || 0);
}

export async function claimQcStartOtpVerification(
  orderId: string | mongoose.Types.ObjectId,
  otp: string,
  verifiedAt: Date,
): Promise<boolean> {
  const { CustomerOrders } = await getQcCollections();
  const query = mongoose.Types.ObjectId.isValid(String(orderId))
    ? { _id: new mongoose.Types.ObjectId(String(orderId)) }
    : { orderNumber: orderId };
  const result = await CustomerOrders.updateOne(
    {
      ...query,
      'startOtp.codeHash': otp,
      'startOtp.verifiedAt': { $exists: false },
      status: { $ne: 'started' },
    },
    {
      $set: {
        'startOtp.verifiedAt': verifiedAt,
        status: 'started',
        startedAt: verifiedAt,
        executionPhase: 'on_the_way',
        updatedAt: verifiedAt,
      },
    },
  );
  return result.modifiedCount === 1;
}
