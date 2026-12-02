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
  }) {
    const { taskId, escrowId, unassignedByUid } = params;

    const task = await Task.findById(taskId);
    if (!task) throw new NotFoundError('Task not found');

    const oldHelperUid = task.assigneeUid;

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
        metadata: { oldHelperUid },
      });
    } else {
      logger.info('No active assignment record found for unassignment log', { taskId: task._id });
    }

    // Remove/cancel the accepted application
    if (task.acceptedApplicationId) {
      await TaskApplication.findByIdAndUpdate(task.acceptedApplicationId, {
        $set: { status: 'cancelled' },
      });
    }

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
          body: `The helper assigned to your task "${task.title}" has been unassigned by operations.`,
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
          body: `You have been unassigned from task "${task.title}" by operations.`,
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
          body: `You have been unassigned from task "${task.title}" by operations.`,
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
    });

    return { task };
  }

  /**
   * Admin assigns a user as a PARTNER to a Book Now task.
   * Sets task.partnerId + task.partnerUid so the task shows in the partner's
   * "my-leads" screen. Does NOT create a TaskApplication, so it will NOT
   * appear in the helper/tasker home screen.
   */
  static async assignPartnerDirect(params: {
    taskId: string;
    partnerUid: string;
    partnerProfileId: string;
    partnerName?: string;
    assignedByUid: string;
  }) {
    const { taskId, partnerUid, partnerProfileId, partnerName, assignedByUid } = params;

    const task = await Task.findById(taskId);
    if (!task) throw new NotFoundError('Task not found');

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
