import { randomUUID } from 'crypto';
import mongoose from 'mongoose';
import Assignment from '../models/Assignment';
import AssignmentLog from '../models/AssignmentLog';
import BookingOrder from '../models/BookingOrder';
import BookingItem from '../models/BookingItem';
import Task from '../models/Task';
import TaskApplication from '../models/TaskApplication';
import { PaymentClient } from './PaymentClient';
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError } from '../errors/AppError';
import logger from '../config/logger';
import { NOTIFICATION_EVENT_KEYS } from '../constants/notifications';
import { emitTaskStatusChanged } from '../socket/socketHandlers';
import { NotificationClient } from './NotificationClient';
import { InAppNotificationClient } from '../clients/InAppNotificationClient';
import { fireDialogWhatsAppForUser } from '../clients/fireDialogWhatsAppForUser';
import { ProfileUtils } from '../utils/ProfileUtils';
import { taskerHasBlockingActiveTask } from '../utils/taskCommitment';
import { isHourlyPartnerOfferTask } from '../utils/partnerOfferTasks';
import {
  buildQcOrderUnassignmentFields,
  updateQcOrderIfUnchanged,
  findQcOrderById,
  normalizeQcOrderToTask,
  isTerminalQcOrder,
  isQcOrderPastPickupOrHandover,
  isQcOrderAvailableForAssignment,
  isQcOrderAvailableForReassignment,
  qcFulfillmentStatusAfterPartnerAssignment,
} from '../utils/qcOrderTaskAdapter';

function validCoordinatePair(value: unknown): [number, number] | null {
  if (!Array.isArray(value) || value.length !== 2) return null;
  const [longitude, latitude] = value;
  if (
    typeof longitude !== 'number' ||
    typeof latitude !== 'number' ||
    !Number.isFinite(longitude) ||
    !Number.isFinite(latitude) ||
    longitude < -180 ||
    longitude > 180 ||
    latitude < -90 ||
    latitude > 90 ||
    (longitude === 0 && latitude === 0)
  ) {
    return null;
  }
  return [longitude, latitude];
}

type QcPartnerEligibility = {
  eligible: boolean;
  reasons: string[];
  checks: Record<string, boolean | number | null>;
};

type QcPartnerIdentity = {
  partnerUid: string;
  partnerProfileId: string;
};

function evaluateQcPartnerProfileEligibility(
  qcOrder: Record<string, any>,
  partnerProfile: Record<string, any>,
): QcPartnerEligibility {
  const reasons: string[] = [];
  const pp = partnerProfile.partnerProfile || {};
  const roles: string[] = Array.isArray(partnerProfile.roles)
    ? partnerProfile.roles
    : [partnerProfile.role].filter(Boolean);
  const normalizedRoles = roles.map((role) => String(role).toLowerCase());
  const approved =
    pp.status === 'approved' ||
    normalizedRoles.some((role) => ['delivery', 'delivery_partner'].includes(role));
  const deliveryRole = roles.some((role) =>
    ['tasker', 'helper', 'partner', 'both', 'delivery', 'delivery_partner', 'courier', 'logistics']
      .includes(String(role).toLowerCase())
  );
  if (!approved) reasons.push('Partner is not approved for delivery');
  const deliveryCategory =
    (Array.isArray(pp.categories) && pp.categories.some((category: unknown) =>
      /delivery|quick_commerce|courier|logistic|moving|transport/i.test(String(category))
    )) ||
    (pp.skills &&
      Object.keys(pp.skills).some((category) =>
        /delivery|courier|logistic|moving|transport/i.test(category)
      ));
  if ((!deliveryRole && pp.status !== 'approved') || !deliveryCategory) {
    reasons.push('Partner is missing Delivery & Logistics role/category');
  }

  if (pp.onLeave === true) reasons.push('Partner is on leave');

  const qcActive =
    partnerProfile.activeForQCommerce !== false &&
    pp.activeForQCommerce !== false &&
    (
      partnerProfile.activeForQCommerce === true ||
      pp.activeForQCommerce === true ||
      pp.activeForQCommerceOrders === true
    );
  if (!qcActive) reasons.push('Quick Commerce toggle is OFF');

  const partnerCoords = [
    partnerProfile.location?.coordinates,
    partnerProfile.currentLocation?.coordinates,
    partnerProfile.liveLocation?.coordinates,
    partnerProfile.homeLocation?.coordinates,
  ]
    .map(validCoordinatePair)
    .find((coordinates): coordinates is [number, number] => coordinates !== null) || null;
  const shopCoords = validCoordinatePair(qcOrder.shopCoordinates);

  let distanceKm: number | null = null;
  if (!partnerCoords) {
    reasons.push('Partner GPS coordinates are missing or invalid');
  }
  if (!shopCoords) {
    reasons.push('Shop coordinates are missing or invalid');
  }
  if (partnerCoords && shopCoords) {
    const toRad = (value: number) => (value * Math.PI) / 180;
    const [partnerLng, partnerLat] = partnerCoords;
    const [shopLng, shopLat] = shopCoords;
    const dLat = toRad(shopLat - partnerLat);
    const dLng = toRad(shopLng - partnerLng);
    const unboundedA =
      Math.sin(dLat / 2) ** 2 +
      Math.cos(toRad(partnerLat)) * Math.cos(toRad(shopLat)) *
      Math.sin(dLng / 2) ** 2;
    const a = Math.min(1, Math.max(0, unboundedA));
    distanceKm = 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    if (distanceKm > 3) {
      reasons.push(`Partner is ${distanceKm.toFixed(1)} km from the shop; maximum radius is 3 km`);
    }
  }

  return {
    eligible: reasons.length === 0,
    reasons,
    checks: {
      approved,
      deliveryRole,
      deliveryCategory,
      onLeave: pp.onLeave === true,
      qcActive,
      locationAvailable: Boolean(partnerCoords),
      shopLocationAvailable: Boolean(shopCoords),
      distanceKm: distanceKm == null ? null : Number(distanceKm.toFixed(1)),
      withinRadius: distanceKm == null ? null : distanceKm <= 3,
      orderAssignable: true,
    },
  };
}

async function withQcPartnerAssignmentLock<T>(
  partnerProfileId: mongoose.Types.ObjectId,
  partnerUid: string,
  operation: () => Promise<T>,
): Promise<T> {
  const profiles = mongoose.connection.collection('profiles');
  const profile = await profiles.findOne(
    { _id: partnerProfileId },
    { projection: { uid: 1 } },
  );
  if (!profile || String(profile.uid || '').trim() !== partnerUid) {
    throw new ForbiddenError('Partner profile ID and UID do not match');
  }

  const token = randomUUID();
  const now = new Date();
  const lockResult = await profiles.updateOne(
    {
      _id: partnerProfileId,
      uid: partnerUid,
      $or: [
        { qcDirectAssignmentLockUntil: { $exists: false } },
        { qcDirectAssignmentLockUntil: { $lte: now } },
      ],
    },
    {
      $set: {
        qcDirectAssignmentLockToken: token,
        qcDirectAssignmentLockUntil: new Date(now.getTime() + 120_000),
      },
    },
  );
  if (lockResult.matchedCount !== 1) {
    throw new ConflictError('Partner assignment is already in progress; retry shortly');
  }

  try {
    return await operation();
  } finally {
    try {
      const releaseResult = await profiles.updateOne(
        { _id: partnerProfileId, qcDirectAssignmentLockToken: token },
        { $unset: { qcDirectAssignmentLockToken: '', qcDirectAssignmentLockUntil: '' } },
      );
      if (releaseResult.matchedCount !== 1) {
        logger.warn('Quick Commerce partner assignment lock expired before release', {
          partnerProfileId: String(partnerProfileId),
        });
      }
    } catch (error) {
      logger.error('Failed to release Quick Commerce partner assignment lock', {
        partnerProfileId: String(partnerProfileId),
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

/**
 * Resolve the helper's display name (request body first, then profile lookup)
 * and denormalize it onto the task for customer-facing screens.
 */
async function resolveAssignedHelperName(params: {
  helperName?: string;
  helperProfileId: mongoose.Types.ObjectId | string;
  helperUid?: string;
}): Promise<string | undefined> {
  const fromRequest = String(params.helperName || '').trim();
  if (fromRequest && !ProfileUtils.isPlaceholderProfileName(fromRequest)) {
    return fromRequest;
  }

  const profile =
    (await ProfileUtils.getByProfileId(
      params.helperProfileId,
      'name fullName displayName firstName lastName',
    )) ||
    (params.helperUid
      ? await mongoose.connection.collection('profiles').findOne(
          { uid: String(params.helperUid).trim() },
          {
            projection: {
              name: 1,
              fullName: 1,
              displayName: 1,
              firstName: 1,
              lastName: 1,
            },
          },
        )
      : null);

  return ProfileUtils.resolveProfileDisplayName(profile);
}

function applyAssignedHelperNameToTask(
  task: { assignedHelperName?: string | null; assignedToName?: string | null; assigneeName?: string | null } & Record<string, any>,
  helperName: string | undefined,
): void {
  const name = String(helperName || '').trim();
  if (!name || ProfileUtils.isPlaceholderProfileName(name)) return;
  task.assignedHelperName = name;
  task.assignedToName = name;
  task.assigneeName = name;
}

async function resolveAssignedHelperSnapshot(params: {
  helperName?: string;
  helperProfileId: mongoose.Types.ObjectId | string;
  helperUid?: string;
}): Promise<{ name?: string; rating?: number }> {
  const profile =
    (await ProfileUtils.getByProfileId(
      params.helperProfileId,
      'name fullName displayName firstName lastName rating',
    )) ||
    (params.helperUid
      ? await mongoose.connection.collection('profiles').findOne(
          { uid: String(params.helperUid).trim() },
          {
            projection: {
              name: 1,
              fullName: 1,
              displayName: 1,
              firstName: 1,
              lastName: 1,
              rating: 1,
            },
          },
        )
      : null);

  return {
    name: await resolveAssignedHelperName(params),
    rating:
      typeof profile?.rating === 'number' && Number.isFinite(profile.rating)
        ? Number(profile.rating)
        : undefined,
  };
}

function formatRatingText(rating?: number): string {
  if (typeof rating !== 'number' || !Number.isFinite(rating) || rating <= 0) {
    return '';
  }
  return `${rating.toFixed(1)}★`;
}

export async function notifyBookNowAssignment(params: {
  actorUid: string;
  taskId: string;
  taskTitle: string;
  customerUid?: string | null;
  /** Task.requesterId — Book Now tasks do not persist requesterUid, so the uid is resolved from the profile. */
  customerProfileId?: mongoose.Types.ObjectId | string | null;
  helperUid: string;
  helperName?: string;
  helperRating?: number;
  recipientRole?: 'partner' | 'tasker';
  notifyPartner?: boolean;
  notifyCustomer?: boolean;
}) {
  const {
    actorUid,
    taskId,
    taskTitle,
    customerProfileId,
    helperUid,
    helperName,
    helperRating,
    recipientRole = 'partner',
    notifyPartner = true,
    notifyCustomer = true,
  } = params;

  const displayName = String(helperName || 'Your professional').trim();
  const ratingText = formatRatingText(helperRating);
  const customerBody = ratingText
    ? `${displayName} (${ratingText}) has been assigned to your booking for "${taskTitle}".`
    : `${displayName} has been assigned to your booking for "${taskTitle}".`;
  const customerTitle = `${displayName} assigned`;

  if (notifyPartner) {
    logger.info('[ASSIGNMENT_DELIVERY] Starting partner notification handoff', {
      taskId,
      helperUid,
      recipientRole,
      eventKey: NOTIFICATION_EVENT_KEYS.TASK_UPDATED,
    });
    try {
      const inAppAccepted = await InAppNotificationClient.send({
        userId: helperUid,
        title: 'Work assigned to you',
        body: `You are now assigned to "${taskTitle}". Open the work to review the details.`,
        type: 'success',
        category: 'taskUpdates',
        data: {
          taskId,
          action: 'assigned',
          recipientRole,
        },
      });
      logger.info('[ASSIGNMENT_DELIVERY] In-app notification request finished', {
        taskId,
        helperUid,
        recipientRole,
        acceptedByNotificationService: inAppAccepted,
      });

      logger.info('[ASSIGNMENT_DELIVERY] Dispatching partner push request', {
        taskId,
        helperUid,
        recipientRole,
        eventKey: NOTIFICATION_EVENT_KEYS.TASK_UPDATED,
        action: 'assigned',
      });
      await NotificationClient.send({
        eventKey: NOTIFICATION_EVENT_KEYS.TASK_UPDATED,
        category: 'taskUpdates',
        actorId: actorUid,
        recipients: [helperUid],
        entity: { type: 'task', id: taskId },
        title: 'Work assigned to you',
        body: `You are now assigned to "${taskTitle}". Open the work to review the details.`,
        data: {
          taskId,
          action: 'assigned',
          recipientRole,
        },
      });
    } catch (err: any) {
      logger.warn('Failed to send assignment notification to helper/partner', {
        taskId,
        helperUid,
        error: err?.message,
      });
    }
  }

  if (!notifyCustomer) {
    return;
  }

  let customerUid = String(params.customerUid || '').trim();
  if (!customerUid && customerProfileId) {
    const customerProfile = await ProfileUtils.getByProfileId(customerProfileId, 'uid');
    customerUid = String(customerProfile?.uid || '').trim();
  }
  if (!customerUid) {
    logger.warn('Skipping customer assignment notification: customer uid not resolved', {
      taskId,
      customerProfileId: customerProfileId ? String(customerProfileId) : undefined,
    });
    return;
  }

  try {
    await InAppNotificationClient.send({
      userId: customerUid,
      title: customerTitle,
      body: customerBody,
      type: 'success',
      category: 'taskUpdates',
      data: {
        taskId,
        action: 'partner_assigned',
        partnerName: displayName,
        partnerRating: helperRating,
        recipientRole: 'customer',
        eventKey: NOTIFICATION_EVENT_KEYS.TASK_UPDATED,
      },
    });

    // BOOK_NOW_PARTNER_ASSIGNED is the partner ring key; the customer must not receive it.
    await NotificationClient.send({
      eventKey: NOTIFICATION_EVENT_KEYS.TASK_UPDATED,
      category: 'taskUpdates',
      actorId: actorUid,
      recipients: [customerUid],
      entity: { type: 'task', id: taskId },
      title: customerTitle,
      body: customerBody,
      data: {
        taskId,
        taskTitle,
        action: 'partner_assigned',
        partnerName: displayName,
        partnerRating: helperRating,
        recipientRole: 'customer',
      },
    });

    // Only Book Now callers pass 'partner'; marketplace / helper-direct assignment pass 'tasker'.
    if (recipientRole === 'partner') {
      const waMinute = Math.floor(Date.now() / 60000);
      fireDialogWhatsAppForUser({
        uid: customerUid,
        eventKey: 'PARTNER_ASSIGNED_CUSTOMER',
        category: 'taskUpdates',
        payload: {
          title: customerTitle,
          body: customerBody,
          partnerName: displayName,
          taskTitle,
          taskId,
        },
        idempotencyKey:
          `eh-push:${customerUid}:PARTNER_ASSIGNED_CUSTOMER:${taskId}:${waMinute}`.slice(0, 200),
      });
    }
  } catch (err: any) {
    logger.warn('Failed to send assignment notification to customer', {
      taskId,
      customerUid,
      error: err?.message,
    });
  }
}

/**
 * Create (or upsert) a synthetic accepted TaskApplication for a Book Now
 * ops-assigned helper, so the tasker can see the job in their My Work screen.
 *
 * The unique index on (taskId, applicantUid) means we use findOneAndUpdate
 * with upsert so re-assignments don't throw duplicate-key errors.
 */
async function upsertAcceptedApplication(params: {
  taskId: mongoose.Types.ObjectId;
  helperProfileId: mongoose.Types.ObjectId;
  helperUid: string;
  helperName?: string;
  budgetAmount: number;
  acceptedBy?: 'poster' | 'tasker';
  coverLetter?: string;
  session?: mongoose.ClientSession;
}): Promise<mongoose.Types.ObjectId> {
  const {
    taskId,
    helperProfileId,
    helperUid,
    helperName,
    budgetAmount,
    acceptedBy = 'poster',
    coverLetter = 'Book Now — assigned by operations',
    session,
  } = params;

  const application = await TaskApplication.findOneAndUpdate(
    { taskId, applicantUid: helperUid },
    {
      $set: {
        taskId,
        applicantId: helperProfileId,
        applicantUid: helperUid,
        applicantProfile: helperName ? { name: helperName } : undefined,
        status: 'accepted',
        coverLetter,
        proposedBudget: {
          amount: budgetAmount,
          currency: 'INR',
          isNegotiable: false,
        },
        negotiation: {
          initialAmount: budgetAmount,
          currentAmount: budgetAmount,
          finalAmount: budgetAmount,
          status: 'accepted',
          lastActionBy: acceptedBy,
          history: [
            {
              amount: budgetAmount,
              action: 'accept',
              by: acceptedBy,
              at: new Date(),
            },
          ],
        },
        respondedAt: new Date(),
        respondedToRevisionRound: 0,
      },
    },
    {
      upsert: true,
      new: true,
      setDefaultsOnInsert: true,
      ...(session ? { session } : {}),
    }
  );

  return application._id as mongoose.Types.ObjectId;
}

export class AssignmentService {
  static async getQcOrderForAdmin(orderId: string) {
    const qcOrder = await findQcOrderById(String(orderId || '').trim());
    if (!qcOrder) throw new NotFoundError('Quick Commerce order not found');
    return qcOrder;
  }

  static async getQcPartnerEligibility(params: {
    orderId: string;
    partnerUid: string;
    partnerProfileId: string;
    allowAssignedOrder?: boolean;
  }) {
    const [result] = await this.getQcPartnerEligibilityBatch({
      orderId: params.orderId,
      partners: [{
        partnerUid: params.partnerUid,
        partnerProfileId: params.partnerProfileId,
      }],
      allowAssignedOrder: params.allowAssignedOrder,
    });
    return {
      eligible: result.eligible,
      reasons: result.reasons,
      checks: result.checks,
    };
  }

  static async getQcPartnerEligibilityBatch(params: {
    orderId: string;
    partners: QcPartnerIdentity[];
    allowAssignedOrder?: boolean;
  }): Promise<Array<QcPartnerIdentity & QcPartnerEligibility>> {
    if (params.partners.length > 100) {
      throw new BadRequestError('A maximum of 100 partners can be checked at once');
    }
    const startedAt = Date.now();
    const orderId = String(params.orderId || '').trim();

    const partners = params.partners.map((partner) => ({
      partnerUid: String(partner.partnerUid || '').trim(),
      partnerProfileId: String(partner.partnerProfileId || '').trim(),
    }));
    const validPartners = partners
      .filter((partner) =>
        partner.partnerUid &&
        mongoose.Types.ObjectId.isValid(partner.partnerProfileId)
      );
    if (validPartners.length === 0) {
      return partners.map((partner) => ({
        ...partner,
        eligible: false,
        reasons: ['Partner identity is incomplete'],
        checks: {},
      }));
    }

    const qcOrder = await findQcOrderById(orderId);
    if (!qcOrder) {
      return partners.map((partner) => ({
        ...partner,
        eligible: false,
        reasons: mongoose.Types.ObjectId.isValid(partner.partnerProfileId) && partner.partnerUid
          ? ['Quick Commerce order not found']
          : ['Partner identity is incomplete'],
        checks: {},
      }));
    }

    const availableForAssignment = isQcOrderAvailableForAssignment(qcOrder);
    const availableForReassignment =
      params.allowAssignedOrder === true && isQcOrderAvailableForReassignment(qcOrder);
    if (!availableForAssignment && !availableForReassignment) {
      return partners.map((partner) => ({
        ...partner,
        eligible: false,
        reasons: mongoose.Types.ObjectId.isValid(partner.partnerProfileId) && partner.partnerUid
          ? ['This Quick Commerce order is not currently available in the Partner App']
          : ['Partner identity is incomplete'],
        checks: { orderAssignable: false },
      }));
    }

    const profileIds = Array.from(new Set(
      validPartners.map((partner) => partner.partnerProfileId),
    )).map((id) => new mongoose.Types.ObjectId(id));
    const partnerProfiles = await mongoose.connection
      .collection('profiles')
      .find({ _id: { $in: profileIds } })
      .project({
        uid: 1,
        roles: 1,
        role: 1,
        activeForQCommerce: 1,
        'partnerProfile.status': 1,
        'partnerProfile.categories': 1,
        'partnerProfile.skills': 1,
        'partnerProfile.onLeave': 1,
        'partnerProfile.activeForQCommerce': 1,
        'partnerProfile.activeForQCommerceOrders': 1,
        'location.coordinates': 1,
        'currentLocation.coordinates': 1,
        'liveLocation.coordinates': 1,
        'homeLocation.coordinates': 1,
      })
      .toArray();
    const profilesById = new Map(
      partnerProfiles.map((profile: any) => [String(profile._id), profile]),
    );

    const results = partners.map((partner) => {
      const base = { ...partner };
      if (!partner.partnerUid || !mongoose.Types.ObjectId.isValid(partner.partnerProfileId)) {
        return {
          ...base,
          eligible: false,
          reasons: ['Partner identity is incomplete'],
          checks: {},
        };
      }

      const partnerProfile = profilesById.get(partner.partnerProfileId);
      if (!partnerProfile) {
        return {
          ...base,
          eligible: false,
          reasons: ['Partner profile not found'],
          checks: { profileFound: false },
        };
      }
      if (String(partnerProfile.uid || '').trim() !== partner.partnerUid) {
        return {
          ...base,
          eligible: false,
          reasons: ['Partner profile ID and UID do not match'],
          checks: { profileFound: true, identityMatches: false },
        };
      }

      return {
        ...base,
        ...evaluateQcPartnerProfileEligibility(qcOrder, partnerProfile as Record<string, any>),
      };
    });
    logger.info('Quick Commerce partner eligibility batch checked', {
      orderId,
      partnerCount: partners.length,
      profileCount: partnerProfiles.length,
      durationMs: Date.now() - startedAt,
    });
    return results;
  }

  static async unassignQcPartner(params: {
    orderId: string;
    reason: string;
    unassignedByUid: string;
  }) {
    const qcOrder = await findQcOrderById(params.orderId);
    if (!qcOrder) throw new NotFoundError('Quick Commerce order not found');

    if (isTerminalQcOrder(qcOrder)) {
      throw new ConflictError('This Quick Commerce order can no longer be unassigned');
    }
    if (isQcOrderPastPickupOrHandover(qcOrder)) {
      throw new ConflictError(
        'This Quick Commerce order has already been picked up; it cannot be returned to offers',
      );
    }

    const reason = String(params.reason || '').trim() || 'Unassigned by admin';
    const updateFields = buildQcOrderUnassignmentFields(
      qcOrder,
      reason,
      new Date(),
      params.unassignedByUid,
    );
    const updatedOrder = await updateQcOrderIfUnchanged(qcOrder, updateFields);
    if (!updatedOrder) {
      throw new ConflictError('Quick Commerce order changed before it could be unassigned');
    }

    const normalized = normalizeQcOrderToTask(updatedOrder);
    try {
      emitTaskStatusChanged(String(qcOrder._id), normalized);
    } catch (error) {
      logger.warn('Failed to emit Quick Commerce unassignment event', {
        orderId: String(qcOrder._id),
        error: error instanceof Error ? error.message : String(error),
      });
    }

    logger.info('Quick Commerce partner unassigned by admin', {
      orderId: String(qcOrder._id),
      previousPartnerUid: String(qcOrder.partnerUid || qcOrder.assigneeUid || ''),
      unassignedByUid: params.unassignedByUid,
      reason,
    });

    return { order: normalized, task: normalized };
  }

  static async acceptOpenTask(params: {
    taskId: string;
    helperUid: string;
    helperProfileId: string;
  }) {
    const taskId = String(params.taskId || '').trim();
    const helperUid = String(params.helperUid || '').trim();
    if (!mongoose.Types.ObjectId.isValid(taskId)) {
      throw new BadRequestError('Invalid task ID');
    }
    if (!mongoose.Types.ObjectId.isValid(params.helperProfileId) || !helperUid) {
      throw new BadRequestError('Helper identity is required');
    }

    const helperProfileId = new mongoose.Types.ObjectId(params.helperProfileId);
    const resolvedHelperName = await resolveAssignedHelperName({
      helperProfileId,
      helperUid,
    });
    const session = await mongoose.startSession();
    let task: any = null;
    let alreadyAssigned = false;

    try {
      await session.withTransaction(async () => {
        const currentTask = await Task.findById(taskId).session(session);
        if (!currentTask) throw new NotFoundError('Task not found');

        if (
          currentTask.status === 'assigned' &&
          String(currentTask.assigneeUid || '') === helperUid
        ) {
          task = currentTask.toObject();
          alreadyAssigned = true;
          return;
        }

        if (String(currentTask.requesterId) === String(helperProfileId)) {
          throw new ForbiddenError('You cannot accept your own work');
        }
        if (
          currentTask.bookingSource === 'book_now' ||
          currentTask.bookingOrderId ||
          currentTask.bookingItemId
        ) {
          throw new BadRequestError('Book Now work must be accepted from its booking offer');
        }
        if (isHourlyPartnerOfferTask(currentTask)) {
          throw new BadRequestError('Hourly work must be accepted through its partner offer');
        }
        if (
          currentTask.status !== 'open' ||
          currentTask.assigneeId ||
          currentTask.assigneeUid ||
          currentTask.partnerId ||
          currentTask.partnerUid
        ) {
          throw new ConflictError('This work is no longer available');
        }

        const hasScheduleConflict = await taskerHasBlockingActiveTask(helperProfileId, {
          scheduledDate: currentTask.scheduledDate,
          scheduledTimeStart: currentTask.scheduledTimeStart,
          scheduledTimeEnd: currentTask.scheduledTimeEnd,
          timeSlot: currentTask.timeSlot,
        });
        if (hasScheduleConflict) {
          throw new ConflictError('You already have work scheduled at this time');
        }

        const rawBudget = currentTask.budget as unknown as
          | { amount?: number }
          | number
          | null;
        const budgetAmount = Number(
          typeof rawBudget === 'object' && rawBudget
            ? rawBudget.amount ?? 0
            : rawBudget ?? 0,
        );
        if (!Number.isFinite(budgetAmount) || budgetAmount <= 0) {
          throw new BadRequestError('This work does not have a valid budget to accept');
        }

        const applicationId = await upsertAcceptedApplication({
          taskId: currentTask._id as mongoose.Types.ObjectId,
          helperProfileId,
          helperUid,
          helperName: resolvedHelperName,
          budgetAmount,
          acceptedBy: 'tasker',
          coverLetter: 'Accepted work directly from the task details page',
          session,
        });

        const assignedAt = new Date();
        const assignedTask = await Task.findOneAndUpdate(
          {
            _id: currentTask._id,
            status: 'open',
            assigneeId: null,
            assigneeUid: null,
            partnerId: null,
            partnerUid: null,
            requesterId: { $ne: helperProfileId },
            rejectedByHelperUids: { $ne: helperUid },
            bookingSource: { $ne: 'book_now' },
            bookingOrderId: { $in: [null, ''] },
            bookingItemId: null,
          },
          {
            $set: {
              assigneeId: helperProfileId,
              assigneeUid: helperUid,
              assignedAt,
              status: 'assigned',
              assignmentStatus: 'assigned',
              acceptedApplicationId: applicationId,
              ...(resolvedHelperName
                ? {
                    assignedHelperName: resolvedHelperName,
                    assignedToName: resolvedHelperName,
                    assigneeName: resolvedHelperName,
                  }
                : {}),
            },
            $unset: { assignmentOffer: 1 },
          },
          { new: true, session },
        ).lean();

        if (!assignedTask) {
          throw new ConflictError('This work was accepted by someone else');
        }
        task = assignedTask;
      });
    } finally {
      await session.endSession();
    }

    if (!alreadyAssigned && task) {
      try {
        emitTaskStatusChanged(taskId, task);
      } catch (error) {
        logger.warn('Failed to emit task accepted event', {
          taskId,
          error: error instanceof Error ? error.message : String(error),
        });
      }

      const helperSnapshot = await resolveAssignedHelperSnapshot({
        helperName: resolvedHelperName,
        helperProfileId,
        helperUid,
      });
      await notifyBookNowAssignment({
        actorUid: helperUid,
        taskId,
        taskTitle: String(task.title || 'your work'),
        customerUid: task.requesterUid,
        customerProfileId: task.requesterId,
        helperUid,
        helperName: helperSnapshot.name || resolvedHelperName,
        helperRating: helperSnapshot.rating,
        recipientRole: 'tasker',
        notifyPartner: false,
      });
    }

    return { task, alreadyAssigned };
  }

  static async listPendingAssignments(limit = 50, page = 1) {
    const skip = (Math.max(page, 1) - 1) * limit;
    const query = { status: 'assigning' };
    const [orders, total] = await Promise.all([
      BookingOrder.find(query).sort({ paidAt: 1 }).skip(skip).limit(limit).lean(),
      BookingOrder.countDocuments(query),
    ]);

    const orderIds = orders.map((o) => o.orderId);
    const items = await BookingItem.find({ orderId: { $in: orderIds } }).lean();
    const taskIds = items.map((i) => i.taskId).filter(Boolean);
    const tasks = await Task.find({ _id: { $in: taskIds } }).lean();

    return {
      orders,
      items,
      tasks,
      pagination: { page, limit, total, pages: Math.ceil(total / limit) },
    };
  }

  static async assignHelper(params: {
    orderId: string;
    helperUid: string;
    helperProfileId: mongoose.Types.ObjectId;
    assignedByUid: string;
    helperName?: string;
    bookingItemId?: string;
  }) {
    const { orderId, helperUid, helperProfileId, assignedByUid, helperName, bookingItemId } = params;

    const order = await BookingOrder.findOne({ orderId });
    if (!order) throw new NotFoundError('Booking not found');
    if (!['paid', 'assigning', 'assigned', 'awaiting_payment'].includes(order.status)) {
      throw new BadRequestError(`Cannot assign helper when order status is ${order.status}`);
    }

    const itemQuery: Record<string, unknown> = { orderId };
    if (bookingItemId) itemQuery._id = bookingItemId;
    const item = await BookingItem.findOne(itemQuery);
    if (!item?.taskId) throw new NotFoundError('Booking item or task not found');

    const task = await Task.findById(item.taskId);
    if (!task) throw new NotFoundError('Task not found');
    if (task.bookingSource !== 'book_now') {
      throw new BadRequestError('Task is not a Book Now booking');
    }

    // Cancel any existing active assignments for this task
    await Assignment.updateMany(
      {
        taskId: task._id,
        status: { $in: ['assigned', 'pending'] },
      },
      {
        $set: { status: 'cancelled' },
      }
    );

    // Cancel old helper's accepted application so they no longer see this task
    if (task.acceptedApplicationId) {
      await TaskApplication.findByIdAndUpdate(task.acceptedApplicationId, {
        $set: { status: 'cancelled' },
      });
    }

    const assignment = await Assignment.create({
      bookingOrderId: orderId,
      bookingItemId: item._id,
      taskId: task._id,
      helperUid,
      helperProfileId,
      assignmentMode: 'manual',
      status: 'assigned',
      assignedByUid,
      assignedAt: new Date(),
    });

    await AssignmentLog.create({
      assignmentId: assignment._id,
      action: 'manual_assign',
      actorUid: assignedByUid,
      metadata: { helperUid, orderId },
    });

    // Create / upsert the accepted TaskApplication so helper sees job in My Work
    const budgetAmount = typeof task.budget === 'object' && task.budget?.amount
      ? task.budget.amount
      : 0;

    const helperSnapshot = await resolveAssignedHelperSnapshot({
      helperName,
      helperProfileId,
      helperUid,
    });
    const resolvedHelperName = helperSnapshot.name;

    const applicationId = await upsertAcceptedApplication({
      taskId: task._id as mongoose.Types.ObjectId,
      helperProfileId,
      helperUid,
      helperName: resolvedHelperName,
      budgetAmount,
    });

    // Update task: assignee fields + acceptedApplicationId
    task.assigneeId = helperProfileId;
    task.assigneeUid = helperUid;
    task.assignedAt = new Date();
    task.status = 'assigned';
    task.assignmentStatus = 'assigned';
    task.assignmentOffer = undefined;
    task.acceptedApplicationId = applicationId;
    applyAssignedHelperNameToTask(task as any, resolvedHelperName);
    await task.save();

    // Attempt fallback escrow creation if missing
    if (!order.paymentEscrowId) {
      try {
        logger.info('Order missing paymentEscrowId during assignment, attempting fallback creation', { orderId });
        const createRes = await PaymentClient.createBookingEscrow({
          taskId: String(task._id),
          bookingOrderId: order.orderId,
          idempotencyKey: `booknow_${order.orderId}`,
          posterUid: order.customerUid,
          amount: order.total,
          taskAmount: order.subtotal,
          taskCategory: task.category?.toString() || 'other',
          taskTitle: task.title || 'Book Now Task',
          metadata: {
            bookingOrderId: order.orderId,
            bookingMode: 'book_now',
            amountBreakdown: {
              taskAmount: order.subtotal,
              gst: order.gst,
              platformFee: order.platformFee,
              totalPaid: order.total,
            },
            adminFallbackCreated: true,
          }
        });

        if (createRes.success && createRes.escrow?.escrowId) {
          order.paymentEscrowId = createRes.escrow.escrowId;
          await order.save();
          logger.info('Fallback escrow created successfully', { orderId, escrowId: order.paymentEscrowId });
        } else {
          logger.warn('Fallback escrow creation failed', { orderId, error: createRes.error });
        }
      } catch (fallbackErr: any) {
        logger.warn('Fallback escrow creation threw error', { orderId, error: fallbackErr?.message });
      }
    }

    // Fire-and-forget escrow attachment — never block assignment on payment errors
    if (order.paymentEscrowId) {
      try {
        const attach = await PaymentClient.attachPerformerToEscrow({
          escrowId: order.paymentEscrowId,
          performerUid: helperUid,
        });
        if (!attach.success) {
          logger.warn('Escrow attachment failed (non-blocking) — assignment proceeded', {
            orderId,
            escrowId: order.paymentEscrowId,
            error: attach.error,
          });
        } else {
          logger.info('Performer attached to escrow', { orderId, escrowId: order.paymentEscrowId });
        }
      } catch (escrowErr: any) {
        logger.warn('Escrow attachment threw error (non-blocking)', {
          orderId,
          error: escrowErr?.message,
        });
      }
    }

    order.status = 'assigned';
    await order.save();

    logger.info('Book Now helper assigned', {
      orderId,
      taskId: task._id,
      helperUid,
      applicationId,
      assignedByUid,
    });

    await notifyBookNowAssignment({
      actorUid: assignedByUid,
      taskId: String(task._id),
      taskTitle: String(task.title || 'your booking'),
      customerUid: task.requesterUid,
      customerProfileId: task.requesterId,
      helperUid,
      helperName: resolvedHelperName,
      helperRating: helperSnapshot.rating,
      recipientRole: 'partner',
    });

    return { assignment, order, task, item };
  }

  /**
   * Look up booking order info for a task (admin use, no ownership check).
   */
  static async findOrderIdForTaskAdmin(taskId: string): Promise<{ orderId: string; bookingItemId: string } | null> {
    if (!mongoose.Types.ObjectId.isValid(taskId)) return null;

    const taskIdObj = new mongoose.Types.ObjectId(taskId);

    // Try finding via BookingItem with this taskId directly first
    const item = await BookingItem.findOne({ taskId: taskIdObj }).lean();
    if (item && item.orderId) {
      return { orderId: item.orderId, bookingItemId: String(item._id) };
    }

    // Fallback: try via Task.bookingOrderId
    const task = await Task.findById(taskId).select('bookingOrderId').lean();
    if (task?.bookingOrderId) {
      const order = await BookingOrder.findOne({ orderId: task.bookingOrderId })
        .select('orderId')
        .lean();
      if (order) {
        // Find the specific item matching our taskId in this order
        const matchItem = await BookingItem.findOne({ 
          orderId: task.bookingOrderId, 
          taskId: taskIdObj 
        }).lean();
        if (matchItem) {
          return { orderId: task.bookingOrderId, bookingItemId: String(matchItem._id) };
        }
        // Last fallback: find any item in this order
        const anyItem = await BookingItem.findOne({ orderId: task.bookingOrderId })
          .select('_id')
          .lean();
        return { orderId: task.bookingOrderId, bookingItemId: String(anyItem?._id || '') };
      }
    }

    return null;
  }

  static async getTaskAssignmentHistory(taskId: string): Promise<{
    assignedByUid: string | null;
    assignedAt: Date | null;
    assignmentMode: string;
    helperUid: string | null;
  } | null> {
    if (!mongoose.Types.ObjectId.isValid(taskId)) return null;

    const assignment = await Assignment.findOne({
      taskId: new mongoose.Types.ObjectId(taskId),
      status: 'assigned',
    })
      .sort({ assignedAt: -1, createdAt: -1 })
      .select('assignedByUid assignedAt assignmentMode helperUid')
      .lean();

    if (!assignment) return null;
    return {
      assignedByUid: assignment.assignedByUid ?? null,
      assignedAt: assignment.assignedAt ?? null,
      assignmentMode: assignment.assignmentMode,
      helperUid: assignment.helperUid ?? null,
    };
  }

  /**
   * Directly assign helper (fallback for tasks without booking orders).
   * Also creates a synthetic accepted TaskApplication for My Work visibility.
   */
  static async assignHelperDirect(params: {
    taskId: string;
    helperUid: string;
    helperProfileId: string;
    helperName?: string;
    assignedByUid: string;
  }) {
    const { taskId, helperUid, helperProfileId, helperName, assignedByUid } = params;

    const task = await Task.findById(taskId);
    if (!task) throw new NotFoundError('Task not found');

    // Cancel existing active assignments
    await Assignment.updateMany(
      {
        taskId: task._id,
        status: { $in: ['assigned', 'pending'] },
      },
      {
        $set: { status: 'cancelled' },
      }
    );

    // Cancel old helper's accepted application so they no longer see this task
    if (task.acceptedApplicationId) {
      await TaskApplication.findByIdAndUpdate(task.acceptedApplicationId, {
        $set: { status: 'cancelled' },
      });
    }

    const helperProfileObjId = new mongoose.Types.ObjectId(helperProfileId);

    // Create assignment record for logs/audits
    const assignment = await Assignment.create({
      bookingOrderId: task.bookingOrderId || 'direct',
      taskId: task._id,
      helperUid,
      helperProfileId: helperProfileObjId,
      assignmentMode: 'manual',
      status: 'assigned',
      assignedByUid,
      assignedAt: new Date(),
    });

    await AssignmentLog.create({
      assignmentId: assignment._id,
      action: 'manual_assign_direct',
      actorUid: assignedByUid,
      metadata: { helperUid },
    });

    // Create / upsert the accepted TaskApplication so helper sees job in My Work
    const budgetAmount = typeof task.budget === 'object' && task.budget?.amount
      ? task.budget.amount
      : 0;

    const resolvedHelperName = await resolveAssignedHelperName({
      helperName,
      helperProfileId: helperProfileObjId,
      helperUid,
    });

    const applicationId = await upsertAcceptedApplication({
      taskId: task._id as mongoose.Types.ObjectId,
      helperProfileId: helperProfileObjId,
      helperUid,
      helperName: resolvedHelperName,
      budgetAmount,
    });

    task.assigneeId = helperProfileObjId;
    task.assigneeUid = helperUid;
    task.assignedAt = new Date();
    task.status = 'assigned';
    task.assignmentStatus = 'assigned';
    task.assignmentOffer = undefined;
    task.acceptedApplicationId = applicationId;
    applyAssignedHelperNameToTask(task as any, resolvedHelperName);
    await task.save();

    logger.info('Direct helper assigned', {
      taskId: task._id,
      helperUid,
      applicationId,
      assignedByUid,
    });

    const helperSnapshot = await resolveAssignedHelperSnapshot({
      helperName: resolvedHelperName,
      helperProfileId: helperProfileObjId,
      helperUid,
    });

    await notifyBookNowAssignment({
      actorUid: assignedByUid,
      taskId: String(task._id),
      taskTitle: String(task.title || 'your work'),
      customerUid: task.requesterUid,
      customerProfileId: task.requesterId,
      helperUid,
      helperName: helperSnapshot.name || resolvedHelperName,
      helperRating: helperSnapshot.rating,
      recipientRole: 'tasker',
    });

    return { assignment, task };
  }

  static async unassignHelper(params: {
    taskId: string;
    escrowId?: string;
    unassignedByUid: string;
    onlyIfNotStarted?: boolean;
    expectedPartnerUid?: string;
    expectedPartnerId?: mongoose.Types.ObjectId;
    reason?: 'service_area_changed';
  }) {
    const {
      taskId,
      escrowId,
      unassignedByUid,
      onlyIfNotStarted,
      expectedPartnerUid,
      expectedPartnerId,
      reason,
    } = params;

    let task = await Task.findById(taskId);
    if (!task) throw new NotFoundError('Task not found');

    const oldHelperUid = task.assigneeUid;
    const acceptedApplicationId = task.acceptedApplicationId;

    if (onlyIfNotStarted) {
      task = await Task.findOneAndUpdate(
        {
          _id: task._id,
          status: 'assigned',
          executionPhase: { $nin: ['on_the_way', 'arrived', 'started', 'in_progress', 'completed'] },
          journeyStarted: { $in: [null] },
          onTheWayAt: { $in: [null] },
          arrivedAt: { $in: [null] },
          startedAt: { $in: [null] },
          inProgressAt: { $in: [null] },
          completedAt: { $in: [null] },
          ...(expectedPartnerUid || expectedPartnerId
            ? {
                $or: [
                  ...(expectedPartnerUid
                    ? [{ partnerUid: expectedPartnerUid }, { assigneeUid: expectedPartnerUid }]
                    : []),
                  ...(expectedPartnerId
                    ? [{ partnerId: expectedPartnerId }, { assigneeId: expectedPartnerId }]
                    : []),
                ],
              }
            : {}),
        },
        {
          $set: {
            assigneeId: null,
            assigneeUid: null,
            assignedHelperName: null,
            assignedToName: null,
            assigneeName: null,
            status: 'open',
            acceptedApplicationId: null,
            partnerId: null,
            partnerUid: null,
            partnerAcceptedAt: null,
          },
          $unset: {
            assignedAt: '',
            assignmentStatus: '',
          },
        },
        { new: true },
      );
      if (!task) {
        logger.info('Skipped service-area unassignment because the task is no longer unstarted', {
          taskId,
        });
        return { task: null };
      }
    }

    const activeAssignment = await Assignment.findOne({
      taskId: task._id,
      status: { $in: ['assigned', 'pending'] },
    });

    // Cancel existing active assignments
    await Assignment.updateMany(
      {
        taskId: task._id,
        status: { $in: ['assigned', 'pending'] },
      },
      { $set: { status: 'cancelled' } }
    );

    if (activeAssignment) {
      await AssignmentLog.create({
        assignmentId: activeAssignment._id,
        action: 'manual_unassign',
        actorUid: unassignedByUid,
        metadata: { oldHelperUid, ...(reason ? { reason } : {}) },
      });
    } else {
      logger.info('No active assignment record found for unassignment log', { taskId: task._id });
    }

    // Remove/cancel the accepted application
    if (acceptedApplicationId) {
      await TaskApplication.findByIdAndUpdate(acceptedApplicationId, {
        $set: { status: 'cancelled' },
      });
    }

    if (!onlyIfNotStarted) {
      // Reset task fields
      task.assigneeId = null;
      task.assigneeUid = null;
      task.assignedHelperName = null;
      task.assignedToName = null;
      task.assigneeName = null;
      task.assignedAt = undefined;
      task.status = 'open';
      task.assignmentStatus = undefined;
      task.acceptedApplicationId = null;
      // Also clear partner fields so normalizeTask's fallback chain doesn't
      // resurface the old partner when the task is re-fetched after unassign
      (task as any).partnerId = null;
      (task as any).partnerUid = null;
      (task as any).partnerAcceptedAt = null;
      await task.save();
    }

    // Reset escrow performer to pending_assignment
    let resolvedEscrowId = escrowId;
    if (!resolvedEscrowId) {
      try {
        const item = await BookingItem.findOne({ taskId: task._id }).lean();
        if (item && item.orderId) {
          const order = await BookingOrder.findOne({ orderId: item.orderId }).select('paymentEscrowId').lean();
          if (order?.paymentEscrowId) {
            resolvedEscrowId = order.paymentEscrowId;
          }
        }
      } catch (resolveErr: any) {
        logger.warn('Failed to resolve escrowId for unassignment', { taskId, error: resolveErr?.message });
      }
    }

    if (resolvedEscrowId) {
      try {
        await PaymentClient.detachPerformerFromEscrow(resolvedEscrowId);
      } catch (err: any) {
        logger.warn('Failed to detach performer from escrow (non-blocking)', {
          escrowId: resolvedEscrowId,
          error: err?.message,
        });
      }
    }

    // Emit socket event so customer & helper UIs update in real-time
    try {
      const taskJson = task.toObject();
      emitTaskStatusChanged(taskId, taskJson);
    } catch (err: any) {
      logger.warn('Failed to emit socket event on unassign', { taskId, error: err?.message });
    }

    // Notify customer that helper was unassigned
    if (task.requesterUid) {
      try {
        await InAppNotificationClient.send({
          userId: task.requesterUid,
          title: 'Helper unassigned',
          body: reason === 'service_area_changed'
            ? `The partner assigned to your task "${task.title}" is no longer available for this service area.`
            : `The helper assigned to your task "${task.title}" has been unassigned by operations.`,
          type: 'info',
          category: 'taskUpdates',
          data: { taskId, action: 'unassigned' },
        });
      } catch (err: any) {
        logger.warn('Failed to send unassign notification to customer', { taskId, error: err?.message });
      }
    }

    // Notify old helper that they were unassigned
    if (oldHelperUid) {
      try {
        await InAppNotificationClient.send({
          userId: oldHelperUid,
          title: 'Task unassigned',
          body: reason === 'service_area_changed'
            ? `You have been unassigned from task "${task.title}" because your service area changed.`
            : `You have been unassigned from task "${task.title}" by operations.`,
          type: 'info',
          category: 'taskUpdates',
          data: { taskId, action: 'unassigned', recipientRole: 'partner' },
        });

        await NotificationClient.send({
          eventKey: NOTIFICATION_EVENT_KEYS.TASK_UPDATED,
          category: 'taskUpdates',
          recipientRole: 'partner',
          actorId: unassignedByUid,
          recipients: [oldHelperUid],
          entity: { type: 'task', id: taskId },
          title: 'Task unassigned',
          body: reason === 'service_area_changed'
            ? `You have been unassigned from task "${task.title}" because your service area changed.`
            : `You have been unassigned from task "${task.title}" by operations.`,
          data: { taskId, action: 'unassigned', recipientRole: 'partner' },
        });
      } catch (err: any) {
        logger.warn('Failed to send unassign notification to helper', { taskId, error: err?.message });
      }
    }

    logger.info('Helper unassigned from Book Now task', {
      taskId,
      oldHelperUid,
      unassignedByUid,
      reason,
    });

    return { task };
  }

  /**
   * Admin assigns a user as a PARTNER to a Book Now task.
   * Sets task.partnerId + task.partnerUid so the task shows in the partner's
   * "my-leads" screen. Does NOT create a TaskApplication, so it will NOT
   * appear in the helper/tasker home screen.
   */
  static async reassignQcPartnerDirect(params: {
    taskId: string;
    partnerUid: string;
    partnerProfileId: string;
    partnerName?: string;
    partnerPhone?: string;
    assignedByUid: string;
  }) {
    return AssignmentService.assignPartnerDirect({
      ...params,
      allowReassignment: true,
      forceQcOrder: true,
    });
  }

  static async assignQcPartnerDirect(params: {
    taskId: string;
    partnerUid: string;
    partnerProfileId: string;
    partnerName?: string;
    partnerPhone?: string;
    assignedByUid: string;
  }) {
    return AssignmentService.assignPartnerDirect({
      ...params,
      forceQcOrder: true,
    });
  }

  static async assignPartnerDirect(params: {
    taskId: string;
    partnerUid: string;
    partnerProfileId: string;
    partnerName?: string;
    partnerPhone?: string;
    assignedByUid: string;
    allowReassignment?: boolean;
    forceQcOrder?: boolean;
  }) {
    const {
      taskId,
      partnerUid,
      partnerProfileId,
      partnerName,
      partnerPhone,
      assignedByUid,
      allowReassignment = false,
      forceQcOrder = false,
    } = params;

    const task = allowReassignment || forceQcOrder ? null : await Task.findById(taskId);
    if (!task) {
      const qcOrder = await findQcOrderById(taskId);
      if (!qcOrder) throw new NotFoundError('Task or Quick Commerce order not found');

      if (isTerminalQcOrder(qcOrder)) {
        throw new ConflictError('This Quick Commerce order can no longer be assigned');
      }
      if (!mongoose.Types.ObjectId.isValid(partnerProfileId) || !partnerUid) {
        throw new BadRequestError('Partner identity is required');
      }
      const hasCurrentAssignment = [
        qcOrder.partnerId,
        qcOrder.assigneeId,
        qcOrder.partnerUid,
        qcOrder.assigneeUid,
        qcOrder.assignedTo?.userId,
        qcOrder.assignedTo?.profileId,
      ].some((value) => value !== null && value !== undefined && String(value).trim() !== '');
      if (allowReassignment && !hasCurrentAssignment) {
        throw new ConflictError(
          'This Quick Commerce order is no longer assigned; refresh and assign it normally',
        );
      }

      const partnerProfileObjId = new mongoose.Types.ObjectId(partnerProfileId);
      if (allowReassignment) {
        const currentUid =
          qcOrder.partnerUid || qcOrder.assigneeUid || qcOrder.assignedTo?.userId;
        const currentProfileId =
          qcOrder.partnerId || qcOrder.assigneeId || qcOrder.assignedTo?.profileId;
        if (
          String(currentUid || '') === partnerUid &&
          String(currentProfileId || '') === String(partnerProfileObjId)
        ) {
          throw new ConflictError('This partner is already assigned to the Quick Commerce order');
        }
      }

      const partnerSnapshot = await resolveAssignedHelperSnapshot({
        helperName: partnerName,
        helperProfileId: partnerProfileObjId,
        helperUid: partnerUid,
      });
      const resolvedPartnerName =
        partnerSnapshot.name || String(partnerName || 'Delivery Partner').trim();
      const now = new Date();

      const previousAttempts = Array.isArray(qcOrder.assignmentAttempts)
        ? qcOrder.assignmentAttempts.map((attempt: any) => ({ ...attempt }))
        : [];
      if (hasCurrentAssignment) {
        const previousName =
          qcOrder.assignedHelperName ||
          qcOrder.assignedToName ||
          qcOrder.assigneeName ||
          qcOrder.assignedTo?.name;
        const previousUid =
          qcOrder.partnerUid ||
          qcOrder.assigneeUid ||
          qcOrder.assignedTo?.userId;
        const previousProfileId =
          qcOrder.partnerId ||
          qcOrder.assigneeId ||
          qcOrder.assignedTo?.profileId;
        if (
          previousUid !== partnerUid ||
          String(previousProfileId || '') !== String(partnerProfileObjId)
        ) {
          let previousAttemptIndex = -1;
          for (let i = previousAttempts.length - 1; i >= 0; i -= 1) {
            const attempt = previousAttempts[i];
            const isActive = attempt.status === 'assigned' || attempt.status === 'accepted';
            const matchesPreviousPartner =
              (!previousUid && !previousProfileId) ||
              (previousUid && String(attempt.partnerUid || '') === String(previousUid)) ||
              (previousProfileId &&
                String(attempt.partnerId || '') === String(previousProfileId));
            if (isActive && matchesPreviousPartner) {
              previousAttemptIndex = i;
              break;
            }
          }
          if (previousAttemptIndex >= 0) {
            previousAttempts[previousAttemptIndex] = {
              ...previousAttempts[previousAttemptIndex],
              status: 'unassigned',
              cancelledAt: now,
              cancellationReason: 'Reassigned to another partner by admin',
            };
          } else {
            previousAttempts.push({
              attempt: previousAttempts.length + 1,
              partnerId: previousProfileId || null,
              partnerUid: previousUid || null,
              partnerName: previousName || null,
              partnerPhone: qcOrder.partnerPhone || qcOrder.assignedTo?.phone || null,
              assignedAt: qcOrder.assignedAt || qcOrder.assignedTo?.assignedAt || now,
              status: 'unassigned',
              cancelledAt: now,
              cancellationReason: 'Reassigned to another partner by admin',
            });
          }
        }
      }

      previousAttempts.push({
        attempt: previousAttempts.length + 1,
        partnerId: partnerProfileObjId,
        partnerUid,
        partnerName: resolvedPartnerName,
        partnerPhone: partnerPhone || null,
        assignedAt: now,
        status: 'assigned',
      });

      const updateFields: Record<string, any> = {
        partnerId: partnerProfileObjId,
        partnerUid,
        partnerName: resolvedPartnerName,
        assigneeId: partnerProfileObjId,
        assigneeUid: partnerUid,
        assigneeName: resolvedPartnerName,
        assignedHelperName: resolvedPartnerName,
        assignedToName: resolvedPartnerName,
        assignedTo: {
          userId: partnerUid,
          profileId: String(partnerProfileObjId),
          name: resolvedPartnerName,
          phone: partnerPhone,
          role: 'partner',
          assignedAt: now,
        },
        assignedAt: now,
        partnerAcceptedAt: null,
        assignmentStatus: 'assigned',
        assignmentAttempts: previousAttempts,
        confirmed: false,
        confirmedAt: null,
        confirmed_at: null,
        status: 'assigned',
        fulfillmentStatus: qcFulfillmentStatusAfterPartnerAssignment(qcOrder),
        updatedAt: now,
      };

      const updatedOrder = await withQcPartnerAssignmentLock(
        partnerProfileObjId,
        partnerUid,
        async () => {
          const eligibility = await AssignmentService.getQcPartnerEligibility({
            orderId: String(qcOrder._id),
            partnerUid,
            partnerProfileId,
            allowAssignedOrder: allowReassignment,
          });
          if (!eligibility.eligible) {
            throw new ForbiddenError(
              `Partner is not eligible: ${eligibility.reasons.join('; ')}`,
            );
          }

          const updated = await updateQcOrderIfUnchanged(qcOrder, updateFields);
          if (!updated) {
            throw new ConflictError('Quick Commerce order assignment could not be persisted');
          }
          return updated;
        },
      );

      const normalized = normalizeQcOrderToTask(updatedOrder);
      try {
        emitTaskStatusChanged(String(qcOrder._id), normalized);
      } catch (error) {
        logger.warn('Failed to emit Quick Commerce assignment event', {
          orderId: String(qcOrder._id),
          error: error instanceof Error ? error.message : String(error),
        });
      }

      await notifyBookNowAssignment({
        actorUid: assignedByUid,
        taskId: String(qcOrder._id),
        taskTitle: String(updatedOrder.title || `Quick Commerce order ${updatedOrder.orderNumber || ''}`),
        customerUid: updatedOrder.requesterUid || updatedOrder.userId,
        customerProfileId: updatedOrder.requesterId,
        helperUid: partnerUid,
        helperName: resolvedPartnerName,
        helperRating: partnerSnapshot.rating,
        recipientRole: 'partner',
      });

      logger.info('Direct partner assigned (Quick Commerce)', {
        orderId: String(qcOrder._id),
        partnerUid,
        assignedByUid,
      });

      return { order: normalized, task: normalized, partnerUid };
    }

    // Cancel existing active assignments
    await Assignment.updateMany(
      { taskId: task._id, status: { $in: ['assigned', 'pending'] } },
      { $set: { status: 'cancelled' } }
    );

    // Cancel old helper's TaskApplication so they no longer see this task in helper screen
    if (task.acceptedApplicationId) {
      await TaskApplication.findByIdAndUpdate(task.acceptedApplicationId, {
        $set: { status: 'cancelled' },
      });
    }

    const partnerProfileObjId = new mongoose.Types.ObjectId(partnerProfileId);

    // Resolve bookingOrderId and bookingItemId for assignment validation
    let bookingOrderId = task.bookingOrderId;
    let bookingItemId = (task as any).bookingItemId;

    if (!bookingItemId) {
      const resolved = await AssignmentService.findOrderIdForTaskAdmin(task._id.toString());
      if (resolved) {
        bookingOrderId = resolved.orderId;
        bookingItemId = resolved.bookingItemId;
      }
    }

    // Create assignment record for audit trail
    const assignment = await Assignment.create({
      bookingOrderId: bookingOrderId || 'direct',
      bookingItemId: bookingItemId ? new mongoose.Types.ObjectId(bookingItemId) : task._id,
      taskId: task._id,
      helperUid: partnerUid,
      helperProfileId: partnerProfileObjId,
      assignmentMode: 'manual',
      status: 'assigned',
      assignedByUid,
      assignedAt: new Date(),
    });

    await AssignmentLog.create({
      assignmentId: assignment._id,
      action: 'manual_partner_assign_direct',
      actorUid: assignedByUid,
      metadata: { partnerUid, partnerProfileId },
    });

    const partnerSnapshot = await resolveAssignedHelperSnapshot({
      helperName: partnerName,
      helperProfileId: partnerProfileObjId,
      helperUid: partnerUid,
    });

    // Set partnerId/partnerUid so task shows in partner my-leads query
    // Do NOT set acceptedApplicationId — no TaskApplication is created
    task.assigneeId = partnerProfileObjId;
    task.assigneeUid = partnerUid;
    (task as any).partnerId = partnerProfileObjId;
    (task as any).partnerUid = partnerUid;
    (task as any).partnerAcceptedAt = new Date();
    task.assignedAt = new Date();
    task.status = 'assigned';
    task.assignmentStatus = 'assigned';
    task.assignmentOffer = undefined;
    task.acceptedApplicationId = null as any;
    applyAssignedHelperNameToTask(task as any, partnerSnapshot.name);
    // Older tasks can contain category values that are no longer in the
    // current enum, so validate only fields changed by this assignment.
    await task.save({ validateModifiedOnly: true });

    logger.info('Direct partner assigned (Book Now)', {
      taskId: task._id,
      partnerUid,
      assignedByUid,
    });

    await notifyBookNowAssignment({
      actorUid: assignedByUid,
      taskId: String(task._id),
      taskTitle: String(task.title || 'your booking'),
      customerUid: task.requesterUid,
      customerProfileId: task.requesterId,
      helperUid: partnerUid,
      helperName: partnerSnapshot.name,
      helperRating: partnerSnapshot.rating,
      recipientRole: 'partner',
    });

    return { assignment, task };
  }
}
