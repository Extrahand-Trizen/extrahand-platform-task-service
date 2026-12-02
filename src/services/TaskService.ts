import mongoose from "mongoose";
import Task, { ITask } from "../models/Task";
import TaskLiveLocation from "../models/TaskLiveLocation";
import { buildOriginalScheduleFields, buildRescheduleHistoryEntry } from "../models/rescheduleHistory";
import {
  BadRequestError,
  NotFoundError,
  ForbiddenError,
  ConflictError,
  ServiceUnavailableError,
} from "../errors/AppError";
import logger from "../config/logger";
import { TaskCategory, TaskStatus } from "../types";
import { NotificationClient } from "./NotificationClient";
import { EmailServiceClient } from "../clients/EmailServiceClient";
import { InAppNotificationClient } from "../clients/InAppNotificationClient";
import { fireWhatsAppNotify } from "../clients/WhatsAppClient";
import { fireDialogWhatsAppForUser } from "../clients/fireDialogWhatsAppForUser";
import { buildScheduleVersion } from "../utils/workSchedule";
import { taskOpenAppButton } from "../utils/whatsappTaskButtons";
import TaskApplication from "../models/TaskApplication";
import TaskQuestion from "../models/TaskQuestion";
import TaskFollow from "../models/TaskFollow";
import TaskReport from "../models/TaskReport";
import BookingOrder from "../models/BookingOrder";
import BookingItem from "../models/BookingItem";
import { PaymentClient } from "./PaymentClient";
import { config } from "../config/env";
import { emitTaskStatusChanged } from '../socket/socketHandlers';
import { getRedisClient, REDIS_TTLS } from '../config/redis';
import { notifyPosterOnTaskCompleted, resolveTaskParticipantUids } from "./taskCompletionPosterNotify";
import { notifyPartnerOnTaskCancelledByCustomer } from "./taskCancellationPartnerNotify";
import { acceptsPosterDummyStartOtp } from '../utils/startOtpBypass';
import { getMeaningfulTextError } from '../utils/textValidation';
import { isActiveEscrow } from '../utils/taskCommitment';
import { RecurringVisitService } from './RecurringVisitService';
import { getVisitsForPlan, findVisitForPlan } from './RecurringVisitPlanStore';
import { recurringVisitConfig } from '../config/recurringVisitConfig';
import { schedulePostCreateNotifications } from './taskPostCreateNotifications';
import { BookNowAutoAssignService } from './BookNowAutoAssignService';
import {
  isHourlyCleaningAssistTask,
  isPartnerOfferTask,
  partnerOfferTaskMongoFilter,
} from '../utils/partnerOfferTasks';
import { hasBookNowOfferStarted } from '../utils/bookNowOfferState';
import { notifyHelperRevisionRequested } from './revisionRequestedNotifications';
import { isBookNowTaskForCompletion } from '../utils/isBookNowTaskForCompletion';
import { assertMongoObjectIdTaskId } from '../utils/isMongoObjectId';
import { assertBookNowRaiseIssueAllowed } from '../utils/bookNowRaiseIssueWindow';
import { BOOK_NOW_PARTNER_PAYOUT_COPY } from '../constants/bookNowPartnerPayoutCopy';
import { buildCreateTaskApiResponse } from '../utils/buildCreateTaskApiResponse';
import { applyTaskAreaToLocation } from '../utils/resolveTaskArea';
import { enforcesOneTimePosterBudgetFormEdit, taskHasPickDropDetails } from '../utils/posterBudgetEditRules';
import { sanitizeRequesterTaskUpdate } from '../utils/taskUpdateAllowlist';
import { parseIncomingCalendarDate } from '../utils/recurringVisitScheduleBuilder';
import {
  normalizeQcOrderToTask,
  findQcOrderById,
  updateQcOrderById,
  incrementQcStartOtpAttempts,
  claimQcStartOtpVerification,
} from '../utils/qcOrderTaskAdapter';
import {
  buildJourneyStartedRecord,
  needsJourneyStartedUpdate,
} from '../utils/journeyStarted';
import { invalidatePartnerLocationSubject } from './PartnerLocationService';
import {
  createStartOtpNotificationJobKey,
  enqueueStartOtpNotifications,
} from './TaskStartOtpNotificationQueue';
import {
  isRecurringVisitPlanTask,
  RECURRING_META_TAG_PREFIX,
} from '../utils/recurringVisitMeta';
import { resolveTaskStartForCancellationPolicy } from './cancellation/cancellationContext';
import { formatPaymentCancellationError } from '../utils/paymentCancellationError';
import { HourlyHelperLocationAvailabilityService } from './HourlyHelperLocationAvailabilityService';
import {
  isHourlyHelperTask,
  PostCompareLocationAvailabilityService,
} from './PostCompareLocationAvailabilityService';
import {
  MY_TASKS_LIST_SELECT,
  buildApplicationPreviewsForTasks,
  buildRecurringSummary,
  parseMyTasksInclude,
  truncateDescription,
} from './myTasksEnrichment';
import {
  evaluateBookingLineReschedulePolicy,
  evaluateTaskReschedulePolicy,
  resolveReschedulePartnerState,
  resolveScheduledAt,
} from '../utils/reschedulePolicy';

const MAX_NORMAL_TASK_RESCHEDULES = 2;
const NORMAL_TASK_RESCHEDULE_SLOTS = [
  '8:00 AM',
  '8:30 AM',
  '9:00 AM',
  '9:30 AM',
  '10:00 AM',
  '10:30 AM',
  '11:00 AM',
  '11:30 AM',
  '12:00 PM',
  '12:30 PM',
  '1:00 PM',
  '1:30 PM',
  '2:00 PM',
  '2:30 PM',
  '3:00 PM',
  '3:30 PM',
  '4:00 PM',
  '4:30 PM',
  '5:00 PM',
  '5:30 PM',
  '6:00 PM',
  '6:30 PM',
  '7:00 PM',
  '7:30 PM',
  '8:00 PM',
];

function parseNormalTaskCalendarDate(date: string): Date {
  const trimmed = String(date || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    throw new BadRequestError('scheduledDate must be YYYY-MM-DD');
  }
  return new Date(`${trimmed}T00:00:00.000+05:30`);
}

function parseNormalTaskSlotMinutes(slot: string): number | null {
  const match = String(slot || '').trim().match(/^(\d{1,2}):(\d{2})\s*(AM|PM)$/i);
  if (!match) return null;
  let hours = Number(match[1]);
  const minutes = Number(match[2]);
  const period = match[3].toUpperCase();
  if (period === 'PM' && hours !== 12) hours += 12;
  if (period === 'AM' && hours === 12) hours = 0;
  return hours * 60 + minutes;
}

function normalTaskMinutesToSlot(totalMinutes: number): string {
  const h24 = Math.floor(totalMinutes / 60) % 24;
  const minutes = totalMinutes % 60;
  const period = h24 >= 12 ? 'PM' : 'AM';
  const h12 = h24 % 12 || 12;
  return `${h12}:${minutes.toString().padStart(2, '0')} ${period}`;
}

function normalTaskSlotEnd(start: string): string {
  const minutes = parseNormalTaskSlotMinutes(start);
  return minutes == null ? '' : normalTaskMinutesToSlot(minutes + 30);
}

function normalizeNormalTaskSlot(slot: string): string {
  const minutes = parseNormalTaskSlotMinutes(slot);
  return minutes == null ? String(slot || '').trim() : normalTaskMinutesToSlot(minutes);
}

// Helper function to map frontend category values to backend enum values
export function normalizeCreateTaskPayload(taskData: any): any {
  const normalized = { ...taskData };

  const serviceRecipient = normalized.serviceRecipient;
  normalized.serviceRecipient =
    serviceRecipient && typeof serviceRecipient === 'object' && !Array.isArray(serviceRecipient)
      ? { ...serviceRecipient, type: serviceRecipient.type || 'self' }
      : { type: 'self' };

  const categoryValue = normalized.category ?? normalized.type ?? normalized.categorySlug;
  if (typeof categoryValue === 'string' && categoryValue.trim()) {
    normalized.category = mapCategoryToEnum(categoryValue);
  }

  if (typeof normalized.dateOption === 'string') {
    const value = String(normalized.dateOption).trim().toLowerCase().replace(/[_\s]+/g, '-');
    const dateMap: Record<string, string> = {
      'ondate': 'on-date',
      'on-date': 'on-date',
      'beforedate': 'before-date',
      'before-date': 'before-date',
      'before': 'before-date',
      'flexible': 'flexible',
      'on_date': 'on-date',
      'before_date': 'before-date',
      'anytime': 'flexible',
    };
    const validDateOptions = new Set(['flexible', 'on-date', 'before-date']);
    normalized.dateOption = dateMap[value] ?? (validDateOptions.has(value) ? value : 'flexible');
  }

  if (typeof normalized.timeSlot === 'string') {
    const value = String(normalized.timeSlot).trim().toLowerCase().replace(/[_\s]+/g, '-');
    const timeSlotMap: Record<string, string> = {
      morning: 'morning',
      'mid-day': 'midday',
      midday: 'midday',
      afternoon: 'afternoon',
      evening: 'evening',
      'morning-1': 'morning',
      'afternoon-1': 'afternoon',
      'evening-1': 'evening',
    };
    const validTimeSlots = new Set(['morning', 'midday', 'afternoon', 'evening']);
    normalized.timeSlot = timeSlotMap[value] ?? (validTimeSlots.has(value) ? value : undefined);
  }

  if (typeof normalized.flexibility === 'string') {
    const value = String(normalized.flexibility).trim().toLowerCase().replace(/[_\s]+/g, '-');
    const flexibilityMap: Record<string, string> = {
      exact: 'strict',
      strict: 'strict',
      flexible: 'flexible',
      'very-flexible': 'flexible',
      'very_flexible': 'flexible',
      anytime: 'anytime',
      'any-time': 'anytime',
    };
    const validFlexibility = new Set(['strict', 'flexible', 'anytime']);
    normalized.flexibility = flexibilityMap[value] ?? (validFlexibility.has(value) ? value : 'flexible');
  }

  if (normalized.recurring && typeof normalized.recurring === 'object') {
    const recurring = { ...normalized.recurring };
    if (typeof recurring.frequency === 'string') {
      const value = String(recurring.frequency).trim().toLowerCase();
      const frequencyMap: Record<string, string> = {
        daily: 'daily',
        weekly: 'weekly',
        biweekly: 'weekly',
        monthly: 'custom',
        custom: 'custom',
      };
      recurring.frequency = frequencyMap[value] ?? 'custom';
    }
    normalized.recurring = recurring;
  }

  if (normalized.budget && typeof normalized.budget === 'object' && typeof normalized.budget.amount === 'string') {
    const parsed = Number(normalized.budget.amount);
    normalized.budget.amount = Number.isFinite(parsed) ? parsed : 0;
  }

  if (normalized.budgetType && !['fixed', 'hourly'].includes(String(normalized.budgetType).toLowerCase())) {
    normalized.budgetType = 'fixed';
  }

  return normalized;
}

function mapCategoryToEnum(frontendCategory: string | undefined): TaskCategory {
  if (!frontendCategory) return "other";

  const categoryMap: Record<string, TaskCategory> = {
    // Exact matches
    cleaning: "cleaning",
    repair: "repair",
    delivery: "delivery",
    assembly: "assembly",
    gardening: "gardening",
    petcare: "petcare",
    other: "other",

    // Frontend variations to backend enum
    Cleaning: "cleaning",
    Repair: "repair",
    Delivery: "delivery",
    Assembly: "assembly",
    Gardening: "gardening",
    "Pet Care": "petcare",
    Petcare: "petcare",
    Other: "other",

    // Common variations
    "Home Services": "other",
    "Home Cleaning": "cleaning",
    "House Cleaning": "cleaning",
    Plumbing: "repair",
    Electrical: "repair",
    Carpentry: "repair",
    Moving: "delivery",
    Transport: "delivery",
    "Furniture Assembly": "assembly",
    "IKEA Assembly": "assembly",
    "Garden Maintenance": "gardening",
    "Pet Sitting": "petcare",
    "Dog Walking": "petcare",
    General: "other",
    Miscellaneous: "other",

    // Frontend category slugs
    "home-cleaning": "cleaning",
    "deep-cleaning": "cleaning",
    plumbing: "repair",
    "water-tanker-services": "delivery",
    electrical: "repair",
    carpenter: "repair",
    painting: "repair",
    "ac-repair": "repair",
    "appliance-repair": "repair",
    "pest-control": "repair",
    "car-washing": "cleaning",
    "roadside-assistance": "repair",
    maid: "cleaning",
    "personal-assistances": "other",
    "personal-assistance": "other",
    "Roadside Assistance": "repair",
    Maid: "cleaning",
    "Personal Assistance": "other",
    // Book Now Hourly Helper (catalog slug / mistaken SKU taskCategory)
    helper: "other",
    "hourly-helper": "other",
    "hourly-based": "other",
    handyperson: "repair",
    "furniture-assembly": "assembly",
    "security-patrol": "other",
    "beauty-services": "other",
    "massage-spa": "other",
    "fitness-trainers": "other",
    tutors: "other",
    "it-support": "repair",
    "photographer-videographer": "other",
    "event-services": "other",
    "pet-services": "petcare",
    "driver-chauffeur": "delivery",
    "cooking-home-chef": "other",
    "laundry-ironing": "cleaning",
    "senior-care-elder-care": "other",

    // Post-a-task grouped categories (web app)
    "it-computer-support": "repair",
    "repair-maintenance": "repair",
    design: "other",
    events: "other",
    "personal-lifestyle": "other",
    "care-services": "other",
    "education-training": "other",
    "professional-services": "other",

    // Packers & Movers
    "packers-movers": "packers-movers",
    "Packers & Movers": "packers-movers",
    "packers-and-movers": "packers-movers",
    "home-shifting": "packers-movers",
    "office-relocation": "packers-movers",
    moving: "packers-movers",
    relocation: "packers-movers",

    // Delivery / Pickup subcategories
    "delivery-pickup-services": "delivery",
    "grocery-pickup": "delivery",
    "medicine-pickup": "delivery",
    "pick-drop": "delivery",
    "pick-and-drop": "delivery",
    "Grocery Pickup": "delivery",
    "Medicine Pickup": "delivery",
    "Pick & Drop": "delivery",
  };

  // Try exact match first, then case-insensitive match
  const normalizedCategory = frontendCategory.toString().toLowerCase().trim();

  // Check exact match
  if (categoryMap[frontendCategory]) {
    return categoryMap[frontendCategory];
  }

  // Check normalized match
  if (categoryMap[normalizedCategory]) {
    return categoryMap[normalizedCategory];
  }

  // Check if it contains any of our keywords
  for (const [key, value] of Object.entries(categoryMap)) {
    if (
      normalizedCategory.includes(key.toLowerCase()) ||
      key.toLowerCase().includes(normalizedCategory)
    ) {
      return value;
    }
  }

  // Default fallback
  logger.warn(
    `âš ï¸ Unknown category: "${frontendCategory}", defaulting to "other"`
  );
  return "other";
}

function hasOpenInStatusFilter(
  status?: TaskStatus | TaskStatus[] | string | string[],
): boolean {
  if (!status) return false;
  if (Array.isArray(status)) return status.includes("open");
  return status === "open";
}

function buildLiveOpenExpiryClause(now: Date): any {
  return {
    $or: [
      { expiresAt: { $exists: false } },
      { expiresAt: null },
      { expiresAt: { $gt: now } },
    ],
  };
}

function normalizeDateOnly(value: Date): Date {
  const d = new Date(value);
  d.setHours(0, 0, 0, 0);
  return d;
}

function buildScheduleDates(params: {
  startDate: Date;
  endDate: Date;
  frequency: "daily" | "weekly" | "custom";
  maxOccurrences: number;
}): Date[] {
  const { startDate, endDate, frequency, maxOccurrences } = params;
  const dates: Date[] = [];
  const stepDays = frequency === "weekly" ? 7 : 1;

  let current = normalizeDateOnly(startDate);
  const last = normalizeDateOnly(endDate);

  while (current.getTime() <= last.getTime()) {
    dates.push(new Date(current));
    if (dates.length >= maxOccurrences) break;
    const next = new Date(current);
    next.setDate(next.getDate() + stepDays);
    current = next;
  }

  return dates;
}

// Pagination caps for Atlas M0 safety (avoid large skip() and unbounded list size)
const MAX_LIMIT = 50;
const MAX_PAGE = 100;

// Minimal fields for task list responses (omit long description and heavy arrays)
const TASK_LIST_SELECT =
  'title category categorySlug categoryLabel subcategory budget isNegotiable location status urgency priority requesterId assigneeId assignedAt views isFeatured expiresAt scheduledDate scheduledTimeStart scheduledTimeEnd dateOption timeSlot flexibility createdAt updatedAt packersMoversDetails groceryPickupDetails medicinePickupDetails pickDropDetails images bookingSource bookingOrderId parentTaskId recurringVisitId recurring recurringPlan activeVisitId tags posterBudgetEditedViaFormOnce rescheduleCount lastRescheduledAt originalScheduledDate originalScheduledTimeStart originalScheduledTimeEnd isDeletedByCustomer isDeletedBySupport';

async function enrichBookNowTaskScheduleFromBooking(task: ITask): Promise<ITask> {
  if (!isBookNowTaskForCompletion(task)) return task;

  const record = task as unknown as Record<string, any>;
  if (String(record.scheduledTimeStart || '').trim()) return task;

  const taskId = String(record._id || '').trim();
  const bookingOrderId = String(record.bookingOrderId || '').trim();
  if (!taskId && !bookingOrderId) return task;

  const item =
    taskId && mongoose.Types.ObjectId.isValid(taskId)
      ? await BookingItem.findOne({ taskId: new mongoose.Types.ObjectId(taskId) })
          .select('scheduledDate scheduledTimeStart scheduledTimeEnd timeSlot durationMinutes')
          .lean()
      : null;

  if (item) {
    record.scheduledDate = record.scheduledDate ?? item.scheduledDate;
    record.scheduledTimeStart = record.scheduledTimeStart ?? item.scheduledTimeStart;
    record.scheduledTimeEnd = record.scheduledTimeEnd ?? item.scheduledTimeEnd;
    record.timeSlot = record.timeSlot ?? item.timeSlot;
    record.estimatedDuration = record.estimatedDuration ?? item.durationMinutes;
  }

  if (!String(record.scheduledTimeStart || '').trim() && bookingOrderId) {
    const order = await BookingOrder.findOne({ orderId: bookingOrderId })
      .select('scheduledDate scheduledTimeStart scheduledTimeEnd timeSlot')
      .lean();
    if (order) {
      record.scheduledDate = record.scheduledDate ?? order.scheduledDate;
      record.scheduledTimeStart = record.scheduledTimeStart ?? order.scheduledTimeStart;
      record.scheduledTimeEnd = record.scheduledTimeEnd ?? order.scheduledTimeEnd;
      record.timeSlot = record.timeSlot ?? order.timeSlot;
    }
  }

  return task;
}

/** Post & Choose only â€” Book Now tasks are assigned via ops, not helper browse. */
function buildMarketplaceBrowseClause(): Record<string, unknown> {
  return {
    $and: [
      {
        $or: [
          { bookingSource: { $exists: false } },
          { bookingSource: 'marketplace' },
        ],
      },
      {
        $or: [
          { bookingOrderId: { $exists: false } },
          { bookingOrderId: null },
          { bookingOrderId: '' },
        ],
      },
      {
        'assignmentOffer.stage': { $nin: ['preferred', 'area_rule', 'all'] },
      },
    ],
  };
}

/** Browse lists show parent plans only — not per-visit child tasks. */
function buildMarketplaceParentOnlyClause(): Record<string, unknown> {
  return {
    $or: [{ parentTaskId: { $exists: false } }, { parentTaskId: null }],
  };
}

/** Geospatial filter for nearby browse ($geoWithin works with createdAt sort; $near does not). */
function buildNearbyLocationClause(
  lng: number,
  lat: number,
  radiusKm: number,
): Record<string, unknown> {
  const radiusRadians = radiusKm / 6378.1;
  return {
    $or: [
      {
        'location.coordinates': {
          $geoWithin: {
            $centerSphere: [[lng, lat], radiusRadians],
          },
        },
      },
      { 'location.coordinates.0': { $exists: false } },
      { location: { $exists: false } },
    ],
  };
}

const START_OTP_MAX_ATTEMPTS = 5;

function generateStartOtpCode(): string {
  return Math.floor(1000 + Math.random() * 9000).toString();
}

function getPendingAdditionalQuoteRequest(task: ITask): any | null {
  const requests = Array.isArray((task as any)?.additionalQuoteRequests)
    ? ((task as any).additionalQuoteRequests as any[])
    : [];
  return requests.find((request) => request?.status === "pending") || null;
}

function emitTaskExecutionProgress(
  taskId: string,
  task: {
    status?: unknown;
    executionPhase?: unknown;
    onTheWayAt?: unknown;
    arrivedAt?: unknown;
  },
): void {
  emitTaskStatusChanged(taskId, {
    _id: taskId,
    status: task.status,
    executionPhase: task.executionPhase,
    onTheWayAt: task.onTheWayAt,
    arrivedAt: task.arrivedAt,
  });
}

function notifyCustomerOfHelperArrival(
  task: {
    requesterId?: unknown;
    requesterUid?: unknown;
    title?: unknown;
  },
  taskId: string,
  performerUid: string,
): void {
  setImmediate(async () => {
    try {
      let requesterUid = String(task.requesterUid || '').trim();
      const requesterProfileId = String(task.requesterId || '').trim();
      if (requesterProfileId && mongoose.Types.ObjectId.isValid(requesterProfileId)) {
        const requester = await mongoose.connection.collection('profiles').findOne(
          { _id: new mongoose.Types.ObjectId(requesterProfileId) },
          { projection: { uid: 1 } },
        );
        if (requester?.uid) requesterUid = String(requester.uid);
      }

      if (!requesterUid) {
        logger.warn('[TaskService] Arrival notification skipped: requester UID is unavailable', {
          taskId,
        });
        return;
      }

      const taskTitle = String(task.title || 'your work');
      const title = 'Your professional has arrived';
      const body = `Your professional has arrived for "${taskTitle}". Please share the start OTP to begin.`;
      const data = {
        taskId,
        taskTitle,
        status: 'assigned',
        executionPhase: 'arrived',
        action: 'arrived',
        eventKey: 'TASK_UPDATED',
        recipientRole: 'customer',
      };

      await Promise.all([
        NotificationClient.send({
          eventKey: 'TASK_UPDATED',
          category: 'taskUpdates',
          actorId: performerUid,
          recipients: [requesterUid],
          entity: { type: 'task', id: taskId },
          title,
          body,
          data,
        }),
        InAppNotificationClient.send({
          userId: requesterUid,
          title,
          body,
          type: 'info',
          category: 'taskUpdates',
          data,
        }),
      ]);
    } catch (error) {
      logger.error('[TaskService] Failed to notify customer of helper arrival', {
        taskId,
        error,
      });
    }
  });
}

export class TaskService {
  /**
   * Get all tasks with optional filtering
   */
  static async getTasks(filters: {
    status?: TaskStatus | TaskStatus[] | string | string[];
    excludeOverdue?: boolean | string;
    category?: TaskCategory | string | string[];
    city?: string;
    minBudget?: number;
    maxBudget?: number;
    search?: string;
    suburb?: string;
    remotely?: boolean | null;
    sortBy?: string;
    sortOrder?: 'asc' | 'desc';
    excludeRequesterId?: string;
    rejectedByHelperUid?: string;
    assigneeId?: string;
    posterUid?: string;
    requesterId?: string;
    bookingSource?: string;
    scheduledDateFrom?: string;
    scheduledDateTo?: string;
    /**
     * Server-side Book Now visibility guard (partner category ∩ work areas).
     * Only applied when bookingSource === 'book_now'.
     */
    partnerVisibilityFilter?: Record<string, any> | null;
    /** When true the requesting end user may not see ANY Book Now pool jobs. */
    partnerVisibilityBlocked?: boolean;
    /** Internal service caller (e.g. main-admin-service) */
    isInternalService?: boolean;
    limit?: number;
    page?: number;
  }): Promise<{ tasks: ITask[]; pagination: any }> {
    const { status, excludeOverdue, category, city, minBudget, maxBudget, search, suburb, remotely, sortBy, sortOrder, excludeRequesterId, rejectedByHelperUid, assigneeId, posterUid, requesterId, bookingSource, scheduledDateFrom, scheduledDateTo, partnerVisibilityFilter, partnerVisibilityBlocked, isInternalService, limit = 50, page = 1 } = filters;
    const effectiveLimit = Math.min(limit, MAX_LIMIT);
    const effectivePage = Math.min(Math.max(1, page), MAX_PAGE);
    const skip = (effectivePage - 1) * effectiveLimit;

    // End users explicitly requesting the Book Now pool who cannot be resolved
    // to a qualifying partner see no Book Now jobs at all.
    if (partnerVisibilityBlocked) {
      return {
        tasks: [],
        pagination: {
          page: effectivePage,
          limit: effectiveLimit,
          total: 0,
          pages: 0,
        },
      };
    }

    // Determine if this request is eligible for Redis caching (discover list shape)
    const hasCategory =
      Array.isArray(category) ? category.length > 0 : !!category;
    const hasBudgetFilter =
      typeof minBudget === "number" || typeof maxBudget === "number";
    const hasSearchOrSuburb = !!search || !!suburb;
    const hasRemotelyFilter = typeof remotely === "boolean";
    const hasUserSpecificFilter =
      !!excludeRequesterId || !!rejectedByHelperUid || !!assigneeId || !!posterUid || !!requesterId;
    const hasNonDefaultSort =
      !!sortBy && sortBy !== "recent";

    const isCacheable =
      !isInternalService &&
      bookingSource !== 'all' &&
      (status === "open" || (Array.isArray(status) && status.length === 1 && status[0] === "open")) &&
      !bookingSource &&
      !(excludeOverdue === true || excludeOverdue === 'true') &&
      !hasCategory &&
      !city &&
      !hasBudgetFilter &&
      !hasSearchOrSuburb &&
      !hasRemotelyFilter &&
      !hasUserSpecificFilter &&
      !hasNonDefaultSort &&
      effectiveLimit === 20 &&
      effectivePage >= 1 &&
      effectivePage <= 3;

    let cacheKey: string | null = null;

    if (isCacheable) {
      cacheKey = `tasks:list:open:marketplace:v2:p${effectivePage}:20`;

      try {
        const redis = getRedisClient();
        if (redis && cacheKey) {
          const cached = await redis.get(cacheKey);
          if (cached) {
            const parsed = JSON.parse(cached) as {
              tasks: ITask[];
              pagination: any;
            };
            logger.debug("Task list cache HIT", {
              key: cacheKey,
              page: effectivePage,
              taskCount: parsed.tasks.length,
            });
            return parsed;
          }
          logger.debug("Task list cache MISS", { key: cacheKey, page: effectivePage });
        }
      } catch (err) {
        logger.error("Redis get error for task list cache", {
          error: err instanceof Error ? err.message : "Unknown error",
        });
      }
    }

    // Build filters using $and to safely compose multiple $or filters
    const andClauses: any[] = [];

    // Soft-deleted tasks must never appear in normal task listings (works list, browse, search).
    // They are only accessible via the recycle bin.
    andClauses.push({
      isDeletedByCustomer: { $ne: true },
      isDeletedBySupport: { $ne: true },
    });

    if (rejectedByHelperUid) {
      andClauses.push({ rejectedByHelperUids: { $ne: rejectedByHelperUid } });
    }

    // When bookingSource is explicitly specified (admin view), skip the marketplace-only
    // clause so book_now tasks are visible. Otherwise apply it to protect helper browse.
    if (bookingSource && bookingSource !== 'all') {
      // Admin requested a specific booking source — filter directly by bookingSource
      if (bookingSource === 'book_now') {
        const bookNowClauses: any[] = [{ bookingSource: 'book_now' }];
        // Partner visibility guard: end users only receive Book Now jobs that
        // match their registered service categories AND their selected work
        // areas — enforced inside the query itself.
        if (partnerVisibilityFilter) {
          bookNowClauses.push(partnerVisibilityFilter);
        }
        andClauses.push({ $and: bookNowClauses });
      } else if (bookingSource === 'posted_task' || bookingSource === 'marketplace') {
        // Posted tasks: no bookingSource field, or marketplace
        andClauses.push({
          $or: [
            { bookingSource: { $exists: false } },
            { bookingSource: 'marketplace' },
          ],
        });
      }
    } else if (bookingSource === 'all' || isInternalService) {
      // Admin requested "all" work types (or internal service call) — include BOTH book_now and posted_task.
      // Do NOT apply the helper marketplace-only browse clause which excludes book_now tasks.
    } else {
      // Book Now tasks are not marketplace listings — hide from helper browse/discover.
      andClauses.push(buildMarketplaceBrowseClause());
      andClauses.push(buildMarketplaceParentOnlyClause());
    }

    // Status filter: support single value or array (e.g. "open,assigned" sent as array)
    if (status && status !== 'all') {
      if (status === 'overdue') {
        // scheduledDate is stored as UTC midnight for a calendar day — compare
        // against start of today (UTC), not wall-clock now, or "today" is overdue
        // as soon as the morning starts in IST.
        const startOfTodayUtc = normalizeDateOnly(new Date());
        andClauses.push({ status: 'open' });
        andClauses.push({ scheduledDate: { $lt: startOfTodayUtc } });
        andClauses.push({ dateOption: { $ne: 'flexible' } });
      } else if (status === 'open' && (excludeOverdue === true || excludeOverdue === 'true')) {
        const startOfTodayUtc = normalizeDateOnly(new Date());
        andClauses.push({ status: 'open' });
        andClauses.push({
          $or: [
            { scheduledDate: { $exists: false } },
            { scheduledDate: null },
            { dateOption: 'flexible' },
            { scheduledDate: { $gte: startOfTodayUtc } },
          ],
        });
      } else {
        if (Array.isArray(status) && status.length > 1) {
          andClauses.push({ status: { $in: status } });
        } else if (Array.isArray(status) && status.length === 1) {
          andClauses.push({ status: status[0] });
        } else if (typeof status === 'string') {
          andClauses.push({ status });
        }
      }
    }
    // Browse tasks should hide deadline-crossed open tasks at query time.
    if (hasOpenInStatusFilter(status)) {
      andClauses.push(buildLiveOpenExpiryClause(new Date()));
    }

    if (scheduledDateFrom || scheduledDateTo) {
      const scheduledDateRange: Record<string, Date> = {};
      if (scheduledDateFrom) {
        scheduledDateRange.$gte = new Date(`${scheduledDateFrom}T00:00:00.000+05:30`);
      }
      if (scheduledDateTo) {
        const endDate = new Date(`${scheduledDateTo}T00:00:00.000+05:30`);
        endDate.setDate(endDate.getDate() + 1);
        scheduledDateRange.$lt = endDate;
      }
      andClauses.push({ scheduledDate: scheduledDateRange });
    }

    if (excludeRequesterId && mongoose.Types.ObjectId.isValid(excludeRequesterId)) {
      andClauses.push({ requesterId: { $ne: new mongoose.Types.ObjectId(excludeRequesterId) } });
    }

    // Filter by assignee ID (for completed task stats)
    if (assigneeId && mongoose.Types.ObjectId.isValid(assigneeId)) {
      andClauses.push({ assigneeId: new mongoose.Types.ObjectId(assigneeId) });
    }

    // Filter by requester profile ID (customer "my tasks" style lists)
    if (requesterId && mongoose.Types.ObjectId.isValid(requesterId)) {
      andClauses.push({ requesterId: new mongoose.Types.ObjectId(requesterId) });
      andClauses.push({ isDeletedByCustomer: { $ne: true } });
    }

    // Filter by poster UID (for posted tasks)
    if (posterUid) {
      andClauses.push({ posterUid: posterUid });
      andClauses.push({ isDeletedByCustomer: { $ne: true } });
    }

    // Support multi-category (comma separated from query) or single category mapping
    if (category) {
      if (Array.isArray(category)) {
        const mapped = category.map((c) => mapCategoryToEnum(c));
        andClauses.push({ category: { $in: mapped } });
      } else {
        andClauses.push({ category: mapCategoryToEnum(category as string) });
      }
    }

    if (city) andClauses.push({ 'location.city': city });

    // Budget filters
    if (typeof minBudget === 'number' || typeof maxBudget === 'number') {
      const budgetFilter: any = {};
      if (typeof minBudget === 'number') budgetFilter.$gte = minBudget;
      if (typeof maxBudget === 'number') budgetFilter.$lte = maxBudget;
      andClauses.push({ 'budget.amount': budgetFilter });
    }

    // Suburb filter (match address or city)
    if (suburb) {
      const escaped = suburb.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const re = new RegExp(escaped, 'i');
      andClauses.push({ $or: [{ 'location.address': re }, { 'location.city': re }] });
    }

    // Remotely / In-person filters
    if (typeof remotely === 'boolean') {
      if (remotely === true) {
        // Remote tasks: tasks without coordinates/address
        andClauses.push({ $or: [{ location: { $exists: false } }, { 'location.coordinates.0': { $exists: false } }, { 'location.address': { $exists: false } }] });
      }
      // remotely === false: in-person filter â€” don't strictly exclude tasks without coordinates
      // to avoid hiding packers-movers and similar category-specific tasks
    }

    // Search across title, description, city and category
    if (search) {
      const escaped = search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const re = new RegExp(escaped, 'i');
      andClauses.push({
        $or: [
          { title: re },
          { description: re },
          { 'location.city': re },
          { category: re },
        ]
      });
    }

    const query = andClauses.length > 0 ? { $and: andClauses } : {};

    // Sorting
    const direction = sortOrder === 'asc' ? 1 : -1;
    let sortObj: any = { createdAt: -1 }; // default: recent
    if (sortBy) {
      if (sortBy === 'price-low') sortObj = { 'budget.amount': 1 };
      else if (sortBy === 'price-high') sortObj = { 'budget.amount': -1 };
      else if (sortBy === 'date') sortObj = { createdAt: direction };
      else if (sortBy === 'scheduledDate' || sortBy === 'dueDate') sortObj = { scheduledDate: direction };
      else sortObj = { createdAt: direction };
    }

    const tasks = await Task.find(query)
      .select(TASK_LIST_SELECT)
      .sort(sortObj)
      .skip(skip)
      .limit(effectiveLimit)
      .lean();

    const total = await Task.countDocuments(query);

    const result = {
      tasks: tasks as unknown as ITask[],
      pagination: {
        page: effectivePage,
        limit: effectiveLimit,
        total,
        pages: Math.ceil(total / effectiveLimit),
      },
    };

    if (cacheKey) {
      try {
        const redis = getRedisClient();
        if (redis) {
          await redis.set(cacheKey, JSON.stringify(result), 'EX', REDIS_TTLS.TASK_LIST_SECONDS);
          logger.info("Task list cache SET", {
            key: cacheKey,
            page: effectivePage,
            taskCount: result.tasks.length,
            ttlSeconds: REDIS_TTLS.TASK_LIST_SECONDS,
          });
        }
      } catch (err) {
        logger.error("Redis set error for task list cache", {
          error: err instanceof Error ? err.message : "Unknown error",
        });
      }
    }

    return result;
  }

  /**
   * Get nearby tasks using geospatial query
   */
  static async getNearbyTasks(params: {
    lat: number;
    lng: number;
    radiusKm?: number;
    limit?: number;
    page?: number;
    status?: TaskStatus | TaskStatus[] | string | string[];
    category?: TaskCategory | string | string[];
    city?: string;
    minBudget?: number;
    maxBudget?: number;
    search?: string;
    suburb?: string;
    remotely?: boolean | null;
    sortBy?: string;
    excludeRequesterId?: string;
    rejectedByHelperUid?: string;
    assigneeId?: string;
    posterUid?: string;
  }): Promise<{ tasks: ITask[]; pagination: any; location: any }> {
    const {
      lat,
      lng,
      radiusKm = 10,
      limit = 50,
      page = 1,
      status = "open",
      category,
      city,
      minBudget,
      maxBudget,
      search,
      suburb,
      remotely,
      sortBy,
      excludeRequesterId,
      rejectedByHelperUid,
      assigneeId,
      posterUid,
    } = params;
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
      throw new BadRequestError("Invalid latitude/longitude");
    }
    const effectiveLimit = Math.min(limit, MAX_LIMIT);
    const effectivePage = Math.min(Math.max(1, page), MAX_PAGE);
    const skip = (effectivePage - 1) * effectiveLimit;

    const andClauses: any[] = [];

    andClauses.push({
      isDeletedByCustomer: { $ne: true },
      isDeletedBySupport: { $ne: true },
    });

    // Book Now tasks are ops-assigned â€” exclude from helper browse/nearby.
    andClauses.push(buildMarketplaceBrowseClause());
    andClauses.push(buildMarketplaceParentOnlyClause());

    // Include nearby tasks (with coordinates) OR remote/packers-movers tasks (without coordinates)
    andClauses.push(buildNearbyLocationClause(lng, lat, radiusKm));

    // Status filter: support single value or array
    if (status) {
      if (Array.isArray(status) && status.length > 1) {
        andClauses.push({ status: { $in: status } });
      } else if (Array.isArray(status) && status.length === 1) {
        andClauses.push({ status: status[0] });
      } else if (typeof status === "string") {
        andClauses.push({ status });
      }
    }
    // Nearby browse should also hide deadline-crossed open tasks at query time.
    if (hasOpenInStatusFilter(status)) {
      andClauses.push(buildLiveOpenExpiryClause(new Date()));
    }

    if (excludeRequesterId && mongoose.Types.ObjectId.isValid(excludeRequesterId)) {
      andClauses.push({
        requesterId: { $ne: new mongoose.Types.ObjectId(excludeRequesterId) },
      });
    }
    if (rejectedByHelperUid) {
      andClauses.push({ rejectedByHelperUids: { $ne: rejectedByHelperUid } });
    }

    if (assigneeId && mongoose.Types.ObjectId.isValid(assigneeId)) {
      andClauses.push({ assigneeId: new mongoose.Types.ObjectId(assigneeId) });
    }

    if (posterUid) {
      andClauses.push({ posterUid });
      andClauses.push({ isDeletedByCustomer: { $ne: true } });
    }

    if (category) {
      if (Array.isArray(category)) {
        const mapped = category.map((c) => mapCategoryToEnum(c));
        andClauses.push({ category: { $in: mapped } });
      } else {
        andClauses.push({ category: mapCategoryToEnum(category as string) });
      }
    }

    if (city) andClauses.push({ "location.city": city });

    if (typeof minBudget === "number" || typeof maxBudget === "number") {
      const budgetFilter: any = {};
      if (typeof minBudget === "number") budgetFilter.$gte = minBudget;
      if (typeof maxBudget === "number") budgetFilter.$lte = maxBudget;
      andClauses.push({ "budget.amount": budgetFilter });
    }

    if (suburb) {
      const escaped = suburb.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const re = new RegExp(escaped, "i");
      andClauses.push({ $or: [{ "location.address": re }, { "location.city": re }] });
    }

    if (typeof remotely === "boolean") {
      if (remotely === true) {
        // Remote-only: tasks without coordinates
        andClauses.push({
          $or: [
            { location: { $exists: false } },
            { "location.coordinates.0": { $exists: false } },
            { "location.address": { $exists: false } },
          ],
        });
      }
      // remotely === false: in-person filter â€” but still include packers-movers (no coordinates)
      // We don't add a strict coordinates-required filter to avoid hiding packers-movers
    }

    if (search) {
      const escaped = search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const re = new RegExp(escaped, "i");
      andClauses.push({
        $or: [{ title: re }, { description: re }, { "location.city": re }, { category: re }],
      });
    }

    let sortObj: any = { createdAt: -1 };
    if (sortBy) {
      if (sortBy === "price-low") sortObj = { "budget.amount": 1 };
      else if (sortBy === "price-high") sortObj = { "budget.amount": -1 };
      else if (sortBy === "date") sortObj = { createdAt: 1 };
    }

    const query = andClauses.length > 0 ? { $and: andClauses } : {};

    const tasks = await Task.find(query)
      .select(TASK_LIST_SELECT)
      .skip(skip)
      .limit(effectiveLimit)
      .sort(sortObj)
      .lean();

    const total = await Task.countDocuments(query);

    return {
      tasks: tasks as unknown as ITask[],
      pagination: {
        page: effectivePage,
        limit: effectiveLimit,
        total,
        totalPages: Math.ceil(total / effectiveLimit),
      },
      location: {
        latitude: lat,
        longitude: lng,
        radiusKm,
      },
    };
  }

  /**
   * Get tasks posted by a user
   */
  static async getMyTasks(
    profileId: mongoose.Types.ObjectId,
    filters: {
      status?: TaskStatus;
      limit?: number;
      page?: number;
      include?: string;
    }
  ): Promise<{ tasks: ITask[]; pagination: any }> {
    const { status, limit = 50, page = 1, include } = filters;
    const effectiveLimit = Math.min(limit, MAX_LIMIT);
    const effectivePage = Math.min(Math.max(1, page), MAX_PAGE);
    const skip = (effectivePage - 1) * effectiveLimit;
    const includeFlags = parseMyTasksInclude(include);

    const query: any = {
      requesterId: profileId,
      $or: [{ parentTaskId: { $exists: false } }, { parentTaskId: null }],
      isDeletedByCustomer: { $ne: true },
      isDeletedBySupport: { $ne: true },
    };
    if (status) query.status = status;

    const tasks = await Task.find(query)
      .select(`${MY_TASKS_LIST_SELECT} bookingQuantity`)
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(effectiveLimit)
      .lean();

    const total = await Task.countDocuments(query);

    let enrichedTasks = tasks.map((task) => {
      const row = task as Record<string, unknown>;
      if (typeof row.description === 'string') {
        row.description = truncateDescription(row.description);
      }
      if (row.bookingSource === 'book_now' || row.bookingOrderId) {
        row.recurring = { enabled: false };
        row.tags = Array.isArray(row.tags)
          ? row.tags.filter(
              (tag) => !String(tag).startsWith(RECURRING_META_TAG_PREFIX),
            )
          : row.tags;
        delete row.recurringPlan;
        delete row.recurringPlanId;
        delete row.recurringVisitId;
        delete row.recurringSummary;
        delete row.activeVisitId;
        delete row.recurringParentPlan;
        delete row.isRecurring;
        delete row.planId;
      }
      return row;
    });

    const bookingOrderIds = Array.from(
      new Set(
        enrichedTasks
          .map((task) => String((task as Record<string, unknown>).bookingOrderId || '').trim())
          .filter(Boolean),
      ),
    );
    if (bookingOrderIds.length > 0) {
      const bookingOrders = await BookingOrder.find({ orderId: { $in: bookingOrderIds } })
        .select('orderId total scheduledDate scheduledTimeStart scheduledTimeEnd timeSlot rescheduleCount originalScheduledDate originalScheduledTimeStart originalScheduledTimeEnd')
        .lean();
      const bookingById = new Map(bookingOrders.map((order) => [order.orderId, order]));
      enrichedTasks = enrichedTasks.map((task) => {
        const row = task as Record<string, any>;
        const order = bookingById.get(String(row.bookingOrderId || '').trim());
        if (!order) return row;
        row.bookingOrderTotal = Number(order.subtotal ?? order.total ?? 0);
        row.scheduledDate = row.scheduledDate ?? order.scheduledDate;
        row.scheduledTimeStart = row.scheduledTimeStart ?? order.scheduledTimeStart;
        row.scheduledTimeEnd = row.scheduledTimeEnd ?? order.scheduledTimeEnd;
        row.timeSlot = row.timeSlot ?? order.timeSlot;
        row.rescheduleCount = Math.max(
          Number(row.rescheduleCount || 0),
          Number(order.rescheduleCount || 0),
        );
        row.originalScheduledDate ??= order.originalScheduledDate;
        row.originalScheduledTimeStart ??= order.originalScheduledTimeStart;
        row.originalScheduledTimeEnd ??= order.originalScheduledTimeEnd;
        return row;
      });
    }

    if (includeFlags.applicationPreview && enrichedTasks.length > 0) {
      const previewMap = await buildApplicationPreviewsForTasks(
        enrichedTasks as Array<{ _id?: mongoose.Types.ObjectId | string; status?: string }>,
      );
      enrichedTasks = enrichedTasks.map((task) => {
        const row = task as Record<string, unknown>;
        const preview = previewMap.get(String(row._id));
        if (preview) {
          row.applicationPreview = preview;
        }
        return row;
      });
    }

    if (includeFlags.recurringSummary && enrichedTasks.length > 0) {
      enrichedTasks = enrichedTasks.map((task) => {
        const row = task as Record<string, unknown>;
        const summary = buildRecurringSummary(row);
        if (summary) {
          row.recurringSummary = summary;
        }
        return row;
      });
    }

    return {
      tasks: enrichedTasks as unknown as ITask[],
      pagination: {
        page: effectivePage,
        limit: effectiveLimit,
        total,
        pages: Math.ceil(total / effectiveLimit),
      },
    };
  }

  /**
   * Fast count for open tasks by requester profile id.
   */
  static async getOpenTaskCountByRequesterId(requesterId: string): Promise<number> {
    if (!mongoose.Types.ObjectId.isValid(requesterId)) {
      throw new BadRequestError("Invalid requesterId");
    }

    return Task.countDocuments({
      requesterId: new mongoose.Types.ObjectId(requesterId),
      status: "open",
      isDeletedByCustomer: { $ne: true },
      isDeletedBySupport: { $ne: true },
      ...buildLiveOpenExpiryClause(new Date()),
    });
  }

  /** Get a single task by ID directly from MongoDB. */
  static async getTaskById(
    taskId: string,
    options?: {
      allowDeleted?: boolean;
      viewerUid?: string;
      includeJourneyStartLocation?: boolean;
    },
  ): Promise<ITask> {
    // Avoid Mongoose CastError 500s for Book Now escrow placeholders (`booknow-pending-*`).
    assertMongoObjectIdTaskId(taskId);

    const taskQuery = Task.findById(taskId);
    if (options?.viewerUid) taskQuery.select('+rejectedByHelperUids');
    let task = (await taskQuery.lean()) as unknown as ITask | null;
    const rejectedByCurrentHelper = Boolean(
      options?.viewerUid &&
        task?.rejectedByHelperUids?.includes(options.viewerUid),
    );

    if (!task) {
      const recovered = await RecurringVisitService.resolveDeletedRecurringChildTaskAccess(
        taskId,
      );
      if (recovered) {
        TaskService.invalidateTaskCache(taskId);
        task = recovered as unknown as ITask;
      }
    }

    if (!task) {
      const qcOrder = await findQcOrderById(taskId);
      if (qcOrder) {
        task = normalizeQcOrderToTask(qcOrder) as unknown as ITask;
      }
    }

    if (!task) {
      throw new NotFoundError("Task not found");
    }

    if (!options?.allowDeleted && (task.isDeletedByCustomer || task.isDeletedBySupport)) {
      throw new NotFoundError("Task not found");
    }

    task = await enrichBookNowTaskScheduleFromBooking(task);

    const taskDetails = task as unknown as Record<string, unknown>;
    const bookingOrderIdForDetail = String(taskDetails.bookingOrderId || '').trim();
    if (bookingOrderIdForDetail) {
      const bookingOrder = await BookingOrder.findOne({ orderId: bookingOrderIdForDetail })
        .select('orderId subtotal total scheduledDate scheduledTimeStart scheduledTimeEnd timeSlot rescheduleCount originalScheduledDate originalScheduledTimeStart originalScheduledTimeEnd rescheduleHistory')
        .lean();
      if (bookingOrder) {
        taskDetails.bookingOrderTotal = Number(
          bookingOrder.subtotal ?? bookingOrder.total ?? 0,
        );
        taskDetails.rescheduleCount = Number(
          taskDetails.rescheduleCount ?? bookingOrder.rescheduleCount ?? 0,
        );
        taskDetails.scheduledDate ??= bookingOrder.scheduledDate;
        taskDetails.scheduledTimeStart ??= bookingOrder.scheduledTimeStart;
        taskDetails.scheduledTimeEnd ??= bookingOrder.scheduledTimeEnd;
        taskDetails.timeSlot ??= bookingOrder.timeSlot;
        taskDetails.originalScheduledDate ??= bookingOrder.originalScheduledDate;
        taskDetails.originalScheduledTimeStart ??= bookingOrder.originalScheduledTimeStart;
        taskDetails.originalScheduledTimeEnd ??= bookingOrder.originalScheduledTimeEnd;
        taskDetails.rescheduleHistory ??= bookingOrder.rescheduleHistory;
      }
    }

    // Book Now must never linger in `review` after proof — heal stale rows from older deploys.
    if (
      isBookNowTaskForCompletion(task) &&
      String(task.status) === 'review' &&
      Array.isArray((task as { completionProof?: unknown[] }).completionProof) &&
      ((task as { completionProof?: unknown[] }).completionProof?.length || 0) > 0
    ) {
      try {
        const { CompletionService } = await import('./CompletionService');
        const healed = await CompletionService.healBookNowStuckInReview(taskId);
        if (healed) {
          task = healed as unknown as ITask;
        }
      } catch (healErr) {
        logger.warn('Book Now review→completed heal failed', {
          taskId,
          error: healErr instanceof Error ? healErr.message : String(healErr),
        });
      }
    }

    // Don't reconstruct dispatch history for terminal bookings while serving task details.
    const isTerminalTask = ['completed', 'cancelled'].includes(
      String(task.status || '').toLowerCase(),
    );
    if (isPartnerOfferTask(task) && !isTerminalTask) {
      try {
        const isUnassignedOpenTask =
          task.status === 'open' &&
          !task.assigneeId &&
          !task.assigneeUid &&
          !task.partnerId &&
          !task.partnerUid;
        if (isUnassignedOpenTask && !hasBookNowOfferStarted(task.assignmentOffer)) {
          await BookNowAutoAssignService.dispatchBookNowOffers(task);
          const refreshedTask = await Task.findById(taskId).lean();
          if (refreshedTask) {
            task = refreshedTask as unknown as ITask;
          }
        }
        const savedDispatchLogs = Array.isArray(task.dispatchLogs)
          ? task.dispatchLogs
          : [];
        const hasUnstagedEligiblePartner = savedDispatchLogs.some((area) =>
          area.candidates.some(
            (candidate) =>
              candidate.status !== 'ineligible' &&
              candidate.partnerUid &&
              !candidate.dispatchStage,
          ),
        );
        const refreshTeamHourlyCandidateStages =
          isHourlyCleaningAssistTask(task) &&
          await BookNowAutoAssignService.isExcludedCustomer(task);

        // Team-posted Hourly Helper candidates are previews; retag saved candidates
        // from the current Hourly rules without rescanning all partner profiles.
        if (refreshTeamHourlyCandidateStages) {
          task.dispatchLogs =
            await BookNowAutoAssignService.refreshTeamHourlyDispatchPreview(
              task,
              savedDispatchLogs,
            );
          task.dispatchProgress =
            BookNowAutoAssignService.refreshDispatchProgressCounts(
              task.dispatchProgress,
              task.dispatchLogs,
            );
        } else if (savedDispatchLogs.length > 0 && !hasUnstagedEligiblePartner) {
          task.dispatchProgress = BookNowAutoAssignService.refreshDispatchProgressCounts(
            task.dispatchProgress,
            savedDispatchLogs,
          );
        } else if (isUnassignedOpenTask) {
          const eligiblePartners = await BookNowAutoAssignService.findEligiblePartners(task);
          const dispatchLogs = await BookNowAutoAssignService.buildDispatchLog(task);
          const mergedDispatchLogs = BookNowAutoAssignService.mergeEligiblePartnersIntoDispatchLog(
            task,
            dispatchLogs,
            eligiblePartners,
          );
          task.dispatchLogs = await BookNowAutoAssignService.assignDispatchStages(
            task,
            mergedDispatchLogs,
            eligiblePartners,
          );
          task.dispatchProgress = BookNowAutoAssignService.refreshDispatchProgressCounts(
            task.dispatchProgress,
            task.dispatchLogs,
          );
        }
      } catch (err) {
        logger.warn('Failed to build task-detail eligible partner list', { taskId, error: err });
      }
    }

    if (RecurringVisitService.isVisitPlanTask(task as unknown as Record<string, unknown>)) {
      // Background repair only (reconcile also clears orphaned child links); throttled per plan
      // so detail polling never turns into repeated whole-plan reconciles.
      void RecurringVisitService.scheduleReconcilePlanState(taskId, {
        cooldownSeconds: recurringVisitConfig.readReconcileCooldownSeconds,
      });

      const taskRecord = task as unknown as Record<string, unknown>;
      const embeddedSchedule = Array.isArray(task.schedule) ? task.schedule : [];
      const hasEmbeddedVisitRows = embeddedSchedule.some(
        (entry) =>
          entry &&
          typeof entry === 'object' &&
          typeof (entry as { visitId?: string }).visitId === 'string',
      );
      if (!hasEmbeddedVisitRows) {
        const visits = await getVisitsForPlan(task);
        if (visits.length > 0) {
          taskRecord.schedule = visits;
        }
      }
    }

    if (options?.viewerUid) {
      const personalizedTask = task as unknown as Record<string, unknown>;
      personalizedTask.rejectedByCurrentHelper = rejectedByCurrentHelper;
      delete personalizedTask.rejectedByHelperUids;
    }

    if (options?.includeJourneyStartLocation) {
      const taskDetails = task as unknown as Record<string, unknown>;
      const executionPhase = String(taskDetails.executionPhase || '').toLowerCase();
      const startOtp = taskDetails.startOtp;
      const requestedAt =
        startOtp && typeof startOtp === 'object' && 'requestedAt' in startOtp
          ? startOtp.requestedAt
          : undefined;
      if (
        !taskDetails.onTheWayAt &&
        (executionPhase === 'on_the_way' || executionPhase === 'arrived') &&
        requestedAt
      ) {
        taskDetails.onTheWayAt = requestedAt;
      }

      const storedLocation = await TaskLiveLocation.findOne({ taskId: task._id })
        .select('lat lng recordedAt journeyStartedLocation')
        .lean();
      if (storedLocation) {
        taskDetails.partnerLocation = {
          lat: storedLocation.lat,
          lng: storedLocation.lng,
          recordedAt: storedLocation.recordedAt,
        };
        if (storedLocation.journeyStartedLocation) {
          taskDetails.journeyStartedLocation = storedLocation.journeyStartedLocation;
        }
      }
    } else {
      const taskDetails = task as unknown as Record<string, unknown>;
      const journeyStarted = taskDetails.journeyStarted;
      if (journeyStarted && typeof journeyStarted === 'object') {
        taskDetails.journeyStarted = {
          at: (journeyStarted as { at?: unknown }).at,
        };
      }
    }

    const result = task as unknown as ITask;

    return result;
  }

  static async rejectOpenTaskForHelper(
    taskId: string,
    helperProfileId: mongoose.Types.ObjectId,
    helperUid: string,
  ): Promise<{ taskId: string; rejected: true }> {
    assertMongoObjectIdTaskId(taskId);

    const uid = String(helperUid || '').trim();
    if (!uid) throw new BadRequestError('Helper identity is required');

    const task = await Task.findOneAndUpdate(
      {
        _id: taskId,
        status: 'open',
        assigneeId: null,
        assigneeUid: null,
        partnerId: null,
        partnerUid: null,
        requesterId: { $ne: helperProfileId },
        bookingSource: { $ne: 'book_now' },
        bookingOrderId: { $in: [null, ''] },
        bookingItemId: null,
        $nor: [partnerOfferTaskMongoFilter()],
      },
      { $addToSet: { rejectedByHelperUids: uid } },
      { new: true },
    )
      .select('_id')
      .lean();

    if (!task) {
      const currentTask = await Task.findById(taskId)
        .select('status requesterId assigneeId assigneeUid bookingSource bookingOrderId bookingItemId category categorySlug categoryLabel budget hourlyHelper')
        .lean();
      if (!currentTask) throw new NotFoundError('Task not found');
      if (String(currentTask.requesterId) === String(helperProfileId)) {
        throw new ForbiddenError('You cannot reject your own work');
      }
      if (
        currentTask.bookingSource === 'book_now' ||
        currentTask.bookingOrderId ||
        currentTask.bookingItemId
      ) {
        throw new BadRequestError('Book Now work cannot be rejected from this page');
      }
      if (isPartnerOfferTask(currentTask)) {
        throw new BadRequestError('Partner-offer work cannot be rejected from this page');
      }
      throw new ConflictError('This work is no longer available to reject');
    }

    return { taskId, rejected: true };
  }

  /**
   * Invalidate cached task so next getTaskById fetches fresh from DB (call after update/delete).
   * Fire-and-forget — prefer `await invalidateTaskCacheAsync` when the client may refetch immediately.
   */
  static invalidateTaskCache(taskId: string): void {
    void TaskService.invalidateTaskCacheAsync(taskId);
  }

  /** Await Redis delete so a follow-up GET cannot return a stale detail payload. */
  static async invalidateTaskCacheAsync(taskId: string): Promise<void> {
    const cacheKey = `task:detail:${taskId}`;
    try {
      await getRedisClient()?.del(cacheKey);
    } catch (err: any) {
      logger.warn("Task detail cache invalidate error", {
        taskId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /** Invalidate cached open-marketplace list pages so new posts appear in browse immediately. */
  static invalidateTaskListCache(): void {
    const redis = getRedisClient();
    if (!redis) return;
    const keys = [1, 2, 3].map((page) => `tasks:list:open:marketplace:v2:p${page}:20`);
    Promise.all(keys.map((key) => redis.del(key))).catch((err: unknown) => {
      logger.warn("Task list cache invalidate error", {
        error: err instanceof Error ? err.message : String(err),
      });
    });
  }

  /**
   * Create a new task
   */
  static async createTask(
    profileId: mongoose.Types.ObjectId,
    taskData: any,
    uid?: string // Firebase UID for notifications (actorId)
  ): Promise<ITask> {
    const normalizedTaskData = normalizeCreateTaskPayload(taskData);
    taskData = normalizedTaskData;

    if (isHourlyHelperTask(taskData)) {
      const isEnabled = await HourlyHelperLocationAvailabilityService.isHourlyHelperEnabledForAddress({
        areaName: taskData.location?.area,
        cityName: taskData.location?.city,
      });
      if (!isEnabled) {
        throw new BadRequestError('Hourly Helper services are currently unavailable in your location.');
      }
    } else {
      await PostCompareLocationAvailabilityService.assertTaskAreaEnabled(taskData);
    }

    // Delivery/pickup tasks have system-generated titles and descriptions â€” skip meaningful-text checks
    const isDeliveryPickup = [taskData.category, taskData.categorySlug].some((c: string) =>
      String(c || '').toLowerCase().includes('delivery') ||
      String(c || '').toLowerCase().includes('pickup') ||
      String(c || '').toLowerCase().includes('pick-drop') ||
      String(c || '').toLowerCase().includes('pick_drop') ||
      String(c || '').toLowerCase().includes('packers') ||
      String(c || '').toLowerCase().includes('movers')
    );

    if (!isDeliveryPickup) {
      const titleError = getMeaningfulTextError(taskData.title, {
        fieldName: 'Title',
        minLength: 3,
        minWords: 2,
        allowSingleWord: true,
        minSingleWordLength: 4,
        minSingleWordVowelRatio: 0.25,
        minVowelRatio: 0.25,
      });
      if (titleError) {
        throw new BadRequestError(titleError);
      }

      const descriptionError = getMeaningfulTextError(taskData.description, {
        fieldName: 'Description',
        minLength: 10,
        minWords: 3,
        minVowelRatio: 0.25,
      });
      if (descriptionError) {
        throw new BadRequestError(descriptionError);
      }
    }

    logger.info(`[TaskService.createTask] Starting task creation`, {
      profileId: profileId.toString(),
      profileIdType: typeof profileId,
      isObjectId: profileId instanceof mongoose.Types.ObjectId,
      taskTitle: taskData.title,
      uid
    });

    // Map frontend category to backend enum
    const frontendCategory = taskData.category || taskData.type;
    const mappedCategory = mapCategoryToEnum(frontendCategory);
    const categorySlug = taskData.categorySlug || frontendCategory;
    const categoryLabel = taskData.categoryLabel;

    logger.debug(
      `ðŸ” Category mapping: "${frontendCategory}" â†’ "${mappedCategory}"`
    );

    // âŒ Removed requesterName handling - will be populated from Profile when needed

    // Handle budget - ensure it's an object matching the schema
    const budget = {
      amount:
        typeof taskData.budget === "object"
          ? taskData.budget.amount ?? 0
          : parseFloat(taskData.budget) || 0,
      currency: taskData.budget?.currency || "INR",
      type: taskData.budget?.type || taskData.budgetType || "fixed",
    };

    // Handle location - only include if provided
    let location;
    if (
      taskData.location &&
      (taskData.location.address || taskData.location.coordinates)
    ) {
      const coords = taskData.location.coordinates ||
        (taskData.location.longitude && taskData.location.latitude
          ? [taskData.location.longitude, taskData.location.latitude]
          : null);

      location = applyTaskAreaToLocation(
        {
          type: "Point" as const,
          // Only set coordinates if we have valid non-zero values
          ...(coords && coords[0] !== 0 && coords[1] !== 0 ? { coordinates: coords } : {}),
          address: taskData.location.address || taskData.location || undefined,
          city: taskData.location.city || taskData.city || undefined,
          state: taskData.location.state || taskData.state || undefined,
          pinCode: taskData.location.pinCode || taskData.pinCode || undefined,
          country: taskData.location.country || taskData.country || "India",
          ...(taskData.location.taskArea
            ? { taskArea: String(taskData.location.taskArea).trim() }
            : {}),
        },
        {
          taskArea: taskData.location.taskArea,
          legacyTaskArea: taskData.taskArea,
        },
      );
    }

    const taskPayload: any = {
      title: taskData.title,
      description: taskData.description,
      category: mappedCategory,
      categorySlug: categorySlug,
      categoryLabel: categoryLabel,
      subcategory: taskData.subcategory,
      budget: budget,
      isNegotiable: taskData.isNegotiable || false,
      urgency: taskData.urgency || "medium",
      priority: taskData.priority || "normal",
      requesterId: profileId, // âœ… ObjectId reference
      // âŒ Removed requesterName - API Gateway will enrich with Profile data
      estimatedDuration: taskData.estimatedDuration || taskData.duration,
      scheduledDate: taskData.scheduledDate
        ? parseIncomingCalendarDate(taskData.scheduledDate)
        : undefined,
      scheduledTimeStart: taskData.scheduledTimeStart,
      scheduledTimeEnd: taskData.scheduledTimeEnd,
      dateOption: ['flexible', 'on-date', 'before-date'].includes(String(taskData.dateOption || '').trim().toLowerCase().replace(/[_\s]+/g, '-').replace('ondate', 'on-date').replace('beforedate', 'before-date'))
        ? String(taskData.dateOption).trim().toLowerCase().replace(/[_\s]+/g, '-').replace('ondate', 'on-date').replace('beforedate', 'before-date')
        : undefined,
      timeSlot: ['morning', 'midday', 'afternoon', 'evening'].includes(String(taskData.timeSlot || '').trim().toLowerCase())
        ? String(taskData.timeSlot).trim().toLowerCase()
        : undefined,
      flexibility: ['strict', 'flexible', 'anytime'].includes(String(taskData.flexibility || '').trim().toLowerCase())
        ? String(taskData.flexibility).trim().toLowerCase()
        : 'flexible',
      timeFlexibilityValue: ['exact', '1h', '3h'].includes(String(taskData.timeFlexibilityValue || '').trim())
        ? String(taskData.timeFlexibilityValue).trim()
        : undefined,
      requirements: taskData.requirements || taskData.skillsRequired || [],
      images: taskData.images || [],
      tags: taskData.tags || [],
      expiresAt: taskData.expiresAt,
      status: "open",
      createdAt: new Date(),
      updatedAt: new Date(),
      ...(taskData.bookingSource ? { bookingSource: taskData.bookingSource } : {}),
      ...(taskData.preferredHelperGender ? { preferredHelperGender: taskData.preferredHelperGender } : {}),
      serviceRecipient: taskData.serviceRecipient,
    };

    if (taskPayload.scheduledDate) {
      taskPayload.notificationGovernance = {
        scheduleVersion: buildScheduleVersion({
          scheduledDate: taskPayload.scheduledDate,
          scheduledTimeStart: taskPayload.scheduledTimeStart,
          scheduledTimeEnd: taskPayload.scheduledTimeEnd,
        }),
      };
    }

    // DEBUG: Log images field received
    logger.debug(`[TaskService.createTask] images DEBUG`, {
      hasImagesInInput: !!taskData.images,
      inputImagesCount: taskData.images?.length || 0,
      inputImages: taskData.images,
      hasImagesInPayload: !!taskPayload.images,
      payloadImagesCount: taskPayload.images.length,
      payloadImages: taskPayload.images
    });

    const recurring = taskData.recurring;
    let createdVisitMeta: ReturnType<typeof RecurringVisitService.tryDecodeMetaFromTaskData> = null;
    let createdVisitStartDate: Date | undefined;
    let createdVisitEndDate: Date | undefined;

    if (recurring?.enabled) {
      const visitMeta = RecurringVisitService.tryDecodeMetaFromTaskData(
        taskData as Record<string, unknown>,
      );

      if (visitMeta) {
        createdVisitMeta = visitMeta;
        RecurringVisitService.applyPlanOnCreate(
          taskPayload as Record<string, unknown>,
          taskData as Record<string, unknown>,
          visitMeta,
        );

        const rawStart = recurring.startDate || taskData.scheduledDate;
        const startDate = rawStart
          ? parseIncomingCalendarDate(rawStart)
          : (taskPayload.scheduledDate as Date);
        const rawEnd = recurring.endDate;
        const endDate = rawEnd
          ? parseIncomingCalendarDate(rawEnd)
          : visitMeta.endType === 'end_on_date'
            ? (taskPayload.recurringPlan as { endDate?: Date })?.endDate
            : undefined;

        taskPayload.recurring = {
          enabled: true,
          frequency:
            visitMeta.pattern === 'daily'
              ? 'daily'
              : visitMeta.pattern === 'weekly' || visitMeta.pattern === 'biweekly'
                ? 'weekly'
                : 'custom',
          startDate,
          endDate,
          requireApproval: recurring.requireApproval !== false,
          minCommitment: recurring.minCommitment || undefined,
        };
        createdVisitStartDate = startDate;
        createdVisitEndDate = endDate;
      } else {
      const frequency = (recurring.frequency || "daily") as
        | "daily"
        | "weekly"
        | "custom";

      const rawStart = recurring.startDate || taskData.scheduledDate;
      const rawEnd = recurring.endDate;

      if (!rawStart) {
        throw new BadRequestError("Recurring tasks require a start date");
      }

      const startDate = normalizeDateOnly(
        typeof rawStart === "string" ? new Date(rawStart) : rawStart
      );

      let endDate: Date | null = rawEnd
        ? normalizeDateOnly(
          typeof rawEnd === "string" ? new Date(rawEnd) : rawEnd
        )
        : null;

      const occurrences = Number(recurring.occurrences || 0) || null;
      const stepDays = frequency === "weekly" ? 7 : 1;

      if (!endDate && occurrences) {
        const computedEnd = new Date(startDate);
        computedEnd.setDate(computedEnd.getDate() + stepDays * (occurrences - 1));
        endDate = normalizeDateOnly(computedEnd);
      }

      if (!endDate) {
        throw new BadRequestError("Recurring tasks require an end date or occurrences");
      }

      if (endDate.getTime() < startDate.getTime()) {
        throw new BadRequestError("Recurring end date must be after start date");
      }

      const scheduleDates = buildScheduleDates({
        startDate,
        endDate,
        frequency,
        maxOccurrences: 366,
      });

      if (scheduleDates.length === 0) {
        throw new BadRequestError("Recurring schedule has no dates");
      }

      taskPayload.recurring = {
        enabled: true,
        frequency,
        startDate,
        endDate,
        requireApproval: recurring.requireApproval !== false,
        minCommitment: recurring.minCommitment || undefined,
      };

      taskPayload.schedule = scheduleDates.map((date) => ({
        date,
        status: "open",
      }));

      taskPayload.scheduledDate = startDate;
      }
    }

    // Only include location if it was provided
    if (location) {
      taskPayload.location = location;
    }

    // Legacy top-level taskArea is no longer persisted; nested under location.taskArea.
    delete taskPayload.taskArea;

    // â”€â”€ Packers & Movers specific fields â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
    // Only store when category is packers-movers â€” no impact on other categories
    if (mappedCategory === 'packers-movers' && taskData.packersMoversDetails) {
      const pm = taskData.packersMoversDetails;
      taskPayload.packersMoversDetails = {
        serviceType: pm.serviceType,
        houseType: pm.houseType,
        pickupAddress: pm.pickupAddress,
        pickupCoordinates: pm.pickupCoordinates,
        dropAddress: pm.dropAddress,
        dropCoordinates: pm.dropCoordinates,
        liftAtPickup: pm.liftAtPickup ?? true,
        liftAtDrop: pm.liftAtDrop ?? true,
        pickupFloor: pm.pickupFloor || undefined,
        dropFloor: pm.dropFloor || undefined,
        moveDate: pm.moveDate,
        moveTimeSlot: pm.moveTimeSlot,
        selectedItems: pm.selectedItems,
        packing: pm.packing ?? false,
        unpacking: pm.unpacking ?? false,
        loadingOnly: pm.loadingOnly ?? false,
        helpers: typeof pm.helpers === 'number' ? pm.helpers : parseInt(pm.helpers) || 2,
        offeredPrice: typeof pm.offeredPrice === 'number' ? pm.offeredPrice : parseFloat(pm.offeredPrice) || 0,
      };
    }

    // â”€â”€ Delivery / Pickup specific fields â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
    if (mappedCategory === 'delivery' && taskData.subcategory) {
      const sub = String(taskData.subcategory).toLowerCase();

      if ((sub.includes('grocery') || sub.includes('shopping')) && taskData.groceryPickupDetails) {
        const gp = taskData.groceryPickupDetails;
        taskPayload.groceryPickupDetails = {
          groceryItems: gp.groceryItems,
          preferredStore: gp.preferredStore,
          shopLocation: gp.shopLocation,
          quantityNotes: gp.quantityNotes,
          urgentDelivery: gp.urgentDelivery ?? false,
          deliveryAddress: gp.deliveryAddress,
          deliveryLabel: gp.deliveryLabel,
          preferences: gp.preferences,
          estimatedAmount: typeof gp.estimatedAmount === 'number' ? gp.estimatedAmount : parseFloat(gp.estimatedAmount) || 0,
        };
      }

      if (sub.includes('medicine') && taskData.medicinePickupDetails) {
        const mp = taskData.medicinePickupDetails;
        taskPayload.medicinePickupDetails = {
          medicines: mp.medicines,
          specialInstructions: mp.specialInstructions,
          preferredPharmacy: mp.preferredPharmacy,
          pharmacyLocation: mp.pharmacyLocation,
          deliveryAddress: mp.deliveryAddress,
          deliveryLabel: mp.deliveryLabel,
          estimatedAmount: typeof mp.estimatedAmount === 'number' ? mp.estimatedAmount : parseFloat(mp.estimatedAmount) || 0,
        };
      }

      if ((sub.includes('pick') || sub.includes('drop')) && taskData.pickDropDetails) {
        const pd = taskData.pickDropDetails;
        taskPayload.pickDropDetails = {
          itemType: pd.itemType,
          itemDescription: pd.itemDescription,
          itemWeight: pd.itemWeight,
          packageType: pd.packageType,
          packageContents: Array.isArray(pd.packageContents) ? pd.packageContents : undefined,
          packageTypeOther: pd.packageTypeOther || undefined,
          packageContentsOther: pd.packageContentsOther || undefined,
          pickupAddress: pd.pickupAddress,
          pickupLabel: pd.pickupLabel,
          dropAddress: pd.dropAddress,
          receiverName: pd.receiverName,
          receiverMobile: pd.receiverMobile,
          useMyNumber: pd.useMyNumber ?? false,
          specialInstructions: pd.specialInstructions,
          estimatedItemValue: typeof pd.estimatedItemValue === 'number' ? pd.estimatedItemValue : parseFloat(pd.estimatedItemValue) || 0,
          deliveryBudget: typeof pd.deliveryBudget === 'number' ? pd.deliveryBudget : parseFloat(pd.deliveryBudget) || 0,
          packagePhotoUrl: pd.packagePhotoUrl || undefined,
        };
      }
    }

    const task = await Task.create(taskPayload);

    TaskService.invalidateTaskListCache();

    logger.info(`✅ Task created successfully: ${task._id}`);

    if (createdVisitMeta && createdVisitStartDate) {
      await RecurringVisitService.materializeInitialVisitBuffer(
        task as unknown as ITask,
        createdVisitMeta,
        createdVisitStartDate,
        createdVisitEndDate,
      );
    }

    const taskRecord = task.toObject() as ITask;

    if (isPartnerOfferTask(taskRecord)) {
      try {
        await BookNowAutoAssignService.dispatchBookNowOffers(taskRecord);
      } catch (dispatchErr) {
        logger.error('[BookNowOfferDispatch] Offer dispatch error in TaskService:', dispatchErr);
      }
    }

    schedulePostCreateNotifications(taskRecord, {
      uid,
      mappedCategory,
      categorySlug,
      frontendCategory,
    });

    return buildCreateTaskApiResponse(taskRecord);
  }

  /**
   * Update a task
   */
  static async updateTask(
    taskId: string,
    profileId: mongoose.Types.ObjectId,
    updates: any
  ): Promise<ITask> {
    const task = await Task.findById(taskId);
    if (!task) {
      throw new NotFoundError("Task not found");
    }

    // âœ… Compare ObjectIds
    if (!task.requesterId.equals(profileId)) {
      throw new ForbiddenError("Not authorized to edit this task");
    }

    // STEP 1: Get old state for diff check
    const oldStatus = task.status;
    const oldScheduledDate = task.scheduledDate?.getTime();
    const oldAssigneeId = task.assigneeId; // âœ… Updated from assigneeUid

    const { update: allowedUpdates, dropped } = sanitizeRequesterTaskUpdate(
      {
        status: task.status,
        bookingSource: (task as any).bookingSource,
        budget: task.budget as any,
        recurringPlanStatus: (task as any).recurringPlan?.status,
        scheduledDate: task.scheduledDate,
        scheduledTimeStart: (task as any).scheduledTimeStart,
        scheduledTimeEnd: (task as any).scheduledTimeEnd,
        timeSlot: (task as any).timeSlot,
        dateOption: (task as any).dateOption,
      },
      updates,
    );
    if (dropped.length > 0) {
      logger.warn('[TaskService.updateTask] Ignored non-editable fields', { taskId, dropped });
    }
    let updateData: any = { ...allowedUpdates, updatedAt: new Date() };

    // Non-negotiable + Pick & Drop: poster may change listed budget at most once via updateTask.
    if (enforcesOneTimePosterBudgetFormEdit(task) && updateData.budget) {
      const newAmt = Number((updateData.budget as any).amount);
      const oldAmt = Number((task.budget as any)?.amount ?? 0);
      if (Number.isFinite(newAmt) && newAmt !== oldAmt) {
        if ((task as any).posterBudgetEditedViaFormOnce === true) {
          throw new BadRequestError(
            taskHasPickDropDetails(task)
              ? 'You can only update the delivery budget once. Further budget changes are not allowed.'
              : 'You can only update the fixed budget once. Further budget changes are not allowed here.',
          );
        }
        (updateData as any).posterBudgetEditedViaFormOnce = true;
      }
    }

    // Map category if provided
    if (updateData.category) {
      updateData.category = mapCategoryToEnum(updateData.category);
    }
    if (updateData.categorySlug) {
      updateData.categorySlug = updateData.categorySlug.toString();
    }
    if (updateData.categoryLabel) {
      updateData.categoryLabel = updateData.categoryLabel.toString();
    }

    if (updateData.location) {
      updateData.location = applyTaskAreaToLocation(updateData.location, {
        taskArea: updateData.location.taskArea,
        legacyTaskArea: updateData.taskArea,
      });
      delete updateData.taskArea;
    } else if (updateData.taskArea) {
      updateData.location = applyTaskAreaToLocation(
        (task.location || {}) as Record<string, unknown>,
        { legacyTaskArea: updateData.taskArea },
      );
      delete updateData.taskArea;
    }

    // Reschedule invalidates prior start-soon WhatsApp idempotency keys.
    const scheduleFieldsTouched =
      updateData.scheduledDate !== undefined ||
      updateData.scheduledTimeStart !== undefined ||
      updateData.scheduledTimeEnd !== undefined;
    if (scheduleFieldsTouched) {
      const mergedSchedule = {
        scheduledDate: updateData.scheduledDate ?? task.scheduledDate,
        scheduledTimeStart: updateData.scheduledTimeStart ?? task.scheduledTimeStart,
        scheduledTimeEnd: updateData.scheduledTimeEnd ?? task.scheduledTimeEnd,
      };
      (updateData as Record<string, unknown>)['notificationGovernance.scheduleVersion'] =
        buildScheduleVersion(mergedSchedule);
    }

    logger.info("ðŸ” Update data after budget normalization:", updateData);

    const updatedTask = await Task.findByIdAndUpdate(taskId, updateData, {
      new: true,
      runValidators: true,
    }).lean();

    if (!updatedTask) {
      throw new NotFoundError("Task not found");
    }

    logger.info(`Task updated: ${taskId} by user ${profileId.toString()}`);

    // STEP 2: Diff check - only emit if important fields changed
    const statusChanged = oldStatus !== updatedTask.status;
    const scheduledDateChanged = oldScheduledDate !== updatedTask.scheduledDate?.getTime();
    // âœ… Compare ObjectIds (need to convert to string for comparison)
    const oldAssigneeIdStr = oldAssigneeId?.toString();
    const newAssigneeIdStr = updatedTask.assigneeId?.toString();
    const assigneeChanged = oldAssigneeIdStr !== newAssigneeIdStr;

    if (statusChanged || scheduledDateChanged || assigneeChanged) {
      // STEP 3: Emit TASK_UPDATED notification
      // Resolve Firebase UIDs upfront so both push and in-app use correct IDs.
      const Profile = mongoose.connection.collection('profiles');
      const requesterProfileForNotif = await Profile.findOne({ _id: updatedTask.requesterId });
      const assigneeProfileForNotif = updatedTask.assigneeId
        ? await Profile.findOne({ _id: updatedTask.assigneeId })
        : null;

      const posterUidForNotif = requesterProfileForNotif?.uid
        ? String(requesterProfileForNotif.uid)
        : null;
      const taskerUidForNotif = assigneeProfileForNotif?.uid
        ? String(assigneeProfileForNotif.uid)
        : null;

      // Firebase UIDs only â€” ObjectIds are not valid notification recipients.
      const uidRecipients: string[] = [];
      if (posterUidForNotif) uidRecipients.push(posterUidForNotif);
      if (taskerUidForNotif) uidRecipients.push(taskerUidForNotif);

      // Determine what changed for notification bodies
      let changeDetails = '';
      if (statusChanged) changeDetails += `Status updated to ${updatedTask.status}. `;
      if (scheduledDateChanged) changeDetails += `Scheduled date has been changed. `;
      if (assigneeChanged) changeDetails += `Assignment has been updated. `;

      try {

        // Push only actionable updates; keep everything else in in-app history.
        const actionableStatuses = new Set([
          'assigned',
          'started',
          'in_progress',
          'review',
          'completed',
          'cancelled',
          'canceled',
        ]);
        const nextStatus = String(updatedTask.status || '').toLowerCase();
        const isActionable =
          (statusChanged && actionableStatuses.has(nextStatus)) ||
          scheduledDateChanged ||
          assigneeChanged;

        if (isActionable && uidRecipients.length > 0) {
          await NotificationClient.send({
            eventKey: 'TASK_UPDATED',
            category: 'taskUpdates',
            actorId: posterUidForNotif ?? profileId.toString(),
            recipients: uidRecipients,
            entity: { type: 'task', id: taskId },
            title: `Work Updated: ${updatedTask.title}`,
            body: changeDetails || 'This work has been updated.',
            data: {
              taskId,
              status: updatedTask.status,
              scheduledDate: updatedTask.scheduledDate?.toISOString(),
              entityType: 'task',
              eventKey: 'TASK_UPDATED',
            },
          });
        } else if (!isActionable) {
          logger.info('Skipping TASK_UPDATED push (non-actionable update)', {
            taskId,
            status: updatedTask.status,
            statusChanged,
            scheduledDateChanged,
            assigneeChanged,
          });
        }
      } catch (error) {
        logger.error('Error sending TASK_UPDATED notification', {
          taskId,
          error: error instanceof Error ? error.message : 'Unknown error'
        });
      }

      // Always record update in in-app notification history (poster + tasker)
      // Uses Firebase UIDs (not ObjectIds) so the notification service can find the user.
      try {
        const Profile = mongoose.connection.collection('profiles');
        const requesterProfile = await Profile.findOne({ _id: updatedTask.requesterId });
        const assigneeProfile = updatedTask.assigneeId
          ? await Profile.findOne({ _id: updatedTask.assigneeId })
          : null;

        const uidRecipients: Array<{ uid: string; isTasker: boolean }> = [];
        if (requesterProfile?.uid) {
          uidRecipients.push({ uid: String(requesterProfile.uid), isTasker: false });
        }
        if (assigneeProfile?.uid) {
          uidRecipients.push({ uid: String(assigneeProfile.uid), isTasker: true });
        }

        for (const { uid, isTasker } of uidRecipients) {
          let title = `Work updated: ${updatedTask.title}`;
          let body = changeDetails || 'This work has been updated.';

          if (isTasker) {
            if (scheduledDateChanged) {
              title = 'Schedule changed';
              body = `The schedule for "${updatedTask.title}" has been updated. Please check the new date.`;
            } else if (statusChanged) {
              title = 'Work status updated';
              body = `"${updatedTask.title}" status changed to ${updatedTask.status}.`;
            } else if (assigneeChanged) {
              title = 'Assignment updated';
              body = `Your assignment for "${updatedTask.title}" has been updated.`;
            }
          }

          await InAppNotificationClient.send({
            userId: uid,
            title,
            body,
            category: 'taskUpdates',
            type: 'info',
            data: {
              taskId,
              status: updatedTask.status,
              scheduledDate: updatedTask.scheduledDate?.toISOString(),
              entityType: 'task',
              eventKey: 'TASK_UPDATED',
            },
          });
        }
      } catch (inAppErr) {
        logger.warn('Error sending TASK_UPDATED in-app notification', {
          taskId,
          error: inAppErr instanceof Error ? inAppErr.message : 'Unknown error',
        });
      }

      // Email: task_updated â†’ requester + assignee
      try {
        const changes: Array<{ field: string; oldValue?: string; newValue: string }> = [];
        if (statusChanged) {
          changes.push({ field: 'Status', oldValue: oldStatus, newValue: updatedTask.status });
        }
        if (scheduledDateChanged) {
          changes.push({
            field: 'Scheduled date',
            oldValue: task.scheduledDate ? new Date(task.scheduledDate).toLocaleDateString() : undefined,
            newValue: updatedTask.scheduledDate ? new Date(updatedTask.scheduledDate).toLocaleDateString() : 'Updated',
          });
        }
        if (assigneeChanged) {
          changes.push({ field: 'Assignment', newValue: 'Updated' });
        }
        const Profile = mongoose.connection.collection('profiles');
        const taskUrl = `${config.WEB_APP_URL}/tasks/${taskId}`;
        const requesterProfile = await Profile.findOne({ _id: updatedTask.requesterId });
        if (requesterProfile?.email) {
          EmailServiceClient.sendTaskUpdated(requesterProfile.email, {
            recipientName: requesterProfile.name || requesterProfile.fullName || 'There',
            taskTitle: updatedTask.title,
            changes,
            taskUrl,
            userId: requesterProfile.uid,
          }).catch((err) =>
            logger.error('Error sending task_updated email to requester', {
              taskId,
              error: err instanceof Error ? err.message : 'Unknown error',
            })
          );
        }
        if (updatedTask.assigneeId) {
          const assigneeProfile = await Profile.findOne({ _id: updatedTask.assigneeId });
          if (assigneeProfile?.email) {
            EmailServiceClient.sendTaskUpdated(assigneeProfile.email, {
              recipientName: assigneeProfile.name || assigneeProfile.fullName || 'There',
              taskTitle: updatedTask.title,
              changes,
              taskUrl,
              userId: assigneeProfile.uid,
            }).catch((err) =>
              logger.error('Error sending task_updated email to assignee', {
                taskId,
                error: err instanceof Error ? err.message : 'Unknown error',
              })
            );
          }
        }
      } catch (error) {
        logger.error('Error sending task_updated emails', {
          taskId,
          error: error instanceof Error ? error.message : 'Unknown error',
        });
      }
    }

    TaskService.invalidateTaskCache(taskId);
    return updatedTask as unknown as ITask;
  }

  static async getRescheduleEligibility(
    taskId: string,
    profileId: mongoose.Types.ObjectId,
  ) {
    const task = await Task.findById(taskId).select(
      'requesterId status assigneeId assigneeUid executionPhase startedAt arrivedAt isRecurringWork recurringPlan rescheduleCount scheduledDate scheduledTimeStart bookingSource categorySlug serviceType bookingKind serviceFlowType consultationState budget',
    );
    if (!task) throw new NotFoundError('Task not found');
    if (!task.requesterId.equals(profileId)) {
      throw new ForbiddenError('Not authorized to reschedule this task');
    }

    const rescheduleCount = Number(task.rescheduleCount || 0);
    const remainingReschedules = Math.max(0, MAX_NORMAL_TASK_RESCHEDULES - rescheduleCount);
    if ((task as any).isRecurringWork || isRecurringVisitPlanTask(task as any)) {
      return {
        allowed: false,
        chargeRequired: false,
        reasonCode: 'RECURRING_ONLY',
        partnerState: 'unassigned',
        message: 'Use recurring visit controls for recurring work.',
        rescheduleCount,
        rescheduleLimit: MAX_NORMAL_TASK_RESCHEDULES,
        remainingReschedules,
        maxReschedules: MAX_NORMAL_TASK_RESCHEDULES,
      };
    }
    if (!['open', 'paid', 'assigning', 'assigned'].includes(String(task.status || '').toLowerCase())) {
      return {
        allowed: false,
        chargeRequired: false,
        reasonCode: 'STATUS_BLOCKED',
        partnerState: 'unassigned',
        message: `Cannot reschedule work in status ${task.status}`,
        rescheduleCount,
        rescheduleLimit: MAX_NORMAL_TASK_RESCHEDULES,
        remainingReschedules,
        maxReschedules: MAX_NORMAL_TASK_RESCHEDULES,
      };
    }
    if (rescheduleCount >= MAX_NORMAL_TASK_RESCHEDULES) {
      return {
        allowed: false,
        chargeRequired: false,
        reasonCode: 'RESCHEDULE_LIMIT_REACHED',
        partnerState: 'unassigned',
        message: 'This work has already been rescheduled twice. Please contact support.',
        rescheduleCount,
        rescheduleLimit: MAX_NORMAL_TASK_RESCHEDULES,
        remainingReschedules,
        maxReschedules: MAX_NORMAL_TASK_RESCHEDULES,
      };
    }
    const partnerState = resolveReschedulePartnerState({
      assigneeId: task.assigneeId,
      assigneeUid: task.assigneeUid,
      executionPhase: task.executionPhase,
      startedAt: task.startedAt,
      arrivedAt: task.arrivedAt,
      status: task.status,
    });
    const scheduledAt = resolveScheduledAt({
      scheduledDate: task.scheduledDate,
      scheduledTimeStart: task.scheduledTimeStart,
    });
    const isBookNowTask = String((task as any).bookingSource || '').trim().toLowerCase() === 'book_now';
    const isHourlyBookNowTask =
      isBookNowTask &&
      String((task as any).categorySlug || '').trim().toLowerCase() === 'hourly-helper';
    const policyDecision = isBookNowTask
      ? evaluateBookingLineReschedulePolicy({
          kind:
            String((task as any).bookingKind || '').trim().toLowerCase() === 'consultation'
              ? 'consultation'
              : isHourlyBookNowTask
                ? 'hourly'
                : 'standard',
          partnerState,
          scheduledAt,
          categorySlug: (task as any).categorySlug,
          serviceType: (task as any).serviceType,
          bookingKind: (task as any).bookingKind,
          consultationFee: (task as any).consultationState?.consultationFee ?? null,
          lineTotal: Number((task as any).budget?.amount || 0),
        })
      : evaluateTaskReschedulePolicy({
          partnerState,
          scheduledAt,
        });

    return {
      allowed: policyDecision.allowed,
      chargeRequired: policyDecision.chargeRequired,
      chargeAmount: policyDecision.chargeAmount,
      reasonCode: policyDecision.reasonCode,
      partnerState: policyDecision.partnerState,
      policyWindowLabel: policyDecision.policyWindowLabel,
      message: policyDecision.message,
      rescheduleCount,
      rescheduleLimit: MAX_NORMAL_TASK_RESCHEDULES,
      remainingReschedules,
      maxReschedules: MAX_NORMAL_TASK_RESCHEDULES,
    };
  }

  static async getRescheduleSlots(
    taskId: string,
    profileId: mongoose.Types.ObjectId,
    date: string,
  ) {
    const eligibility = await TaskService.getRescheduleEligibility(taskId, profileId);
    if (!eligibility.allowed) {
      throw new BadRequestError(eligibility.message || 'This work cannot be rescheduled');
    }
    const task = await Task.findById(taskId).select('requesterId').lean();
    if (!task) throw new NotFoundError('Task not found');
    if (!task.requesterId.equals(profileId)) {
      throw new ForbiddenError('Not authorized to reschedule this task');
    }
    const dateKey = String(date || '').trim();
    parseNormalTaskCalendarDate(dateKey);
    return {
      date: dateKey,
      slots: NORMAL_TASK_RESCHEDULE_SLOTS.map((start) => ({
        id: start,
        label: start,
        startTime: start,
        endTime: normalTaskSlotEnd(start),
        available: true,
      })),
    };
  }

  static async rescheduleTask(
    taskId: string,
    profileId: mongoose.Types.ObjectId,
    params: {
      scheduledDate?: string;
      scheduledTimeStart?: string;
      scheduledTimeEnd?: string;
      reason?: string;
      actorUid?: string;
    },
  ): Promise<ITask> {
    const eligibility = await TaskService.getRescheduleEligibility(taskId, profileId);
    if (!eligibility.allowed) {
      throw new BadRequestError(eligibility.message || 'This work cannot be rescheduled');
    }

    const scheduledDate = parseNormalTaskCalendarDate(String(params.scheduledDate || '').trim());
    const scheduledTimeStart = normalizeNormalTaskSlot(String(params.scheduledTimeStart || '').trim());
    if (!scheduledTimeStart) throw new BadRequestError('scheduledTimeStart is required');
    const scheduledTimeEnd =
      String(params.scheduledTimeEnd || '').trim() || normalTaskSlotEnd(scheduledTimeStart);

    const task = await Task.findById(taskId);
    if (!task) throw new NotFoundError('Task not found');
    if (!task.requesterId.equals(profileId)) {
      throw new ForbiddenError('Not authorized to reschedule this task');
    }

    const rescheduledAt = new Date();
    const previousSchedule = {
      scheduledDate: task.scheduledDate,
      scheduledTimeStart: task.scheduledTimeStart,
      scheduledTimeEnd: task.scheduledTimeEnd,
      timeSlot: task.timeSlot,
    };
    if (!task.originalScheduledDate) {
      Object.assign(task, buildOriginalScheduleFields(previousSchedule));
    }
    task.rescheduleHistory = [
      ...(task.rescheduleHistory || []),
      buildRescheduleHistoryEntry({
        previous: previousSchedule,
        next: { scheduledDate, scheduledTimeStart, scheduledTimeEnd, timeSlot: task.timeSlot },
        rescheduledAt,
        rescheduledBy: params.actorUid || String(profileId),
        actorRole: 'customer',
        reason: params.reason,
        chargeAmount: eligibility.chargeRequired ? eligibility.chargeAmount : undefined,
      }),
    ];
    task.scheduledDate = scheduledDate;
    task.scheduledTimeStart = scheduledTimeStart;
    task.scheduledTimeEnd = scheduledTimeEnd;
    task.dateOption = 'on-date';
    task.rescheduleCount = Number(task.rescheduleCount || 0) + 1;
    task.lastRescheduledAt = rescheduledAt;
    const helperCommitted = Boolean(task.assigneeId || task.assigneeUid || task.executionPhase);
    if (helperCommitted) {
      task.executionPhase = 'assigned';
      (task as any).executionPhaseUpdatedAt = task.lastRescheduledAt;
    }
    (task as any).startOtp = undefined;
    (task as any).journeyStarted = undefined;
    (task as any).onTheWayAt = undefined;
    (task as any).arrivedAt = undefined;
    await task.save();

    logger.info('Task rescheduled by customer', {
      taskId,
      profileId: String(profileId),
      scheduledDate: params.scheduledDate,
      scheduledTimeStart,
      reason: params.reason,
    });

    TaskService.invalidateTaskCache(taskId);
    return task;
  }

  /** Collect parent task plus recurring visit child tasks linked in schedule or RecurringVisit collection. */
  private static async collectTaskTreeIds(root: ITask): Promise<mongoose.Types.ObjectId[]> {
    const idSet = new Set<string>();
    idSet.add(String(root._id));

    const { RecurringVisitRepository } = await import('../repositories/RecurringVisitRepository');
    const collectionChildIds = await RecurringVisitRepository.listChildTaskIds(root._id);
    for (const childId of collectionChildIds) {
      idSet.add(childId);
    }

    const schedule = Array.isArray(root.schedule) ? root.schedule : [];
    for (const row of schedule) {
      const childTaskId = (row as { childTaskId?: mongoose.Types.ObjectId | string | null })
        .childTaskId;
      if (childTaskId) {
        idSet.add(String(childTaskId));
      }
    }

    const linkedChildren = await Task.find({ parentTaskId: root._id }).select("_id").lean();
    for (const child of linkedChildren) {
      idSet.add(String(child._id));
    }

    return [...idSet]
      .filter((id) => mongoose.Types.ObjectId.isValid(id))
      .map((id) => new mongoose.Types.ObjectId(id));
  }

  private static async deleteTaskRelatedRecords(
    taskIds: mongoose.Types.ObjectId[],
  ): Promise<void> {
    if (taskIds.length === 0) return;

    await Promise.all([
      TaskApplication.deleteMany({ taskId: { $in: taskIds } }),
      TaskQuestion.deleteMany({ taskId: { $in: taskIds } }),
      TaskFollow.deleteMany({ taskId: { $in: taskIds } }),
      TaskReport.deleteMany({ taskId: { $in: taskIds } }),
    ]);
  }

  /**
   * Delete or soft-remove a task for the customer.
   * - Untouched unpaid marketplace open tasks → hard delete
   * - Active / assigned / in-progress → reject
   * - Paid / completed / cancelled / Book Now with financial history → soft delete
   * Refund status never blocks soft deletion (financial rows are retained).
   */
  static async deleteTask(
    taskId: string,
    profileId?: mongoose.Types.ObjectId,
    options?: {
      actorUid?: string;
      isAdmin?: boolean;
      adminUserId?: string;
      reason?: string;
    },
  ): Promise<{ deletionType: 'hard' | 'soft'; message: string }> {
    const task = await Task.findById(taskId);
    if (!task) {
      throw new NotFoundError("Task not found");
    }

    const bookingOrderId = String(task.bookingOrderId || '').trim() || undefined;

    // Admin deletion (from Main Admin Dashboard): soft-delete so it moves to Recycle Bin and is hidden everywhere else.
    if (options?.isAdmin) {
      const now = new Date();
      const actorId = String(options?.adminUserId || options?.actorUid || (profileId ? profileId.toString() : 'main-admin'));
      const reason = options?.reason ? String(options.reason).trim() : '';
      const treeIds = await TaskService.collectTaskTreeIds(task);

      await Task.updateMany(
        { _id: { $in: treeIds } },
        {
          $set: {
            isDeletedByCustomer: true,
            deletedByCustomerAt: now,
            deletedByCustomerId: actorId,
            isDeletedBySupport: true,
            deletedBySupportAt: now,
            deletedBySupportId: actorId,
            deleteReason: reason,
          },
        },
      );

      if (bookingOrderId) {
        await BookingOrder.updateOne(
          { orderId: bookingOrderId },
          {
            $set: {
              isDeletedByCustomer: true,
              deletedByCustomerAt: now,
              deletedByCustomerId: actorId,
              isDeletedBySupport: true,
              deletedBySupportAt: now,
              deletedBySupportId: actorId,
              deleteReason: reason,
            },
          },
        );
      }

      for (const id of treeIds) {
        TaskService.invalidateTaskCache(String(id));
      }
      TaskService.invalidateTaskListCache();

      logger.info(
        `Task soft-deleted by admin: ${taskId} by ${actorId} (reason: ${reason || 'none'})`,
      );

      return {
        deletionType: 'soft',
        message: 'Work deleted successfully.',
      };
    }

    if (!profileId || !task.requesterId.equals(profileId)) {
      throw new ForbiddenError("Not authorized to delete this task");
    }

    if (task.isDeletedByCustomer || task.isDeletedBySupport) {
      return {
        deletionType: 'soft',
        message: 'Work deleted successfully.',
      };
    }

    const status = String(task.status || '').toLowerCase();
    const executionPhase = String((task as any).executionPhase || '').toLowerCase();

    const ACTIVE_DELETE_BLOCKED_STATUSES = new Set([
      'assigned',
      'started',
      'in_progress',
      'ongoing',
      'review',
    ]);
    const ACTIVE_EXECUTION_PHASES = new Set(['on_the_way', 'arrived']);

    if (ACTIVE_DELETE_BLOCKED_STATUSES.has(status) || ACTIVE_EXECUTION_PHASES.has(executionPhase)) {
      throw new ConflictError(
        'This work cannot be deleted while it is active.',
        'TASK_ACTIVE',
      );
    }

    const hasAssignee = Boolean(
      task.assigneeId ||
        task.assigneeUid ||
        task.acceptedApplicationId ||
        (task as any).assignedHelperName,
    );

    const isBookNow = String(task.bookingSource || '') === 'book_now';

    let safety: Awaited<ReturnType<typeof PaymentClient.getTaskDeletionSafety>>;
    try {
      safety = await PaymentClient.getTaskDeletionSafety(String(task._id), {
        bookingOrderId,
      });
    } catch (err) {
      logger.error('[TaskService.deleteTask] Payment deletion-safety lookup failed', {
        taskId,
        error: err instanceof Error ? err.message : String(err),
      });
      // Never hard-delete when finance state is unknown.
      throw new ServiceUnavailableError(
        'Unable to verify payment records right now. Please try again shortly.',
        'PAYMENT_SERVICE_UNAVAILABLE',
      );
    }

    const completionProof = Array.isArray(task.completionProof) ? task.completionProof : [];
    const hasCompletionProof = completionProof.length > 0;
    const isTerminalStatus = status === 'completed' || status === 'cancelled';

    const mustSoftDelete =
      isBookNow ||
      safety.hasFinancialHistory ||
      safety.hasSuccessfulPayment ||
      safety.hasEscrow ||
      safety.hasRefund ||
      safety.hasPayout ||
      hasAssignee ||
      hasCompletionProof ||
      isTerminalStatus ||
      Boolean(task.assignedAt);

    const canHardDelete =
      !mustSoftDelete &&
      status === 'open' &&
      !hasAssignee &&
      safety.safeToHardDelete;

    if (canHardDelete) {
      const taskIdsToDelete = await TaskService.collectTaskTreeIds(task);
      await TaskService.deleteTaskRelatedRecords(taskIdsToDelete);
      await Task.deleteMany({ _id: { $in: taskIdsToDelete } });

      for (const id of taskIdsToDelete) {
        TaskService.invalidateTaskCache(String(id));
      }
      TaskService.invalidateTaskListCache();

      logger.info(
        `Task hard-deleted: ${taskId} by user ${profileId.toString()} (including ${Math.max(0, taskIdsToDelete.length - 1)} visit child task(s))`,
      );

      return {
        deletionType: 'hard',
        message: 'Work deleted successfully.',
      };
    }

    // Soft delete — preserve document + lifecycle status
    const now = new Date();
    const actorId = String(options?.actorUid || profileId.toString());
    const treeIds = await TaskService.collectTaskTreeIds(task);

    await Task.updateMany(
      { _id: { $in: treeIds } },
      {
        $set: {
          isDeletedByCustomer: true,
          deletedByCustomerAt: now,
          deletedByCustomerId: actorId,
          isDeletedBySupport: true,
          deletedBySupportAt: now,
          deletedBySupportId: actorId,
        },
      },
    );

    if (bookingOrderId) {
      await BookingOrder.updateOne(
        { orderId: bookingOrderId },
        {
          $set: {
            isDeletedByCustomer: true,
            deletedByCustomerAt: now,
            deletedByCustomerId: actorId,
            isDeletedBySupport: true,
            deletedBySupportAt: now,
            deletedBySupportId: actorId,
          },
        },
      );
    }

    for (const id of treeIds) {
      TaskService.invalidateTaskCache(String(id));
    }
    TaskService.invalidateTaskListCache();

    logger.info(
      `Task soft-deleted by customer: ${taskId} (status=${status}, bookNow=${isBookNow}) by ${actorId}`,
    );

    return {
      deletionType: 'soft',
      message: 'Work deleted successfully.',
    };
  }

  /**
   * Super Admin / Operations Recycle Bin listing: returns soft-deleted tasks.
   */
  static async getRecycleBinTasks(filters: {
    page?: number;
    limit?: number;
    search?: string;
  }): Promise<{ tasks: ITask[]; pagination: any }> {
    const { page = 1, limit = 20, search } = filters;
    const effectiveLimit = Math.min(Math.max(1, limit), 100);
    const effectivePage = Math.max(1, page);
    const skip = (effectivePage - 1) * effectiveLimit;

    const query: any = {
      $or: [
        { isDeletedByCustomer: true },
        { isDeletedBySupport: true },
      ],
    };

    if (search && search.trim()) {
      const s = search.trim();
      query.$and = [
        {
          $or: [
            { title: { $regex: s, $options: 'i' } },
            { description: { $regex: s, $options: 'i' } },
            { category: { $regex: s, $options: 'i' } },
            { categoryLabel: { $regex: s, $options: 'i' } },
            { bookingOrderId: { $regex: s, $options: 'i' } },
          ],
        },
      ];
    }

    const [tasks, total] = await Promise.all([
      Task.find(query)
        .sort({ updatedAt: -1 })
        .skip(skip)
        .limit(effectiveLimit)
        .lean(),
      Task.countDocuments(query),
    ]);

    return {
      tasks: tasks as unknown as ITask[],
      pagination: {
        page: effectivePage,
        limit: effectiveLimit,
        total,
        totalPages: Math.max(1, Math.ceil(total / effectiveLimit)),
      },
    };
  }

  /**
   * Restore a soft-deleted task from the recycle bin.
   */
  static async restoreTask(taskId: string): Promise<ITask> {
    assertMongoObjectIdTaskId(taskId);
    const task = await Task.findById(taskId);
    if (!task) {
      throw new NotFoundError("Task not found");
    }

    const treeIds = await TaskService.collectTaskTreeIds(task);
    await Task.updateMany(
      { _id: { $in: treeIds } },
      {
        $set: {
          isDeletedByCustomer: false,
          isDeletedBySupport: false,
        },
        $unset: {
          deletedByCustomerAt: 1,
          deletedByCustomerId: 1,
          deletedBySupportAt: 1,
          deletedBySupportId: 1,
          deleteReason: 1,
        },
      },
    );

    const bookingOrderId = String(task.bookingOrderId || '').trim();
    if (bookingOrderId) {
      await BookingOrder.updateOne(
        { orderId: bookingOrderId },
        {
          $set: {
            isDeletedByCustomer: false,
            isDeletedBySupport: false,
          },
          $unset: {
            deletedByCustomerAt: 1,
            deletedByCustomerId: 1,
            deletedBySupportAt: 1,
            deletedBySupportId: 1,
            deleteReason: 1,
          },
        },
      );
    }

    for (const id of treeIds) {
      TaskService.invalidateTaskCache(String(id));
    }
    TaskService.invalidateTaskListCache();

    const restored = await Task.findById(taskId).lean();
    return restored as unknown as ITask;
  }

  /**
   * Permanently delete a task from the database.
   */
  static async permanentlyDeleteTask(taskId: string, reason?: string): Promise<{ success: boolean; message: string }> {
    assertMongoObjectIdTaskId(taskId);
    const task = await Task.findById(taskId);
    if (!task) {
      throw new NotFoundError("Task not found");
    }

    const treeIds = await TaskService.collectTaskTreeIds(task);
    await TaskService.deleteTaskRelatedRecords(treeIds);
    await Task.deleteMany({ _id: { $in: treeIds } });

    const bookingOrderId = String(task.bookingOrderId || '').trim();
    if (bookingOrderId) {
      const remainingTasks = await Task.countDocuments({ bookingOrderId });
      if (remainingTasks === 0) {
        await BookingOrder.deleteOne({ orderId: bookingOrderId }).catch(() => {});
      }
    }

    for (const id of treeIds) {
      TaskService.invalidateTaskCache(String(id));
    }
    TaskService.invalidateTaskListCache();

    logger.info(`Task permanently deleted: ${taskId} (${treeIds.length} tasks removed) reason: ${reason || 'none'}`);
    return { success: true, message: 'Work permanently deleted' };
  }

  /**
   * Increment task views
   */
  static async incrementViews(taskId: string): Promise<void> {
    await Task.findByIdAndUpdate(taskId, { $inc: { views: 1 } });
  }

  /** Scheduled start for cancellation fee policy (IST calendar day + slot). */
  private static getTaskStartDateForCancellationPolicy(task: ITask): Date {
    return resolveTaskStartForCancellationPolicy({
      scheduledDate: task.scheduledDate,
      scheduledTimeStart: task.scheduledTimeStart,
      timeSlot: task.timeSlot,
    });
  }

  /**
   * Cancel a recurring plan visit using the same task cancellation flow as normal work
   * (refund policy, fees, notifications). Delegates to the per-visit child task when present.
   */
  static async cancelRecurringVisit(
    planTaskId: string,
    visitId: string,
    profileId: mongoose.Types.ObjectId,
    options?: { cancellationReason?: string },
  ): Promise<ITask | void> {
    const parent = await Task.findById(planTaskId);
    if (!parent) {
      throw new NotFoundError("Task not found");
    }
    if (!isRecurringVisitPlanTask(parent as unknown as Record<string, unknown>)) {
      throw new BadRequestError("Not a recurring visit plan");
    }

    const isCreator = parent.requesterId.equals(profileId);
    const isPerformer = parent.assigneeId?.equals(profileId) || false;
    if (!isCreator && !isPerformer) {
      throw new ForbiddenError("Not authorized to cancel this visit");
    }

    const visit = await findVisitForPlan(parent, visitId);
    if (!visit) {
      throw new NotFoundError("Visit not found");
    }

    if (visit.childTaskId) {
      const child = await Task.findById(visit.childTaskId);
      if (child && !["cancelled", "completed"].includes(String(child.status))) {
        return TaskService.updateTaskStatus(
          String(child._id),
          profileId,
          "cancelled",
          options,
        );
      }
    }

    if (!isCreator) {
      throw new BadRequestError(
        "This visit is not assigned yet. Only the customer can cancel it.",
      );
    }

    await RecurringVisitService.cancelUnpaidVisitOnPlan({
      taskId: planTaskId,
      visitId,
      requesterProfileId: profileId,
      reason: options?.cancellationReason,
    });
  }

  /**
   * Update task status
   */
  static async adminUpdateTaskStatus(
    taskId: string,
    status: TaskStatus,
  ): Promise<ITask> {
    const validStatuses: TaskStatus[] = [
      "open",
      "assigned",
      "started",
      "in_progress",
      "review",
      "completed",
      "cancelled",
    ];

    if (!validStatuses.includes(status)) {
      throw new BadRequestError("Invalid status");
    }

    const task = await Task.findById(taskId);
    if (task) {
      task.status = status;
      task.updatedAt = new Date();
      await task.save();
      return task;
    }

    const qcOrder = await findQcOrderById(taskId);
    if (!qcOrder) {
      throw new NotFoundError("Task not found");
    }

    await updateQcOrderById(qcOrder._id, {
      status,
      updatedAt: new Date(),
    });
    const updatedQcOrder = await findQcOrderById(qcOrder._id);
    if (!updatedQcOrder) {
      throw new NotFoundError("Task not found after status update");
    }
    return normalizeQcOrderToTask(updatedQcOrder) as unknown as ITask;
  }

  static async updateTaskStatus(
    taskId: string,
    profileId: mongoose.Types.ObjectId,
    status: TaskStatus,
    options?: { cancellationReason?: string; skipStartOtpValidation?: boolean }
  ): Promise<ITask> {
    const validStatuses: TaskStatus[] = [
      "open",
      "assigned",
      "started",
      "in_progress",
      "review",
      "completed",
      "cancelled",
    ];

    if (!validStatuses.includes(status)) {
      throw new BadRequestError("Invalid status");
    }

    const task = await Task.findById(taskId);
    if (!task) {
      const qcOrder = await findQcOrderById(taskId);
      if (qcOrder) {
        const isCreator = qcOrder.requesterId && String(qcOrder.requesterId) === String(profileId);
        const isPerformer =
          (qcOrder.assigneeId && String(qcOrder.assigneeId) === String(profileId)) ||
          (qcOrder.partnerId && String(qcOrder.partnerId) === String(profileId)) ||
          (qcOrder.assignedTo?.profileId && String(qcOrder.assignedTo.profileId) === String(profileId));

        if (!isCreator && !isPerformer) {
          throw new ForbiddenError("You are not authorized to update this task");
        }

        const now = new Date();
        const qcUpdate: Record<string, any> = {
          status,
          updatedAt: now,
        };
        if (status === 'started') {
          // First Start Journey = to store. Customer live ETA/GPS starts only on start-otp/send.
          qcUpdate.startedAt = now;
          qcUpdate.executionPhase = 'assigned';
          qcUpdate.executionPhaseUpdatedAt = now;
          qcUpdate.journeyStarted = null;
          qcUpdate.onTheWayAt = null;
          qcUpdate.arrivedAt = null;
        } else if (status === 'in_progress') {
          // Store pickup verified — not arrived at customer yet.
          qcUpdate.inProgressAt = now;
          qcUpdate.executionPhase = 'assigned';
          qcUpdate.executionPhaseUpdatedAt = now;
          qcUpdate.journeyStarted = null;
          qcUpdate.onTheWayAt = null;
          qcUpdate.arrivedAt = null;
        } else if (status === 'completed') {
          qcUpdate.completedAt = now;
          qcUpdate.completionStatus = 'approved';
          qcUpdate.completionApprovedAt = now;
          // Only advance fulfillmentStatus to HANDED_OVER if order was already READY, or COMPLETED if already HANDED_OVER
          if (qcOrder.fulfillmentStatus === 'HANDED_OVER') {
            qcUpdate.fulfillmentStatus = 'COMPLETED';
          } else if (qcOrder.fulfillmentStatus === 'READY') {
            qcUpdate.fulfillmentStatus = 'HANDED_OVER';
          }
        } else if (status === 'cancelled') {
          qcUpdate.cancelledAt = now;
          qcUpdate.cancelledById = profileId;
          qcUpdate.cancellationReason = options?.cancellationReason || null;
        }

        await updateQcOrderById(qcOrder._id, qcUpdate);
        const updated = await findQcOrderById(qcOrder._id);
        return normalizeQcOrderToTask(updated) as unknown as ITask;
      }

      throw new NotFoundError("Task not found");
    }

    // âœ… Compare ObjectIds
    const isCreator = task.requesterId.equals(profileId);
    let isPerformer = task.assigneeId?.equals(profileId) || false; // âœ… Updated from assigneeUid

    if (!isCreator && !isPerformer && task.parentTaskId && task.recurringVisitId) {
      const parent = await Task.findById(task.parentTaskId).select(
        "assigneeId recurringPlan",
      );
      if (parent) {
        const plan = (parent as unknown as { recurringPlan?: Record<string, unknown> })
          .recurringPlan;
        isPerformer =
          parent.assigneeId?.equals(profileId) ||
          (plan?.taskerProfileId as mongoose.Types.ObjectId | undefined)?.equals(
            profileId,
          ) ||
          false;
      }
    }

    if (!isCreator && !isPerformer) {
      throw new ForbiddenError("Not authorized to update this task");
    }

    // Performer-only transitions
    if (isPerformer && !isCreator) {
      const allowed = ["started", "in_progress", "review", "cancelled"];
      if (!allowed.includes(status)) {
        throw new ForbiddenError(
          "Performer can only update status to started, in_progress, review, or cancelled"
        );
      }
    }

    // Creator-only restrictions
    if (isCreator && !isPerformer) {
      const restricted = ["started", "in_progress"];
      if (restricted.includes(status)) {
        throw new ForbiddenError(
          "Only assigned performer can mark task as started or in_progress"
        );
      }
    }

    if (
      (status === "started" || status === "in_progress") &&
      isPerformer &&
      isRecurringVisitPlanTask(task as unknown as Record<string, unknown>) &&
      !task.parentTaskId
    ) {
      const workChild = await RecurringVisitService.resolveWorkStartTaskOrSelf(task);
      if (workChild.parentTaskId) {
        return TaskService.updateTaskStatus(String(workChild._id), profileId, status, options);
      }
      throw new BadRequestError(
        "Visit payment must be completed before the helper can start work"
      );
    }

    // Recurring per-visit payment must be confirmed before any start transition (OTP path included).
    if (
      (status === "started" || status === "in_progress") &&
      task.status === "assigned" &&
      isPerformer
    ) {
      await RecurringVisitService.ensureVisitPaidBeforeWorkStart(task);
    }

    // OTP gate: performer cannot move assigned -> started/in_progress without successful OTP verification.
    if (
      (status === "started" || status === "in_progress") &&
      task.status === "assigned" &&
      isPerformer &&
      !options?.skipStartOtpValidation
    ) {
      const pendingAdditionalQuote = getPendingAdditionalQuoteRequest(task);
      if (pendingAdditionalQuote) {
        throw new BadRequestError(
          "Cannot start task while an additional payment request is pending decision"
        );
      }

      const startOtp = task.startOtp;
      if (!startOtp?.verifiedAt) {
        throw new BadRequestError("Start OTP verification required before starting task");
      }
    }

    // Once work starts, cancellation is not allowed.
    if (status === "cancelled" && task.status !== "assigned") {
      throw new BadRequestError("Task can only be cancelled before it is started");
    }

    // Performer cannot cancel after payment is held â€” except recurring per-visit child
    // tasks, where refund policy runs below (same as poster cancel on assigned visits).
    if (status === "cancelled" && isPerformer && !isCreator) {
      const isRecurringChildVisit =
        Boolean(task.parentTaskId) && Boolean(task.recurringVisitId);
      if (!isRecurringChildVisit) {
        const escrowForCancel = await PaymentClient.getEscrowByTaskId(taskId);
        if (isActiveEscrow(escrowForCancel)) {
          throw new BadRequestError(
            "Cannot cancel after payment is held. Contact support if you need help."
          );
        }
      }
    }

    let cancellationPaymentResult:
      | {
          success: boolean;
          cancelled?: boolean;
          refundRequired?: boolean;
          refundPending?: boolean;
          refund?: unknown;
          error?: string;
        }
      | null = null;

    if (status === "cancelled") {
      // Recurring visit children: the visit's own payment first; never the Work's newest payment.
      let escrow =
        task.parentTaskId && task.recurringVisitId
          ? await PaymentClient.getEscrowByTaskIdAndVisitId(
              String(task.parentTaskId),
              String(task.recurringVisitId),
            )
          : null;
      if (!escrow) {
        escrow = await PaymentClient.getEscrowByTaskId(taskId);
      }
      if (escrow) {
        const isRequesterCancelled = task.requesterId.equals(profileId);
        const Profile = mongoose.connection.collection("profiles");
        const cancellerProfile = await Profile.findOne({ _id: profileId });
        const rawUid =
          cancellerProfile && typeof cancellerProfile === "object" && "uid" in cancellerProfile
            ? (cancellerProfile as { uid?: unknown }).uid
            : undefined;
        const uid = typeof rawUid === "string" ? rawUid : undefined;
        const taskStart = TaskService.getTaskStartDateForCancellationPolicy(task);
        const taskBudgetAmount =
          task.budget && typeof task.budget === "object" && "amount" in task.budget
            ? Number((task.budget as { amount: number }).amount)
            : undefined;
        const escrowPublicId =
          escrow && typeof escrow === "object"
            ? String((escrow as { escrowId?: unknown }).escrowId ?? "").trim() || undefined
            : undefined;
        const cancelTaskId = escrowPublicId ? undefined : taskId;
        logger.info('[TaskService.updateTaskStatus] Cancellation payment workflow started', {
          taskId,
          actorProfileId: profileId.toString(),
          actorRole: isRequesterCancelled ? 'poster' : 'performer',
          actorUid: uid,
          hasEscrow: true,
          escrowPublicId,
          cancelTaskId,
          recurringParentTaskId: task.parentTaskId ? String(task.parentTaskId) : undefined,
          recurringVisitId: task.recurringVisitId,
          taskStartDate: taskStart.toISOString(),
          assignedAt: task.assignedAt ? new Date(task.assignedAt).toISOString() : undefined,
          feeBaseAmount:
            taskBudgetAmount !== undefined && Number.isFinite(taskBudgetAmount)
              ? taskBudgetAmount
              : undefined,
        });

        // If this task belongs to a multi-item Book Now booking order,
        // do NOT cancel the entire order's escrow here!
        // Instead, perform a partial line-item refund so other services in the booking remain active.
        let isMultiItemBookNow = false;
        let bookNowOrderId: string | undefined = undefined;
        if (typeof task.bookingOrderId === 'string' && task.bookingOrderId.trim()) {
          bookNowOrderId = task.bookingOrderId.trim();
          const siblingItems = await BookingItem.find({ orderId: bookNowOrderId });
          if (siblingItems.length > 1) {
            isMultiItemBookNow = true;
          }
        }

        let payResult: any;
        if (isMultiItemBookNow && bookNowOrderId) {
          const siblingItems = await BookingItem.find({ orderId: bookNowOrderId });
          const matchedItem = siblingItems.find((i) => String(i.taskId) === String(task._id));
          const remainingActive = siblingItems.filter(
            (i) => i.status !== 'cancelled' && String(i.taskId) !== String(task._id)
          );
          const isLastActiveItem = remainingActive.length === 0;
          const assignedAtIso = task.assignedAt ? new Date(task.assignedAt).toISOString() : null;
          const catalogId = matchedItem?.skuSnapshot?.categorySlug || task.categorySlug;
          const partnerAssigned = Boolean(task.acceptedApplicationId || (task as any).performerId);
          const partnerReachedLocation = partnerAssigned && Boolean((task as any).reachedLocationAt);

          payResult = await PaymentClient.partialRefundBookNowLineItem({
            bookingOrderId: bookNowOrderId,
            taskId: String(task._id),
            lineAmountRupees: matchedItem?.lineTotal ?? taskBudgetAmount ?? 0,
            taskStartDate: taskStart.toISOString(),
            assignedAt: assignedAtIso,
            reason: options?.cancellationReason || 'Task cancelled',
            userId: uid || '',
            taskTitle: task.title,
            isLastActiveItem,
            catalogId,
            partnerReachedLocation,
            partnerAssigned,
          });

          // Also mark the specific booking item as cancelled
          if (matchedItem) {
            matchedItem.status = 'cancelled';
            matchedItem.cancelledAt = new Date();
            matchedItem.cancellationReason = options?.cancellationReason || 'Task cancelled';
            await matchedItem.save();
          }
          if (isLastActiveItem) {
            const bOrder = await BookingOrder.findOne({ orderId: bookNowOrderId });
            if (bOrder) {
              bOrder.status = bOrder.paidAt ? 'refunded' : 'cancelled';
              bOrder.cancelledAt = new Date();
              bOrder.cancellationReason = options?.cancellationReason;
              await bOrder.save();
            }
          }
        } else {
          payResult = await PaymentClient.cancelPaymentForTask({
            taskId: cancelTaskId,
            escrowId: escrowPublicId,
            bookingOrderId:
              typeof task.bookingOrderId === 'string' && task.bookingOrderId.trim()
                ? task.bookingOrderId.trim()
                : undefined,
            reason: options?.cancellationReason,
            userId: uid,
            cancelledBy: isRequesterCancelled ? "poster" : "performer",
            taskStartDate: taskStart.toISOString(),
            assignedAt: task.assignedAt
              ? new Date(task.assignedAt).toISOString()
              : undefined,
            feeBaseAmount:
              taskBudgetAmount !== undefined && Number.isFinite(taskBudgetAmount)
                ? taskBudgetAmount
                : undefined,
            taskTitle: typeof task.title === "string" ? task.title : undefined,
          });
        }
        cancellationPaymentResult = payResult;
        logger.info('[TaskService.updateTaskStatus] Cancellation payment workflow completed', {
          taskId,
          actorRole: isRequesterCancelled ? 'poster' : 'performer',
          success: payResult.success,
          cancelled: payResult.cancelled,
          refundRequired: payResult.refundRequired,
          refund: payResult.refund,
          error: payResult.error,
        });
        if (!payResult.success) {
          throw new BadRequestError(
            formatPaymentCancellationError(
              payResult.error,
              'Payment could not be cancelled or refunded. Please try again or contact support.',
            ),
          );
        }
      }
    }

    const updateData: any = {
      status,
      updatedAt: new Date(),
    };

    if (status === "started") {
      updateData.startedAt = new Date();
    }

    if (status === "in_progress") {
      updateData.inProgressAt = new Date();
      // Backfill startedAt if task jumps directly to in_progress.
      if (!task.startedAt) {
        updateData.startedAt = new Date();
      }
    }

    if (status === "review") {
      const submittedAt = new Date();
      updateData.reviewAt = submittedAt;
      updateData.completionSubmittedAt = submittedAt;
    }

    if (status === "completed") {
      updateData.completedAt = new Date();
    }

    if (status === "cancelled") {
      updateData.cancelledAt = new Date();
      updateData.cancelledById = profileId; // âœ… Updated from cancelledBy
      updateData.cancellationReason = options?.cancellationReason;
      const refund =
        cancellationPaymentResult?.refund && typeof cancellationPaymentResult.refund === 'object'
          ? (cancellationPaymentResult.refund as { refundId?: unknown })
          : null;
      const refundId = String(refund?.refundId || '').trim();
      const refundRequired =
        typeof cancellationPaymentResult?.refundRequired === 'boolean'
          ? cancellationPaymentResult.refundRequired
          : Boolean(refundId);
      updateData.cancellationRefundStatus =
        cancellationPaymentResult?.refundPending === true
          ? 'pending_admin'
          : refundRequired
            ? 'initiated'
            : 'not_required';
      if (refundId) updateData.cancellationRefundId = refundId;
    }

    // Clear OTP state once task leaves assigned state.
    if (task.status === "assigned" && status !== "assigned") {
      updateData.startOtp = undefined;
    }

    const updatedTask = await Task.findByIdAndUpdate(taskId, updateData, {
      new: true,
      runValidators: true,
    }).lean();

    if (!updatedTask) {
      throw new NotFoundError("Task not found");
    }

    TaskService.invalidateTaskCache(taskId);
    const parentTaskIdForCache = updatedTask.parentTaskId ? String(updatedTask.parentTaskId) : "";
    if (parentTaskIdForCache) {
      TaskService.invalidateTaskCache(parentTaskIdForCache);
    }

    logger.info(`Task ${taskId} status updated to ${status} by ${profileId.toString()}`);

    if (
      status === 'completed' &&
      updatedTask.parentTaskId &&
      updatedTask.recurringVisitId
    ) {
      setImmediate(async () => {
        try {
          await RecurringVisitService.onChildVisitCompleted(updatedTask as unknown as ITask);
        } catch (err) {
          logger.error('[TaskService] Failed to advance recurring visit plan after child completion', {
            taskId,
            parentTaskId: String(updatedTask.parentTaskId),
            recurringVisitId: updatedTask.recurringVisitId,
            error: err,
          });
        }
      });
    }

    if (
      status === 'cancelled' &&
      updatedTask.parentTaskId &&
      updatedTask.recurringVisitId
    ) {
      setImmediate(async () => {
        try {
          await RecurringVisitService.onChildVisitCancelled(updatedTask as unknown as ITask, {
            reason: options?.cancellationReason,
            cancelledByProfileId: profileId,
          });
        } catch (err) {
          logger.error('[TaskService] Failed to advance recurring visit plan after child cancellation', {
            taskId,
            parentTaskId: String(updatedTask.parentTaskId),
            recurringVisitId: updatedTask.recurringVisitId,
            error: err,
          });
        }
      });
    }

    const PROGRESS_VISIT_STATUSES = new Set(['started', 'in_progress', 'review']);
    if (
      PROGRESS_VISIT_STATUSES.has(status) &&
      updatedTask.parentTaskId &&
      updatedTask.recurringVisitId
    ) {
      setImmediate(async () => {
        try {
          await RecurringVisitService.syncParentVisitOnChildProgress(
            updatedTask as unknown as ITask,
            status,
          );
        } catch (err) {
          logger.error('[TaskService] Failed to sync recurring visit progress from child task', {
            taskId,
            parentTaskId: String(updatedTask.parentTaskId),
            recurringVisitId: updatedTask.recurringVisitId,
            error: err,
          });
        }
      });
    }

    if (
      PROGRESS_VISIT_STATUSES.has(status) &&
      !updatedTask.parentTaskId &&
      RecurringVisitService.isVisitPlanTask(updatedTask as unknown as Record<string, unknown>)
    ) {
      setImmediate(async () => {
        try {
          await RecurringVisitService.reconcilePlanState(taskId);
        } catch (err) {
          logger.error('[TaskService] Failed to reconcile recurring parent visit progress', {
            taskId,
            error: err,
          });
        }
      });
    }

    // Emit real-time status update
    emitTaskStatusChanged(taskId, updatedTask);

    // â”€â”€ Push + in-app notifications for progress status changes â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
    // Notify the poster whenever the tasker moves the task forward.
    // Runs non-blocking so it never delays the HTTP response.
    const PROGRESS_STATUSES = new Set(['started', 'in_progress', 'review']);
    if (PROGRESS_STATUSES.has(status) && isPerformer) {
      setImmediate(async () => {
        try {
          const Profile = mongoose.connection.collection('profiles');
          const requesterProfile = await Profile.findOne({ _id: task.requesterId });
          const posterUid =
            requesterProfile &&
            typeof requesterProfile === 'object' &&
            'uid' in requesterProfile
              ? String((requesterProfile as any).uid || '')
              : '';

          if (!posterUid) {
            logger.warn('[TaskService] Progress notification: could not resolve poster UID', { taskId, status });
            return;
          }

          const assigneeProfile = task.assigneeId
            ? await Profile.findOne({ _id: task.assigneeId })
            : null;
          const taskerName: string =
            (assigneeProfile as any)?.name ||
            (assigneeProfile as any)?.fullName ||
            'Your helper';

          const statusLabels: Record<string, { title: string; body: string }> = {
            started: {
              title: 'Work has started',
              body: `${taskerName} has started working on "${task.title}".`,
            },
            in_progress: {
              title: 'Work is in progress',
              body: `${taskerName} has marked "${task.title}" as in progress.`,
            },
            review: {
              title: 'Work submitted for review',
              body: `${taskerName} has submitted "${task.title}" for your review. Please check and approve.`,
            },
          };

          const { title, body } = statusLabels[status] ?? {
            title: 'Task update',
            body: `The status of "${task.title}" has been updated to ${status}.`,
          };

          const notificationData = {
            taskId,
            status,
            eventKey: 'TASK_UPDATED',
            entityType: 'task',
            recipientRole: 'customer',
          };

          // Push notification (FCM)
          await NotificationClient.send({
            eventKey: 'TASK_UPDATED',
            category: 'taskUpdates',
            actorId: String(profileId),
            recipients: [posterUid],
            entity: { type: 'task', id: taskId },
            title,
            body,
            data: notificationData,
          });

          // In-app notification (polling / notification centre)
          await InAppNotificationClient.send({
            userId: posterUid,
            title,
            body,
            type: status === 'review' ? 'success' : 'info',
            category: 'taskUpdates',
            data: notificationData,
          });

          logger.info('[TaskService] Progress notification sent to poster', {
            taskId,
            status,
            posterUid,
          });
        } catch (err) {
          logger.warn('[TaskService] Failed to send progress notification to poster', {
            taskId,
            status,
            error: err instanceof Error ? err.message : err,
          });
        }
      });
    }

    // â”€â”€ Push + in-app notifications to tasker for poster-triggered status changes â”€â”€
    // When the poster marks the task completed, notify the tasker immediately.
    if (status === 'completed' && isCreator && task.assigneeId) {
      const assigneeId = task.assigneeId;
      setImmediate(async () => {
        try {
          if (!assigneeId) return;
          const Profile = mongoose.connection.collection('profiles');
          const assigneeProfile = await Profile.findOne({ _id: assigneeId });
          const taskerUid = assigneeProfile?.uid ? String(assigneeProfile.uid) : '';

          if (!taskerUid) {
            logger.warn('[TaskService] Completed notification: could not resolve tasker UID', { taskId });
            return;
          }

          const notifData = {
            taskId,
            taskTitle: task.title || 'your task',
            status: 'completed',
            eventKey: 'TASK_COMPLETED_TASKER',
            entityType: 'task',
          };

          // Push notification
          await NotificationClient.send({
            eventKey: 'TASK_COMPLETED_TASKER',
            category: 'taskUpdates',
            actorId: String(profileId),
            recipients: [taskerUid],
            entity: { type: 'task', id: taskId },
            title: 'Work approved',
            body: `The poster has approved your work on "${task.title}". Payment will be processed shortly.`,
            data: notifData,
          });

          // In-app notification
          await InAppNotificationClient.send({
            userId: taskerUid,
            title: 'Work approved',
            body: `The poster has approved your work on "${task.title}". Payment will be processed shortly.`,
            type: 'success',
            category: 'taskUpdates',
            data: notifData,
          });

          const waMinute = Math.floor(Date.now() / 60000);
          fireDialogWhatsAppForUser({
            uid: taskerUid,
            eventKey: 'TASK_COMPLETED_TASKER',
            category: 'taskUpdates',
            payload: {
              title: 'Work approved',
              body: `The poster has approved your work on "${task.title}". Payment will be processed shortly.`,
              taskTitle: task.title || 'your task',
              taskId,
              status: 'completed',
            },
            idempotencyKey:
              `eh-push:${taskerUid}:TASK_COMPLETED_TASKER:${taskId}:${waMinute}`.slice(0, 200),
          });
          fireWhatsAppNotify({
            uid: taskerUid,
            templateKey: 'wa_work_completed_helper',
            category: 'taskUpdates',
            templateBody: { var_1: task.title || 'your task' },
            templateButtons: taskOpenAppButton(String(taskId)),
            idempotencyKey: `completed-helper:${taskId}`,
            metadata: {
              workId: String(taskId),
              recipientRole: 'helper',
              metaTemplateName: 'extrahand_work_completed_helper',
            },
          });

          logger.info('[TaskService] Completion notification sent to tasker', { taskId, taskerUid });

          const { posterUid, assigneeUid: helperUid } = await resolveTaskParticipantUids(task);
          if (posterUid) {
            await notifyPosterOnTaskCompleted({
              taskId: String(taskId),
              taskTitle: task.title || 'your work',
              posterUid,
              assigneeUid: helperUid || taskerUid,
              actorUid: helperUid || taskerUid,
            });
            logger.info('[TaskService] Completion notification sent to poster', {
              taskId,
              posterUid,
            });
          }
        } catch (err) {
          logger.warn('[TaskService] Failed to send completion notification to tasker', {
            taskId,
            error: err instanceof Error ? err.message : err,
          });
        }
      });
    }

    // Email: task cancelled â†’ notify the other party
    if (status === "cancelled") {
      try {
        const Profile = mongoose.connection.collection("profiles");
        const isRequesterCancelled = task.requesterId.equals(profileId);
        const otherPartyId = isRequesterCancelled ? task.assigneeId : task.requesterId;
        const cancellerProfile = await Profile.findOne({ _id: profileId });

        // Fallback for poster: ensure cancellation + refund timeline notification is created
        // even if payment-service in-app notification fails.
        if (isRequesterCancelled && cancellationPaymentResult?.refundRequired) {
          const requesterProfile = await Profile.findOne({ _id: task.requesterId });
          if (requesterProfile?.uid) {
            logger.info('[TaskService.updateTaskStatus] Sending poster refund fallback in-app notification', {
              taskId,
              posterUid: requesterProfile.uid,
              actionUrl: `/tasks/${taskId}/track`,
            });

            await InAppNotificationClient.send({
              userId: requesterProfile.uid,
              title: 'Task cancelled',
              body: `The task "${task.title}" has been cancelled.`,
              type: 'warning',
              category: 'taskUpdates',
              data: {
                taskId: taskId.toString(),
                actionUrl: `/tasks/${taskId}/track`,
                eventKey: 'TASK_CANCELLED_CUSTOMER',
                entityType: 'task',
                recipientRole: 'customer',
              },
            });

            await NotificationClient.send({
              eventKey: 'TASK_CANCELLED_CUSTOMER',
              category: 'taskUpdates',
              actorId: 'system',
              recipients: [requesterProfile.uid],
              recipientRole: 'customer',
              entity: { type: 'task', id: taskId.toString() },
              title: 'Task cancelled',
              body: `The task "${task.title}" has been cancelled.`,
              data: {
                taskId: taskId.toString(),
                actionUrl: `/tasks/${taskId}/track`,
                eventKey: 'TASK_CANCELLED_CUSTOMER',
                entityType: 'task',
                recipientRole: 'customer',
              },
            });
          }
        }

        if (isRequesterCancelled) {
          // Customer cancelled → notify assigned partner/helper
          await notifyPartnerOnTaskCancelledByCustomer({
            task,
            cancellerUid: cancellerProfile?.uid || profileId,
            reason: options?.cancellationReason,
          });
        } else if (otherPartyId) {
          // Performer/helper cancelled → notify customer
          const otherProfile = await Profile.findOne({ _id: otherPartyId });
          if (otherProfile?.email) {
            EmailServiceClient.sendTaskCancelled(otherProfile.email, {
              recipientName: otherProfile.name || otherProfile.fullName || "There",
              taskTitle: task.title,
              cancelledByName: cancellerProfile?.name || cancellerProfile?.fullName,
              reason: options?.cancellationReason,
              browseUrl: `${config.WEB_APP_URL}/tasks`,
              userId: otherProfile.uid,
            }).catch((err) =>
              logger.error("Error sending task_cancelled email", {
                taskId,
                error: err instanceof Error ? err.message : "Unknown error",
              })
            );
          }

          if (otherProfile?.uid) {
            logger.info('[TaskService.updateTaskStatus] Sending task cancelled in-app notification to customer', {
              taskId,
              recipientUid: otherProfile.uid,
              actionUrl: `${config.WEB_APP_URL}/tasks/${taskId}/track`,
            });

            await InAppNotificationClient.send({
              userId: otherProfile.uid,
              title: 'Task cancelled',
              body: `The task "${task.title}" has been cancelled. Open the task track page for details.`,
              type: 'warning',
              category: 'taskUpdates',
              data: {
                taskId: taskId.toString(),
                actionUrl: `/tasks/${taskId}/track`,
                recipientRole: 'partner',
              },
            });

            const cancelEventKey = 'TASK_CANCELLED_CUSTOMER';
            const cancelTitle = 'Task cancelled';
            const cancelBody = `The task "${task.title}" has been cancelled.`;
            const cancelTaskTitle = task.title || 'your task';
            try {
              await NotificationClient.send({
                eventKey: cancelEventKey,
                category: 'taskUpdates',
                actorId: String(cancellerProfile?.uid || profileId),
                recipients: [otherProfile.uid],
                entity: { type: 'task', id: taskId.toString() },
                title: cancelTitle,
                body: cancelBody,
                data: {
                  taskId: taskId.toString(),
                  taskTitle: cancelTaskTitle,
                  actionUrl: `/tasks/${taskId}/track`,
                  eventKey: cancelEventKey,
                  entityType: 'task',
                },
              });
            } catch (pushErr) {
              logger.warn('Error sending task cancelled push notification', {
                taskId,
                cancelEventKey,
                error: pushErr instanceof Error ? pushErr.message : 'Unknown error',
              });
            }

            const waMinute = Math.floor(Date.now() / 60000);
            fireDialogWhatsAppForUser({
              uid: otherProfile.uid,
              eventKey: cancelEventKey,
              category: 'taskUpdates',
              payload: {
                title: cancelTitle,
                body: cancelBody,
                taskTitle: cancelTaskTitle,
                taskId: taskId.toString(),
              },
              idempotencyKey:
                `eh-push:${otherProfile.uid}:${cancelEventKey}:${taskId}:${waMinute}`.slice(0, 200),
            });

            fireWhatsAppNotify({
              uid: otherProfile.uid,
              templateKey: 'wa_work_cancelled_customer',
              category: 'taskUpdates',
              templateBody: { var_1: cancelTaskTitle },
              templateButtons: taskOpenAppButton(taskId.toString()),
              idempotencyKey: `cancel:${taskId.toString()}:${otherProfile.uid}`,
              metadata: {
                workId: taskId.toString(),
                recipientRole: 'customer',
                metaTemplateName: 'extrahand_work_cancelled_customer',
              },
            });
          }
        }

        // Notify the performer about the penalty if they cancelled
        if (!isRequesterCancelled && cancellerProfile && cancellerProfile.uid) {
          try {
            await InAppNotificationClient.send({
              userId: cancellerProfile.uid,
              title: 'Cancellation Penalty',
              body: `A penalty has been recorded for cancelling "${task.title}". It will be deducted from your future payouts.`,
              type: 'warning',
              category: 'payments',
              data: {
                taskId: taskId.toString(),
                actionUrl: '/profile?section=payments'
              }
            });
            
            if (cancellerProfile.email) {
               // We will use task_cancelled template but indicating it's about penalty
               EmailServiceClient.sendTaskCancelled(cancellerProfile.email, {
                  recipientName: cancellerProfile.name || cancellerProfile.fullName || "There",
                  taskTitle: task.title,
                  cancelledByName: "You",
                  reason: "A penalty has been applied to your account for this cancellation.",
                  browseUrl: `${config.WEB_APP_URL}/profile?section=payments`,
                  userId: cancellerProfile.uid,
               }).catch(e => logger.error("Penalty email failed", { error: e }));
            }
          } catch (e) {
            logger.error("Penalty notification failed", {
              taskId,
              error: e instanceof Error ? e.message : "Unknown error",
            });
          }
        }
      } catch (error) {
        logger.error("Error sending task_cancelled email", {
          taskId,
          error: error instanceof Error ? error.message : "Unknown error",
        });
      }
    }

    // Email: task started / in_progress â†’ notify requester
    if ((status === "started" || status === "in_progress") && task.status === "assigned") {
      try {
        const Profile = mongoose.connection.collection("profiles");
        const requesterProfile = await Profile.findOne({ _id: task.requesterId });
        const assigneeProfile = task.assigneeId
          ? await Profile.findOne({ _id: task.assigneeId })
          : null;
        if (requesterProfile?.email) {
          EmailServiceClient.sendTaskStarted(requesterProfile.email, {
            requesterName: requesterProfile.name || requesterProfile.fullName || "There",
            assigneeName: assigneeProfile?.name || assigneeProfile?.fullName || "Your tasker",
            taskTitle: task.title,
            startedAt: new Date().toLocaleString(),
            taskUrl: `${config.WEB_APP_URL}/tasks/${taskId}/track`,
            userId: requesterProfile.uid,
          }).catch((err) =>
            logger.error("Error sending task_started email", {
              taskId,
              error: err instanceof Error ? err.message : "Unknown error",
            })
          );
        }
      } catch (error) {
        logger.error("Error sending task_started email", {
          taskId,
          error: error instanceof Error ? error.message : "Unknown error",
        });
      }
    }

    // Email: task completed â†’ notify requester + assignee (when poster marks completed directly)
    if (status === "completed" && task.status !== "completed") {
      try {
        const Profile = mongoose.connection.collection("profiles");
        const requesterProfile = await Profile.findOne({ _id: task.requesterId });
        const assigneeProfile = task.assigneeId
          ? await Profile.findOne({ _id: task.assigneeId })
          : null;
        const completedDateStr = new Date().toLocaleDateString();
        const taskUrl = `${config.WEB_APP_URL}/tasks/${taskId}/track`;
        const reviewUrl = `${config.WEB_APP_URL}/tasks/${taskId}/track`;

        if (requesterProfile?.email) {
          EmailServiceClient.sendTaskCompleted(requesterProfile.email, {
            recipientName: requesterProfile.name || requesterProfile.fullName || "There",
            taskTitle: task.title,
            isTasker: false,
            completedDate: completedDateStr,
            reviewUrl,
            taskUrl,
            userId: requesterProfile.uid,
          }).catch((err) =>
            logger.error("Error sending task_completed email to requester", {
              taskId,
              error: err instanceof Error ? err.message : "Unknown error",
            })
          );

          EmailServiceClient.sendReviewRequest(requesterProfile.email, {
            reviewerName: requesterProfile.name || "There",
            revieweeName: assigneeProfile?.name || assigneeProfile?.fullName || "Your tasker",
            taskTitle: task.title,
            isRequester: true,
            completedDate: completedDateStr,
            reviewUrl,
            userId: requesterProfile.uid,
          }).catch((err) =>
            logger.error("Error sending review_request email", {
              taskId,
              error: err instanceof Error ? err.message : "Unknown error",
            })
          );
        }

        if (assigneeProfile?.email) {
          EmailServiceClient.sendTaskCompleted(assigneeProfile.email, {
            recipientName: assigneeProfile.name || assigneeProfile.fullName || "There",
            taskTitle: task.title,
            isTasker: true,
            completedDate: completedDateStr,
            amount: task.budget?.amount,
            reviewUrl,
            taskUrl,
            userId: assigneeProfile.uid,
          }).catch((err) =>
            logger.error("Error sending task_completed email to assignee", {
              taskId,
              error: err instanceof Error ? err.message : "Unknown error",
            })
          );
        }
      } catch (error) {
        logger.error("Error sending task_completed emails", {
          taskId,
          error: error instanceof Error ? error.message : "Unknown error",
        });
      }

      // Auto-request payout immediately after task status set to completed
      const performerUid = updatedTask?.assigneeUid || task.assigneeUid;
      if (updatedTask?.assigneeId && performerUid) {
        try {
          const payoutAmount = typeof task.budget === 'object' ? task.budget.amount : Number(task.budget);
          logger.info(`[Auto-Payout] Initiating auto-payout from updateTaskStatus for task ${taskId}, performer: ${performerUid}, amount: ${payoutAmount}`);
          const payoutResult = await PaymentClient.processTaskCompletionPayout({
            taskId,
            performerUid,
            amount: payoutAmount,
            taskTitle: updatedTask.title || task.title,
            visitId: updatedTask.recurringVisitId ? String(updatedTask.recurringVisitId) : undefined,
            parentTaskId:
              updatedTask.recurringVisitId && updatedTask.parentTaskId
                ? String(updatedTask.parentTaskId)
                : undefined,
          });
          logger.info(`[Auto-Payout] Payout result from updateTaskStatus for task ${taskId}:`, payoutResult);
          
          const bookNowComplete = isBookNowTaskForCompletion(task);
          await InAppNotificationClient.send({
            userId: updatedTask.assigneeId.toString(),
            title: payoutResult.success
              ? bookNowComplete
                ? BOOK_NOW_PARTNER_PAYOUT_COPY.workCompletedTitle
                : 'Payout Initiated'
              : 'Payout Initiation Failed',
            body: payoutResult.success
              ? bookNowComplete
                ? BOOK_NOW_PARTNER_PAYOUT_COPY.workCompletedSoftBody
                : `Task completed. Payout of ₹${payoutAmount} has been initiated automatically.`
              : `Task completed. Payout initiation failed: ${payoutResult.error || 'Please request manually'}.`,
            type: 'info',
            category: 'payments',
            data: {
              taskId,
              actionUrl: '/profile?section=payments',
              eventKey: payoutResult.success
                ? bookNowComplete
                  ? BOOK_NOW_PARTNER_PAYOUT_COPY.pendingVisibilityEventKey
                  : 'PAYOUT_INITIATED'
                : 'PAYOUT_FAILED',
            },
          });
        } catch (paymentError: any) {
          logger.error(`[Auto-Payout] Error processing auto-payout in updateTaskStatus for task ${taskId}:`, paymentError);
        }
      } else {
        logger.warn('[Auto-Payout] Skipping auto-payout in updateTaskStatus: assignee details missing', { taskId });
      }
    }

    TaskService.invalidateTaskCache(taskId);
    return updatedTask as unknown as ITask;
  }

  /**
   * Request or resend task start OTP.
   * OTP is sent to requester (poster) and must be shared with tasker in person.
   */
  static async requestStartOtp(
    taskId: string,
    profileId: mongoose.Types.ObjectId,
    _uid: string,
    journeyStarted?: {
      at: Date;
      location: { lat: number; lng: number };
    },
  ): Promise<{ sentTo: string; expiresAt: null; resendAvailable: false; deliveryStatus: 'queued' }> {
    const task = await Task.findById(taskId);
    if (!task) {
      const qcOrder = await findQcOrderById(taskId);
      if (qcOrder) {
        const isPerformer =
          (qcOrder.assigneeId && String(qcOrder.assigneeId) === String(profileId)) ||
          (qcOrder.partnerId && String(qcOrder.partnerId) === String(profileId)) ||
          (qcOrder.assignedTo?.profileId && String(qcOrder.assignedTo.profileId) === String(profileId));

        if (!isPerformer) {
          throw new ForbiddenError("Only assigned performer can request start OTP");
        }

        if (qcOrder.status === 'started' || qcOrder.startOtp?.verifiedAt) {
          throw new BadRequestError('Start OTP has already been used');
        }
        const now = new Date();
        let otp = String(qcOrder.startOtp?.codeHash || '');
        let requestedAt = qcOrder.startOtp?.requestedAt
          ? new Date(qcOrder.startOtp.requestedAt)
          : now;
        const journeyStartedRecord =
          buildJourneyStartedRecord(qcOrder.journeyStarted, journeyStarted, now);
        if (!otp) {
          otp = String(Math.floor(1000 + Math.random() * 9000));
          await updateQcOrderById(qcOrder._id, {
            startOtp: {
              codeHash: otp,
              codePlain: otp,
              requestedAt,
              attempts: 0,
              resendCount: 0,
              requestedById: profileId,
            },
            executionPhase: 'on_the_way',
            onTheWayAt: journeyStartedRecord.at,
            journeyStarted: journeyStartedRecord,
            updatedAt: now,
          });
        } else if (
          needsJourneyStartedUpdate(qcOrder.journeyStarted, journeyStarted) ||
          String(qcOrder.executionPhase || '').toLowerCase() !== 'on_the_way'
        ) {
          await updateQcOrderById(qcOrder._id, {
            executionPhase: 'on_the_way',
            onTheWayAt: journeyStartedRecord.at,
            journeyStarted: journeyStartedRecord,
            updatedAt: now,
          });
        }
        emitTaskExecutionProgress(String(qcOrder._id), {
          status: qcOrder.status,
          executionPhase: 'on_the_way',
          onTheWayAt: journeyStartedRecord.at,
          arrivedAt: qcOrder.arrivedAt,
        });
        const requesterUid = String(qcOrder.requesterUid || qcOrder.userId || '');
        const requesterName = String(qcOrder.customerName || qcOrder.address?.name || 'Customer');
        await enqueueStartOtpNotifications({
          jobKey: createStartOtpNotificationJobKey(String(qcOrder._id), requestedAt),
          taskId: String(qcOrder._id),
          requesterUid,
          requesterPhone: String(qcOrder.address?.phone || ''),
          requesterName,
          taskerName: 'Your helper',
          taskTitle: String(qcOrder.title || 'Quick Commerce order'),
          otp,
          notificationData: {
            taskId: String(qcOrder._id),
            taskTitle: String(qcOrder.title || 'Quick Commerce order'),
            otp,
            otpType: 'task_start',
            eventKey: 'HELPER_ON_THE_WAY',
            executionPhase: 'on_the_way',
          },
        });
        invalidatePartnerLocationSubject(String(qcOrder._id));
        invalidatePartnerLocationSubject(taskId);

        logger.info('[OTP] Queued start OTP notification for Quick Commerce order', {
          orderId: String(qcOrder._id),
        });
        return {
          sentTo: requesterName,
          expiresAt: null,
          resendAvailable: false,
          deliveryStatus: 'queued',
        };
      }

      throw new NotFoundError("Task not found");
    }

    const workTask = await RecurringVisitService.resolveWorkStartTaskOrSelf(task);
    const effectiveTaskId = String(workTask._id);

    const isPerformer = workTask.assigneeId?.equals(profileId) || false;
    if (!isPerformer) {
      throw new ForbiddenError("Only assigned performer can request start OTP");
    }

    if (workTask.status !== "assigned") {
      throw new BadRequestError("OTP can only be requested when task is in assigned status");
    }

    await RecurringVisitService.ensureVisitPaidBeforeWorkStart(workTask);

    const Profile = mongoose.connection.collection("profiles");
    const requesterProfile = await Profile.findOne({ _id: workTask.requesterId });

    const requesterUid =
      requesterProfile && typeof requesterProfile === "object" && "uid" in requesterProfile
        ? (requesterProfile as { uid?: unknown }).uid
        : undefined;

    if (!requesterUid || typeof requesterUid !== "string") {
      throw new BadRequestError("Requester notification channel unavailable");
    }

    if (workTask.startOtp?.verifiedAt) {
      throw new BadRequestError('Start OTP has already been used');
    }

    const now = new Date();
    const journeyStartedRecord =
      buildJourneyStartedRecord(workTask.journeyStarted, journeyStarted, now);
    let otp = String(workTask.startOtp?.codeHash || '');
    let requestedAt = workTask.startOtp?.requestedAt
      ? new Date(workTask.startOtp.requestedAt)
      : now;
    if (!otp) {
      otp = generateStartOtpCode();
      const updatedTask = await Task.findOneAndUpdate(
        {
          _id: workTask._id,
          status: 'assigned',
          $or: [
            { 'startOtp.codeHash': { $exists: false } },
            { 'startOtp.codeHash': null },
          ],
        },
        {
          $set: {
            startOtp: {
              codeHash: otp,
              codePlain: otp,
              requestedAt,
              attempts: 0,
              resendCount: 0,
              requestedById: profileId,
            },
            executionPhase: 'on_the_way',
            onTheWayAt: journeyStartedRecord.at,
            journeyStarted: journeyStartedRecord,
          },
        },
        { new: true },
      );
      const activeTask = updatedTask || (await Task.findById(workTask._id));
      if (!activeTask?.startOtp?.codeHash) {
        throw new BadRequestError('Could not issue task start OTP');
      }
      otp = activeTask.startOtp.codeHash;
      requestedAt = activeTask.startOtp.requestedAt || requestedAt;
      workTask.startOtp = activeTask.startOtp;
      workTask.executionPhase = activeTask.executionPhase;
      workTask.onTheWayAt = activeTask.onTheWayAt;
      workTask.journeyStarted = activeTask.journeyStarted;
      TaskService.invalidateTaskCache(effectiveTaskId);
      if (effectiveTaskId !== taskId) TaskService.invalidateTaskCache(taskId);
      invalidatePartnerLocationSubject(effectiveTaskId);
      if (effectiveTaskId !== taskId) invalidatePartnerLocationSubject(taskId);
    }
    if (
      needsJourneyStartedUpdate(workTask.journeyStarted, journeyStarted) ||
      String(workTask.executionPhase || '').toLowerCase() !== 'on_the_way'
    ) {
      const updatedJourneyTask = await Task.findOneAndUpdate(
        {
          _id: workTask._id,
          status: 'assigned',
          $or: [
            { executionPhase: { $ne: 'on_the_way' } },
            { 'journeyStarted.at': { $exists: false } },
            { 'journeyStarted.at': null },
            { 'journeyStarted.location.lat': { $exists: false } },
            { 'journeyStarted.location.lat': null },
            { 'journeyStarted.location.lng': { $exists: false } },
            { 'journeyStarted.location.lng': null },
          ],
        },
        {
          $set: {
            journeyStarted: journeyStartedRecord,
            onTheWayAt: journeyStartedRecord.at,
            executionPhase: 'on_the_way',
          },
        },
        { new: true },
      );
      if (updatedJourneyTask) {
        workTask.journeyStarted = updatedJourneyTask.journeyStarted;
        workTask.onTheWayAt = updatedJourneyTask.onTheWayAt;
        workTask.executionPhase = updatedJourneyTask.executionPhase;
      }
      TaskService.invalidateTaskCache(effectiveTaskId);
      if (effectiveTaskId !== taskId) TaskService.invalidateTaskCache(taskId);
      invalidatePartnerLocationSubject(effectiveTaskId);
      if (effectiveTaskId !== taskId) invalidatePartnerLocationSubject(taskId);
    }

    emitTaskExecutionProgress(effectiveTaskId, workTask);

    const { workTitle: workTitleForOtp, visitNumber } =
      await RecurringVisitService.resolveStartOtpWorkTitle(workTask);

    const journeyTitle = 'Helper on the way';
    const journeyBody = `Your helper has started from their location for "${workTitleForOtp}".`;
    const notificationData = {
      taskId: effectiveTaskId,
      taskTitle: workTitleForOtp,
      visitNumber,
      parentTaskId: workTask.parentTaskId ? String(workTask.parentTaskId) : undefined,
      recurringVisitId: workTask.recurringVisitId ? String(workTask.recurringVisitId) : undefined,
      otp,
      otpType: 'task_start',
      eventKey: 'HELPER_ON_THE_WAY',
      entityType: 'task',
      executionPhase: 'on_the_way',
      scheduledLabel: 'soon',
    };

    // Send via both email and in-app notifications for redundancy
    let taskerName = "tasker";
    if (workTask.assigneeId && typeof workTask.assigneeId === "object") {
      try {
        const assigneeId = workTask.assigneeId as mongoose.Types.ObjectId;
        const assigneeProfile = await Profile.findOne({ _id: assigneeId });
        if (assigneeProfile) {
          taskerName = (assigneeProfile as any).name || (assigneeProfile as any).fullName || "tasker";
        }
      } catch (err) {
        logger.warn("Failed to fetch assignee profile for task start OTP", {
          taskId: effectiveTaskId,
          error: err,
        });
      }
    }
    const requesterName = requesterProfile?.name || requesterProfile?.fullName || "requester";
    const requesterEmail =
      requesterProfile && typeof requesterProfile === "object" && "email" in requesterProfile
        ? (requesterProfile as { email?: unknown }).email
        : undefined;
    const requesterPhone = [
      requesterProfile?.phone,
      requesterProfile?.phoneNumber,
      requesterProfile?.mobile,
    ].find((value): value is string => typeof value === 'string' && value.trim().length > 0);
    await enqueueStartOtpNotifications({
      jobKey: createStartOtpNotificationJobKey(effectiveTaskId, requestedAt),
      taskId: effectiveTaskId,
      requesterUid,
      requesterEmail:
        typeof requesterEmail === 'string' && requesterEmail.trim()
          ? requesterEmail.trim()
          : undefined,
      requesterPhone,
      requesterName,
      taskerName,
      taskTitle: workTitleForOtp,
      otp,
      notificationData,
    });

    // WhatsApp — Meta template extrahand_work_starting_soon (Dialog + legacy)
    const waMinute = Math.floor(Date.now() / 60000);
    const waIdempotencyKey =
      `eh-push:${requesterUid}:HELPER_ON_THE_WAY:${effectiveTaskId}:${waMinute}`.slice(0, 200);
    fireDialogWhatsAppForUser({
      uid: requesterUid,
      eventKey: 'HELPER_ON_THE_WAY',
      category: 'taskUpdates',
      payload: {
        title: journeyTitle,
        body: journeyBody,
        taskTitle: workTitleForOtp,
        scheduledLabel: 'soon',
        taskId: effectiveTaskId,
        executionPhase: 'on_the_way',
      },
      idempotencyKey: waIdempotencyKey,
    });
    fireWhatsAppNotify({
      uid: requesterUid,
      templateKey: 'wa_work_starting_soon',
      category: 'taskUpdates',
      templateBody: {
        var_1: workTitleForOtp || 'your work',
        var_2: 'soon',
      },
      templateButtons: taskOpenAppButton(String(effectiveTaskId)),
      idempotencyKey: `extrahand_work_starting_soon:journey:${effectiveTaskId}:${requesterUid}`,
      metadata: {
        workId: String(effectiveTaskId),
        triggerType: 'helper_start_journey',
        recipientRole: 'customer',
        metaTemplateName: 'extrahand_work_starting_soon',
      },
    });

    logger.info('[OTP] Start OTP notification job accepted', {
      taskId: effectiveTaskId,
    });

    return {
      sentTo: requesterName,
      expiresAt: null,
      resendAvailable: false,
      deliveryStatus: 'queued',
    };
  }

  /**
   * Verify task start OTP and mark task as started.
   */
  static async verifyStartOtp(
    taskId: string,
    profileId: mongoose.Types.ObjectId,
    otp: string
  ): Promise<ITask> {
    const task = await Task.findById(taskId);
    if (!task) {
      const qcOrder = await findQcOrderById(taskId);
      if (qcOrder) {
        const isPerformer =
          (qcOrder.assigneeId && String(qcOrder.assigneeId) === String(profileId)) ||
          (qcOrder.partnerId && String(qcOrder.partnerId) === String(profileId)) ||
          (qcOrder.assignedTo?.profileId && String(qcOrder.assignedTo.profileId) === String(profileId));

        if (!isPerformer) {
          throw new ForbiddenError("Only assigned performer can verify start OTP");
        }
        if (qcOrder.status === 'started' || qcOrder.startOtp?.verifiedAt) {
          throw new BadRequestError('Start OTP has already been used');
        }

        const sanitizedOtp = (otp || "").replace(/\D/g, "").slice(0, 4);
        if (sanitizedOtp.length !== 4) {
          throw new BadRequestError("Please enter a valid 4-digit OTP");
        }

        const posterUid = qcOrder.requesterUid || qcOrder.userId;
        if (acceptsPosterDummyStartOtp(posterUid, sanitizedOtp)) {
          logger.warn("start_otp_poster_dummy_accepted_qc", { taskId: qcOrder._id, posterUid });
        } else {
          if (!qcOrder.startOtp?.codeHash) {
            throw new BadRequestError("Start OTP not requested. Please request OTP first");
          }
          if ((qcOrder.startOtp.attempts || 0) >= START_OTP_MAX_ATTEMPTS) {
            throw new BadRequestError('Too many invalid OTP attempts. Contact support to continue.');
          }
          if (qcOrder.startOtp.codeHash !== sanitizedOtp) {
            const attempts = await incrementQcStartOtpAttempts(qcOrder._id, START_OTP_MAX_ATTEMPTS);
            if (attempts === null || attempts >= START_OTP_MAX_ATTEMPTS) {
              throw new BadRequestError('OTP mismatch. Maximum attempts reached.');
            }
            throw new BadRequestError("OTP mismatch");
          }
        }

        const now = new Date();
        if (!acceptsPosterDummyStartOtp(posterUid, sanitizedOtp)) {
          const claimed = await claimQcStartOtpVerification(qcOrder._id, sanitizedOtp, now);
          if (!claimed) throw new BadRequestError('Start OTP has already been used or is invalid');
        } else {
          await updateQcOrderById(qcOrder._id, {
            'startOtp.verifiedAt': now,
            status: 'started',
            startedAt: now,
            executionPhase: 'on_the_way',
            updatedAt: now,
          });
        }
        const updated = await findQcOrderById(qcOrder._id);
        const updatedTask = normalizeQcOrderToTask(updated) as unknown as ITask;
        emitTaskExecutionProgress(String(qcOrder._id), updatedTask);
        return updatedTask;
      }

      throw new NotFoundError("Task not found");
    }

    const workTask = await RecurringVisitService.resolveWorkStartTaskOrSelf(task);
    const effectiveTaskId = String(workTask._id);

    const isPerformer = workTask.assigneeId?.equals(profileId) || false;
    if (!isPerformer) {
      throw new ForbiddenError("Only assigned performer can verify start OTP");
    }

    const currentStatus = String(workTask.status || "").toLowerCase();
    if (currentStatus === "started" || currentStatus === "in_progress") {
      return workTask;
    }

    if (currentStatus !== "assigned") {
      throw new BadRequestError("Task is not in assigned state");
    }

    // Reverted: no additional-quote pending gate in legacy flow.

    const sanitizedOtp = (otp || "").replace(/\D/g, "").slice(0, 4);
    if (sanitizedOtp.length !== 4) {
      throw new BadRequestError("Please enter a valid 4-digit OTP");
    }

    const Profile = mongoose.connection.collection("profiles");
    const posterProfile = await Profile.findOne({ _id: workTask.requesterId });
    const rawPosterUid =
      posterProfile && typeof posterProfile === "object" && "uid" in posterProfile
        ? (posterProfile as { uid?: unknown }).uid
        : undefined;
    const posterUid = typeof rawPosterUid === "string" ? rawPosterUid : undefined;

    if (acceptsPosterDummyStartOtp(posterUid, sanitizedOtp)) {
      logger.warn("start_otp_poster_dummy_accepted", {
        taskId: effectiveTaskId,
        posterUid: posterUid ?? null,
      });
      return TaskService.updateTaskStatus(effectiveTaskId, profileId, "started", {
        skipStartOtpValidation: true,
      });
    }

    if (!workTask.startOtp?.codeHash) {
      throw new BadRequestError("Start OTP not requested. Please request OTP first");
    }

    if ((workTask.startOtp.attempts || 0) >= START_OTP_MAX_ATTEMPTS) {
      throw new BadRequestError("Too many invalid OTP attempts. Contact support to continue.");
    }

    if (workTask.startOtp.codeHash !== sanitizedOtp) {
      const updateResult = await Task.updateOne(
        {
          _id: workTask._id,
          status: 'assigned',
          'startOtp.codeHash': workTask.startOtp.codeHash,
          'startOtp.attempts': { $lt: START_OTP_MAX_ATTEMPTS },
          'startOtp.verifiedAt': { $exists: false },
        },
        { $inc: { 'startOtp.attempts': 1 } },
      );
      if (updateResult.modifiedCount !== 1) {
        throw new BadRequestError('Too many invalid OTP attempts. Contact support to continue.');
      }

      throw new BadRequestError("OTP mismatch");
    }

    const now = new Date();
    const claimResult = await Task.updateOne(
      {
        _id: workTask._id,
        status: 'assigned',
        'startOtp.codeHash': sanitizedOtp,
        'startOtp.verifiedAt': { $exists: false },
      },
      { $set: { 'startOtp.verifiedAt': now } },
    );
    if (claimResult.modifiedCount !== 1) {
      throw new BadRequestError('Start OTP has already been used or is invalid');
    }

    return TaskService.updateTaskStatus(effectiveTaskId, profileId, "started", {
      skipStartOtpValidation: true,
    });
  }

  /**
   * Submit completion proof for review
   */
  static async submitCompletionProof(
    taskId: string,
    uid: string,
    notes?: string
  ): Promise<ITask> {
    const task = await Task.findById(taskId);
    if (!task) {
      throw new NotFoundError('Task not found');
    }

    // Check if user is the assigned performer
    const isAssignedPerformer = task.assigneeId?.toString() === uid;
    let hasAcceptedApplication = false;

    if (!isAssignedPerformer) {
      try {
        const TaskApplication = (await import('../models/TaskApplication')).default;
        const acceptedApplication = await TaskApplication.findOne({
          taskId: task._id,
          applicantUid: uid,
          status: 'accepted'
        });
        hasAcceptedApplication = !!acceptedApplication;
      } catch (error) {
        logger.warn('Could not check applications for performer status:', error);
      }
    }

    if (!isAssignedPerformer && !hasAcceptedApplication) {
      throw new ForbiddenError('Only the assigned performer can submit completion proof');
    }

    // Verify that completion proof exists
    if (!task.completionProof || task.completionProof.length === 0) {
      throw new BadRequestError('Please upload at least one proof image before submitting');
    }

    // Update task to review status
    const updatedTask = await Task.findByIdAndUpdate(
      taskId,
      {
        status: 'review',
        completionStatus: 'pending_approval',
        completionNotes: notes,
        updatedAt: new Date()
      },
      { new: true, runValidators: true }
    ).lean();

    if (!updatedTask) {
      throw new NotFoundError('Task not found');
    }

    logger.info(`Completion proof submitted for task ${taskId} by user ${uid}`);
    TaskService.invalidateTaskCache(taskId);
    return updatedTask as unknown as ITask;
  }

  /**
   * Request changes on a task in review status
   * Only the task requester (poster) can request changes
   */
  static async requestChanges(
    taskId: string,
    profileId: mongoose.Types.ObjectId,
    message: string
  ): Promise<ITask> {
    if (!message || !message.trim()) {
      throw new BadRequestError('Change request message is required');
    }

    const task = await Task.findById(taskId);
    if (!task) {
      throw new NotFoundError('Task not found');
    }

    // Only requester (poster) can request changes
    const isRequester = task.requesterId.equals(profileId);
    if (!isRequester) {
      throw new ForbiddenError('Only the task requester can request changes');
    }

    // Marketplace: only while pending approval (review).
    // Book Now: from completed within 1 hour of completion (or legacy review).
    const bookNow = isBookNowTaskForCompletion(task);
    if (bookNow) {
      assertBookNowRaiseIssueAllowed(task);
    } else if (task.status !== 'review') {
      throw new BadRequestError('Can only request changes when task is in review status');
    }

    // Move to in_progress + revision_requested so performer can resubmit but cannot withdraw.
    const updatedTask = await Task.findByIdAndUpdate(
      taskId,
      {
        $push: {
          feedback: {
            message: message.trim(),
            createdById: profileId,
            createdAt: new Date(),
          }
        },
        status: 'in_progress',
        completionStatus: 'revision_requested',
        completionRejectedReason: message.trim(),
        completionRejectedAt: new Date(),
        // Clear current completion markers so Work Progress shows Work Started again.
        // Do NOT clear firstCompletedAt — raise-issue window stays anchored to first complete.
        completedAt: null,
        completionApprovedAt: null,
        updatedAt: new Date(),
      },
      { new: true, runValidators: true }
    ).lean();

    if (!updatedTask) {
      throw new NotFoundError('Task not found');
    }

    logger.info(`Change request submitted for task ${taskId} by requester ${profileId.toString()}`);

    if (bookNow) {
      try {
        const holdResult = await PaymentClient.holdBookNowTaskPayouts({
          taskId,
          reason: message.trim(),
        });
        logger.info('[BookNow] Held payouts after change request / raise-issue', {
          taskId,
          success: holdResult.success,
          heldCount: holdResult.heldCount,
          error: holdResult.error,
        });
      } catch (holdError) {
        logger.error('[BookNow] Failed to hold payouts after change request', {
          taskId,
          error: holdError instanceof Error ? holdError.message : String(holdError),
        });
      }
    }

    // Send notification to assignee about the change request
    if (task.assigneeId || task.assigneeUid) {
      try {
        const Profile = mongoose.connection.collection("profiles");
        const requesterProfile = await Profile.findOne({ _id: profileId });
        const assigneeProfile = task.assigneeId
          ? await Profile.findOne({ _id: task.assigneeId })
          : null;

        if (assigneeProfile?.email && requesterProfile?.name) {
          EmailServiceClient.sendChangesRequested(assigneeProfile.email, {
            assigneeName: assigneeProfile.name || assigneeProfile.fullName || "There",
            requesterName: requesterProfile.name || requesterProfile.fullName || "Task Poster",
            taskTitle: task.title,
            message,
            taskUrl: `${config.WEB_APP_URL}/tasks/${taskId}/track`,
            userId: assigneeProfile.uid,
          }).catch((err: Error) =>
            logger.error("Error sending changes_requested email", {
              taskId,
              error: err instanceof Error ? err.message : "Unknown error",
            })
          );
        }

        await notifyHelperRevisionRequested({
          taskId,
          taskTitle: task.title,
          message,
          assigneeId: task.assigneeId,
          assigneeUid: task.assigneeUid,
          posterProfileId: profileId,
        });
      } catch (error) {
        logger.error("Error notifying assignee about change request", {
          taskId,
          error: error instanceof Error ? error.message : "Unknown error",
        });
      }
    }

    TaskService.invalidateTaskCache(taskId);
    return updatedTask as unknown as ITask;
  }

  static async createAdditionalQuoteRequest(
    taskId: string,
    performerProfileId: mongoose.Types.ObjectId,
    payload: {
      amount: number;
      reason: string;
      proofImages?: string[];
      // TEMP DISABLED: selfie/work-photo specific fields (kept optional for backward compatibility).
      selfieImage?: string;
      workImage?: string;
    }
  ): Promise<ITask> {
    const task = await Task.findById(taskId);
    if (!task) throw new NotFoundError("Task not found");

    const isPerformer = task.assigneeId?.equals(performerProfileId) || false;
    if (!isPerformer) {
      throw new ForbiddenError("Only assigned performer can request additional payment");
    }
    if (!["assigned", "started", "in_progress"].includes(String(task.status || ""))) {
      throw new BadRequestError("Additional payment request is only allowed before review stage");
    }

    const amount = Number(payload?.amount || 0);
    const reason = String(payload?.reason || "").trim();
    const normalizedProofImages = Array.isArray(payload?.proofImages)
      ? payload.proofImages.map((img) => String(img || "").trim()).filter(Boolean)
      : [];
    // TEMP DISABLED: selfie/work-photo specific parsing.
    // const selfieImage = String(payload?.selfieImage || "").trim();
    // const workImage = String(payload?.workImage || "").trim();

    if (!Number.isFinite(amount) || amount <= 0) {
      throw new BadRequestError("Valid additional amount is required");
    }
    if (reason.length < 10) {
      throw new BadRequestError("Reason must be at least 10 characters");
    }
    if (normalizedProofImages.length < 1) {
      throw new BadRequestError("At least one proof image is required");
    }

    const pending = getPendingAdditionalQuoteRequest(task);
    if (pending) {
      throw new BadRequestError("A pending additional payment request already exists");
    }

    const requestId = `aqr_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const requests = Array.isArray((task as any).additionalQuoteRequests)
      ? ([...(task as any).additionalQuoteRequests] as any[])
      : [];

    requests.push({
      requestId,
      amount,
      reason,
      proofImages: normalizedProofImages,
      // TEMP DISABLED: selfie/work-photo specific persistence.
      // selfieImage,
      // workImage,
      status: "pending",
      createdAt: new Date(),
    });

    const updated = await Task.findByIdAndUpdate(
      taskId,
      {
        additionalQuoteRequests: requests,
        activeAdditionalQuoteRequestId: requestId,
        updatedAt: new Date(),
      },
      { new: true, runValidators: true }
    ).lean();

    if (!updated) throw new NotFoundError("Task not found");
    TaskService.invalidateTaskCache(taskId);
    return updated as unknown as ITask;
  }

  static async getAdditionalQuoteRequests(
    taskId: string,
    profileId: mongoose.Types.ObjectId
  ): Promise<any[]> {
    const task = await Task.findById(taskId).lean();
    if (!task) throw new NotFoundError("Task not found");

    const isPerformer = task.assigneeId?.toString() === profileId.toString();
    const isRequester = task.requesterId?.toString() === profileId.toString();
    if (!isPerformer && !isRequester) {
      throw new ForbiddenError("Not authorized to view additional payment requests");
    }

    return Array.isArray((task as any).additionalQuoteRequests)
      ? ((task as any).additionalQuoteRequests as any[])
      : [];
  }

  static async getActiveAdditionalQuoteRequest(
    taskId: string,
    profileId: mongoose.Types.ObjectId
  ): Promise<any | null> {
    const requests = await TaskService.getAdditionalQuoteRequests(taskId, profileId);
    return requests.find((r) => r?.status === "pending") || null;
  }

  static async decideAdditionalQuoteRequest(
    taskId: string,
    requestId: string,
    requesterProfileId: mongoose.Types.ObjectId,
    decision: "accepted" | "rejected",
    decisionReason?: string
  ): Promise<ITask> {
    const task = await Task.findById(taskId);
    if (!task) throw new NotFoundError("Task not found");
    if (!task.requesterId.equals(requesterProfileId)) {
      throw new ForbiddenError("Only task requester can decide additional payment request");
    }

    const requests = Array.isArray((task as any).additionalQuoteRequests)
      ? ([...(task as any).additionalQuoteRequests] as any[])
      : [];
    const index = requests.findIndex((r) => String(r?.requestId) === String(requestId));
    if (index < 0) throw new NotFoundError("Additional payment request not found");
    if (requests[index]?.status !== "pending") {
      throw new BadRequestError("Only pending request can be decided");
    }

    requests[index] = {
      ...requests[index],
      status: decision,
      decidedAt: new Date(),
      decidedById: requesterProfileId,
      decisionReason: decision === "rejected" ? String(decisionReason || "").trim() : undefined,
    };

    const updated = await Task.findByIdAndUpdate(
      taskId,
      {
        additionalQuoteRequests: requests,
        activeAdditionalQuoteRequestId: null,
        updatedAt: new Date(),
      },
      { new: true, runValidators: true }
    ).lean();

    if (!updated) throw new NotFoundError("Task not found");
    TaskService.invalidateTaskCache(taskId);
    return updated as unknown as ITask;
  }

  static async withdrawAdditionalQuoteRequest(
    taskId: string,
    requestId: string,
    performerProfileId: mongoose.Types.ObjectId
  ): Promise<ITask> {
    const task = await Task.findById(taskId);
    if (!task) throw new NotFoundError("Task not found");

    const isPerformer = task.assigneeId?.equals(performerProfileId) || false;
    if (!isPerformer) {
      throw new ForbiddenError("Only assigned performer can withdraw additional payment request");
    }

    const requests = Array.isArray((task as any).additionalQuoteRequests)
      ? ([...(task as any).additionalQuoteRequests] as any[])
      : [];
    const index = requests.findIndex((r) => String(r?.requestId) === String(requestId));
    if (index < 0) throw new NotFoundError("Additional payment request not found");
    if (requests[index]?.status !== "pending") {
      throw new BadRequestError("Only pending request can be withdrawn");
    }

    requests[index] = {
      ...requests[index],
      status: "withdrawn",
      decidedAt: new Date(),
      decidedById: performerProfileId,
      decisionReason: "Withdrawn by performer",
    };

    const updated = await Task.findByIdAndUpdate(
      taskId,
      {
        additionalQuoteRequests: requests,
        activeAdditionalQuoteRequestId: null,
        updatedAt: new Date(),
      },
      { new: true, runValidators: true }
    ).lean();

    if (!updated) throw new NotFoundError("Task not found");
    TaskService.invalidateTaskCache(taskId);
    return updated as unknown as ITask;
  }

  static async markExecutionArrived(
    taskId: string,
    performerProfileId: mongoose.Types.ObjectId,
    performerUid: string
  ): Promise<ITask> {
    const task = await Task.findById(taskId);
    if (!task) {
      const qcOrder = await findQcOrderById(taskId);
      if (qcOrder) {
        const isPerformer =
          (qcOrder.assigneeId && String(qcOrder.assigneeId) === String(performerProfileId)) ||
          (qcOrder.partnerId && String(qcOrder.partnerId) === String(performerProfileId)) ||
          (qcOrder.assignedTo?.profileId && String(qcOrder.assignedTo.profileId) === String(performerProfileId));

        if (!isPerformer) {
          throw new ForbiddenError("Only assigned performer can mark arrival");
        }

        const wasAlreadyArrived =
          String(qcOrder.executionPhase || '').toLowerCase() === 'arrived' ||
          Boolean(qcOrder.arrivedAt);
        const now = new Date();
        await updateQcOrderById(qcOrder._id, {
          executionPhase: "arrived",
          arrivedAt: now,
          updatedAt: now,
        });
        const updated = await findQcOrderById(qcOrder._id);
        const updatedTask = normalizeQcOrderToTask(updated) as unknown as ITask;
        emitTaskExecutionProgress(String(qcOrder._id), updatedTask);
        if (!wasAlreadyArrived) {
          notifyCustomerOfHelperArrival(
            updatedTask as unknown as { requesterId?: unknown; requesterUid?: unknown; title?: unknown },
            String(qcOrder._id),
            performerUid,
          );
        }
        return updatedTask;
      }
      throw new NotFoundError("Task not found");
    }

    const workTask = await RecurringVisitService.resolvePerformingWorkTaskOrSelf(task);
    const effectiveTaskId = String(workTask._id);

    const isPerformer = workTask.assigneeId?.equals(performerProfileId) || false;
    if (!isPerformer) {
      throw new ForbiddenError("Only assigned performer can mark arrival");
    }

    if (workTask.status !== "assigned") {
      throw new BadRequestError("Task must be in assigned state to mark arrival");
    }

    if (workTask.executionPhase !== "on_the_way") {
      throw new BadRequestError("Helper journey must be started (on the way) to mark arrival");
    }

    const updated = await Task.findByIdAndUpdate(
      effectiveTaskId,
      {
        executionPhase: "arrived",
        arrivedAt: new Date(),
        updatedAt: new Date(),
      },
      { new: true, runValidators: true }
    ).lean();

    if (!updated) throw new NotFoundError("Task not found");
    TaskService.invalidateTaskCache(effectiveTaskId);
    if (effectiveTaskId !== taskId) {
      TaskService.invalidateTaskCache(taskId);
    }
    emitTaskExecutionProgress(effectiveTaskId, updated);
    notifyCustomerOfHelperArrival(
      updated as unknown as { requesterId?: unknown; requesterUid?: unknown; title?: unknown },
      effectiveTaskId,
      performerUid,
    );
    return updated as unknown as ITask;
  }

  static async getStartOtpForPoster(
    taskId: string,
    posterProfileId: mongoose.Types.ObjectId
  ): Promise<{ otp: string | null; executionPhase: string | null }> {
    const task = await Task.findById(taskId);
    if (!task) throw new NotFoundError("Task not found");

    const workTask = await RecurringVisitService.resolvePerformingWorkTaskOrSelf(task);

    const isRequester = workTask.requesterId.equals(posterProfileId);
    if (!isRequester) {
      throw new ForbiddenError("Only the task requester can view the start OTP");
    }

    const startOtp = workTask.startOtp;
    return {
      otp: startOtp?.codePlain || null,
      executionPhase: workTask.executionPhase || null,
    };
  }
}
