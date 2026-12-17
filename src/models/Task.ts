import mongoose, { Schema, Model, Document } from "mongoose";
import type { BookingServiceRecipient } from './BookingOrder';
import { RescheduleHistoryEntrySchema, type IRescheduleHistoryEntry } from './rescheduleHistory';
import { recurringVisitConfig } from '../config/recurringVisitConfig';

export type ProjectExecutionStatus =
  | 'not_started'
  | 'active'
  | 'completed'
  | 'ended_early';

export type ProjectDayStatus = 'planned' | 'active' | 'completed' | 'skipped';

export interface IProjectExecutionDay {
  dayNumber: number;
  status: ProjectDayStatus;
  startedAt?: Date;
  completedAt?: Date;
  notePreview?: string;
  proofCount?: number;
}

export interface IProjectExecution {
  status: ProjectExecutionStatus;
  totalPlannedDays: number;
  completedDayCount: number;
  activeDayNumber?: number | null;
  quotationId: mongoose.Types.ObjectId;
  plannedStartDate?: Date;
  startedAt?: Date;
  completedAt?: Date;
  days: IProjectExecutionDay[];
}

export interface ITask extends Document {
  title: string;
  description: string;
  serviceIncludes?: string[];
  serviceNotIncludes?: string[];

  category:
    // ── Legacy broad enums (kept for backward-compat) ──────────────────────
    | "cleaning"
    | "repair"
    | "delivery"
    | "assembly"
    | "gardening"
    | "petcare"
    | "packers-movers"
    | "other"
    // ── Canonical category IDs (from categoryTree.ts / CATEGORY_TO_SLUG) ───
    | "electrician"
    | "appliance_repair"
    | "ac_service"
    | "plumbing"
    | "carpentry"
    | "pest_control"
    | "beauty_services"
    | "delivery_logistics"
    | "driving"
    | "painting"
    | "car_wash"
    | "pet_services"
    | "event_services"
    | "professional_services"
    | "care_services"
    | "laundry"
    | "deep_cleaning"
    | "maid"
    | "handyperson"
    | "accounting"
    | "daily_labour";
  categorySlug?: string;
  categoryLabel?: string;
  /** Exact partner profile category ID (matches profiles.partnerProfile.categories[]). */
  partnerCategoryId?: string;
  subcategory?: string;

  // ── Packers & Movers specific fields (only populated when category = 'packers-movers') ──
  packersMoversDetails?: {
    serviceType?: 'intracity' | 'intercity';
    houseType?: string;
    pickupAddress?: string;
    pickupCoordinates?: [number, number];
    dropAddress?: string;
    dropCoordinates?: [number, number];
    liftAtPickup?: boolean;
    liftAtDrop?: boolean;
    pickupFloor?: string;
    dropFloor?: string;
    moveDate?: string;
    moveTimeSlot?: string;
    selectedItems?: string;
    packing?: boolean;
    unpacking?: boolean;
    loadingOnly?: boolean;
    helpers?: number;
    offeredPrice?: number;
  };

  // ── Delivery / Pickup specific fields ──────────────────────────────────────
  groceryPickupDetails?: {
    groceryItems?: string;
    preferredStore?: string;
    shopLocation?: string;
    quantityNotes?: string;
    urgentDelivery?: boolean;
    deliveryAddress?: string;
    deliveryLabel?: string;
    preferences?: string;
    estimatedAmount?: number;
  };

  medicinePickupDetails?: {
    medicines?: string;
    specialInstructions?: string;
    preferredPharmacy?: string;
    pharmacyLocation?: string;
    deliveryAddress?: string;
    deliveryLabel?: string;
    estimatedAmount?: number;
  };

  pickDropDetails?: {
    itemType?: string;
    itemDescription?: string;
    itemWeight?: string;
    packageType?: string;
    packageContents?: string[];
    packageTypeOther?: string;
    packageContentsOther?: string;
    pickupAddress?: string;
    pickupLabel?: string;
    dropAddress?: string;
    receiverName?: string;
    receiverMobile?: string;
    useMyNumber?: boolean;
    specialInstructions?: string;
    estimatedItemValue?: number;
    deliveryBudget?: number;
    packagePhotoUrl?: string;
  };

  budget: {
    amount: number;
    currency: "INR";
    type: "fixed" | "hourly";
  };
  isNegotiable: boolean;

  location?: {
    type: "Point";
    coordinates?: [number, number];
    address?: string;
    city?: string;
    state?: string;
    pinCode?: string;
    country?: string;
    /** Neighborhood / locality captured at post time for helper browse views. */
    taskArea?: string;
  };

  urgency: "low" | "medium" | "high" | "urgent";
  priority: "low" | "normal" | "high";

  status:
    | "open"
    | "assigned"
    | "started"
    | "in_progress"
    | "review"
    | "completed"
    | "cancelled";

  requesterId: mongoose.Types.ObjectId; // ObjectId reference to Profile
  // ❌ Removed requesterName - API Gateway will enrich with Profile data
  /** Firebase uid of poster when denormalized on the task document. */
  requesterUid?: string;

  assigneeId?: mongoose.Types.ObjectId | null; // ObjectId reference to Profile
  /** Firebase UID of the assigned helper — required for tasker My Work lookup */
  /** Firebase uid of assigned helper when denormalized on the task document. */
  assigneeUid?: string | null;
  /** Helper UIDs that personally rejected this marketplace task. */
  rejectedByHelperUids?: string[];
  /** Personalized detail response; never persisted. */
  rejectedByCurrentHelper?: boolean;
  /**
   * Canonical denormalized helper display name, stored at assignment time.
   * Prefer this field for customer-facing "Professional assigned" UI.
   */
  assignedHelperName?: string | null;
  /** @deprecated Prefer assignedHelperName — kept for older readers/writers. */
  assignedToName?: string | null;
  /** @deprecated Prefer assignedHelperName — kept for older readers/writers. */
  assigneeName?: string | null;
  assignedAt?: Date;
  /** _id of the synthetic accepted TaskApplication created by ops assignment */
  acceptedApplicationId?: mongoose.Types.ObjectId | null;

  estimatedDuration?: number;
  actualDuration?: number;

  scheduledDate?: Date;
  scheduledTimeStart?: string;
  scheduledTimeEnd?: string;
  rescheduleCount?: number;
  lastRescheduledAt?: Date;
  originalScheduledDate?: Date;
  originalScheduledTimeStart?: string;
  originalScheduledTimeEnd?: string;
  rescheduleHistory?: IRescheduleHistoryEntry[];
  dateOption?: "flexible" | "on-date" | "before-date";
  timeSlot?: "morning" | "midday" | "afternoon" | "evening";
  flexibility: "strict" | "flexible" | "anytime";
  timeFlexibilityValue?: "exact" | "1h" | "3h";

  recurring?: {
    enabled: boolean;
    frequency: "daily" | "weekly" | "custom";
    startDate?: Date;
    endDate?: Date;
    requireApproval?: boolean;
    minCommitment?: number;
  };

  /** v2 recurring visit plan (Post & Choose recurring with __recur_meta tag). */
  recurringPlan?: {
    planVersion?: number;
    status?: "draft" | "active" | "paused" | "ended";
    taskerProfileId?: mongoose.Types.ObjectId;
    taskerUid?: string;
    acceptedApplicationId?: mongoose.Types.ObjectId;
    pattern?: string;
    selectedWeekdays?: number[];
    endType?: "until_cancelled" | "end_on_date";
    endDate?: Date;
    visitTime?: string;
    expectedDurationMinutes?: number;
    budgetPerVisit?: number;
    lastMaterializedDate?: Date;
    materializedBufferSize?: number;
    nextVisitIndex?: number;
    completedVisitCount?: number;
    consecutiveUnpaidCount?: number;
    nextVisitDate?: Date;
    pendingPaymentVisitId?: string;
    /** embedded = legacy schedule[]; collection = RecurringVisit documents */
    visitStorage?: 'embedded' | 'collection';
    pausedAt?: Date;
    pausedReason?: string;
    endedAt?: Date;
    lastPaymentSyncAt?: Date;
  };

  activeVisitId?: string;
  parentTaskId?: mongoose.Types.ObjectId;
  recurringVisitId?: string;
  recurringParentPlan?: boolean;
  serviceFlowType?: 'standard' | 'consultation_project';
  bookingKind?: 'standard' | 'consultation' | 'project';
  serviceType?: string;
  projectExecution?: IProjectExecution;
  consultationState?: {
    currentStage?:
      | 'consultation_booked'
      | 'assessment_submitted'
      | 'quotation_sent'
      | 'quotation_accepted'
      | 'quotation_rejected'
      | 'project_created';
    sourceTaskId?: mongoose.Types.ObjectId;
    currentQuotationId?: mongoose.Types.ObjectId;
    latestAssessmentId?: mongoose.Types.ObjectId;
    projectTaskId?: mongoose.Types.ObjectId;
    projectBookingOrderId?: string;
    samePartnerPreferred?: boolean;
    consultationFee?: number;
    estimateSnapshot?: {
      amount?: number;
      currency?: string;
      durationLabel?: string;
      notes?: string;
      selections?: Record<string, unknown>;
    };
    customerRequirements?: string;
    lastUpdatedAt?: Date;
  };

  schedule?: Array<{
    visitId?: string;
    visitIndex?: number;
    date: Date;
    scheduledTimeStart?: string;
    scheduledTimeEnd?: string;
    expectedDurationMinutes?: number;
    status: string;
    paymentStatus?: string;
    escrowId?: string;
    paymentDeadline?: Date;
    paidAt?: Date;
    amount?: number;
    assigneeId?: mongoose.Types.ObjectId | null;
    assigneeUid?: string | null;
    childTaskId?: mongoose.Types.ObjectId | null;
    skippedAt?: Date;
    skippedBy?: string;
    skipReason?: string;
    paymentReminderSentAt?: Date;
    createdAt?: Date;
    updatedAt?: Date;
  }>;

  requirements?: string[];
  images?: string[];
  tags?: string[];

  views: number;
  isFeatured: boolean;
  expiresAt?: Date;

  completionProof?: Array<{
    url: string;
    filename?: string;
    uploadedAt?: Date;
    uploadedBy?: string;
  }>;
  completionStatus?:
    | "pending_approval"
    | "approved"
    | "rejected"
    | "revision_requested";
  completionNotes?: string;
  completionRejectedReason?: string;
  completionApprovedAt?: Date;
  completionRejectedAt?: Date;

  feedback?: Array<{
    message: string;
    createdById: mongoose.Types.ObjectId;
    createdAt: Date;
  }>;

  /**
   * Journey sub-phase while task.status is still `assigned`.
   * The on-the-way phase starts when the helper requests the start OTP and live GPS tracking.
   */
  executionPhase?: 'assigned' | 'on_the_way' | 'arrived';
  executionPhaseUpdatedAt?: Date;
  journeyStarted?: {
    at: Date;
    location?: { lat: number; lng: number } | null;
  };
  onTheWayAt?: Date;
  arrivedAt?: Date;

  startOtp?: {
    codeHash: string;
    /** Short-lived plaintext for poster Work Progress display only; never returned on public getTask. */
    codePlain?: string;
    requestedAt: Date;
    verifiedAt?: Date;
    attempts: number;
    resendCount: number;
    requestedById: mongoose.Types.ObjectId;
  };

  additionalQuoteRequests?: Array<{
    requestId: string;
    amount: number;
    reason: string;
    proofImages?: string[];
    // TEMP DISABLED: selfie/work-photo specific fields retained only for backward compatibility.
    selfieImage?: string;
    workImage?: string;
    status: "pending" | "accepted" | "rejected" | "withdrawn";
    createdAt: Date;
    decidedAt?: Date;
    decidedById?: mongoose.Types.ObjectId;
    decisionReason?: string;
  }>;
  activeAdditionalQuoteRequestId?: string | null;

  /** Poster changed fixed (non-negotiable) budget from Edit Work — at most one such change server-side. */
  posterBudgetEditedViaFormOnce?: boolean;

  // ── Global Budget Revision (Phase 1) ────────────────────────────────────────
  /** How many times the poster has revised the listed budget. Capped by MAX_REVISION_ROUNDS. Default = 0. */
  currentRevisionRound: number;
  /** High-level negotiation state for the task. Separate from task lifecycle status. */
  negotiationStatus: "open" | "revised" | "closed";
  /** Append-only audit trail of poster listed-budget revisions (negotiable flow). */
  budgetRevisions?: Array<{
    round: number;
    previousAmount: number;
    newAmount: number;
    revisedAt: Date;
    revisedById: mongoose.Types.ObjectId;
    notifiedBidderCount: number;
  }>;

  startedAt?: Date;
  inProgressAt?: Date;
  reviewAt?: Date;
  completionSubmittedAt?: Date;
  completedAt?: Date;
  /**
   * First time this task reached completed (Book Now raise-issue clock).
   * Not cleared on revision reopen so the 1h window does not reset on re-complete.
   */
  firstCompletedAt?: Date;
  cancelledAt?: Date;
  cancelledById?: mongoose.Types.ObjectId; // ObjectId reference to Profile
  cancellationReason?: string;
  cancellationRefundStatus?:
    | 'not_required'
    | 'initiated'
    | 'pending_admin'
    | 'bank_processing'
    | 'refund_credited';
  refundFollowUpAdminUpdatedAt?: Date;
  cancellationRefundId?: string;
  assignmentAttempts?: Array<{
    attempt: number;
    partnerId?: mongoose.Types.ObjectId | string;
    partnerUid?: string;
    partnerName?: string;
    assignedAt: Date;
    status: 'assigned' | 'cancelled' | 'started' | 'in_progress' | 'completed';
    cancelledAt?: Date;
    cancellationReason?: string;
    journeyStartedAt?: Date;
    arrivedAt?: Date;
    startedAt?: Date;
    completedAt?: Date;
  }>;

  /**
   * Customer soft-delete: hides from customer lists only.
   * Does not change lifecycle status. Financial records remain.
   */
  isDeletedByCustomer?: boolean;
  deletedByCustomerAt?: Date;
  deletedByCustomerId?: string;

  /**
   * Support/admin soft-delete: hide from customer/helper normal lists.
   * Finance/support keep access via admin APIs and direct IDs.
   */
  isDeletedBySupport?: boolean;
  deletedBySupportAt?: Date;
  deletedBySupportId?: string;
  deleteReason?: string;

  /**
   * WhatsApp / notification governance (digest caps, schedule versioning, etc.).
   */
  /** marketplace = bid flow; book_now = paid upfront, ops assigns helper */
  bookingSource?: 'marketplace' | 'book_now';
  operationsCreated?: boolean;
  operationsDispatchStartedAt?: Date;
  operationsDispatchStoppedAt?: Date;
  operationsDispatchPreferredUids?: string[];
  operationsDispatchOtherUids?: string[];
  operationsPaymentStatus?: 'pending' | 'paid';
  isTeamPosted?: boolean;
  bookingOrderId?: string;
  bookingItemId?: string;
  bookingQuantity?: number;
  assignmentStatus?: 'pending' | 'assigned' | 'failed';
  assignmentOffer?: {
    stage: 'preferred' | 'area_rule' | 'all' | 'closed';
    recipientUids: string[];
    notifiedPartnerUids: string[];
    rejectedPartnerUids: string[];
    notifiedAt: Date;
    expiresAt?: Date | null;
  };
  dispatchProgress?: {
    currentStage: 'preferred' | 'area_rule' | 'all' | 'assigned' | 'closed';
    startedAt: Date;
    acceptanceWindowMinutes?: number;
    stages: Array<{
      stage: 'preferred' | 'area_rule' | 'all';
      status: 'pending' | 'in_progress' | 'completed' | 'skipped';
      eligibleCount: number;
      notifiedCount: number;
      acceptedCount: number;
      rejectedCount: number;
      timedOutCount: number;
      startedAt?: Date;
      expiresAt?: Date;
      completedAt?: Date;
    }>;
    assignedPartnerName?: string;
    assignedPartnerUid?: string;
    assignedAt?: Date;
    supportEscalation: {
      status: 'pending' | 'escalated' | 'stopped';
      dueAt: Date;
      escalatedAt?: Date;
    };
  };
  /**
   * Soft customer preference for helper gender (Hourly Direct Buy).
   * Copied from BookingOrder; used by BookNowAutoAssignService ranking only.
   */
  preferredHelperGender?: 'any' | 'male' | 'female';
  serviceRecipient?: BookingServiceRecipient;

  /** Partner who accepted this Book Now lead */
  partnerId?: mongoose.Types.ObjectId | null;
  partnerUid?: string | null;
  partnerAcceptedAt?: Date;

  /** Confirmation of assignment by the assigned partner */
  confirmed?: boolean;
  confirmedAt?: Date | null;
  confirmed_at?: Date | null;

  /** Auto-assignment dispatch evaluation logs for Book Now tasks */
  dispatchLogs?: Array<{
    area: string;
    isJobArea?: boolean;
    distanceKm: number;
    matchedCategoryCount: number;
    eligibleCount: number;
    notifiedCount: number;
    acceptedCount?: number;
    rejectedCount?: number;
    timedOutCount?: number;
    assignedCount?: number;
    candidates: Array<{
      partnerId?: string;
      partnerUid?: string;
      name: string;
      status: 'eligible' | 'ineligible' | 'assigned' | 'notified' | 'timed_out' | 'declined';
      responseStatus?: 'pending' | 'accepted' | 'rejected' | 'timed_out' | 'closed';
      reasons?: string[];
      details?: string;
      shiftTiming?: string;
      distanceKm?: number | null;
      notifiedAt?: Date | string | null;
      respondedAt?: Date | string | null;
      dispatchStage?: 'preferred' | 'area_rule' | 'all';
    }>;
  }>;

  notificationGovernance?: {
    /** Bumped when scheduled date/time changes — invalidates old start-soon idempotency keys. */
    scheduleVersion?: string;
    /** Last time poster opened the applicants list for this work. */
    applicantsViewedAt?: Date;
    offerDigest?: {
      pendingSinceLastDigest?: number;
      lastDigestAt?: Date;
      digestsToday?: number;
      digestDayKey?: string;
      firstOfferWaSent?: boolean;
    };
  };

  createdAt: Date;
  updatedAt: Date;
}

const TaskSchema = new Schema<ITask>(
  {
    title: { type: String, required: true, trim: true, maxlength: 200 },
    description: { type: String, required: true, trim: true, maxlength: 2000 },
    serviceIncludes: [{ type: String, trim: true }],
    serviceNotIncludes: [{ type: String, trim: true }],

    category: {
      type: String,
      enum: [
        // ── Legacy broad enums (backward-compat) ───────────────────────────
        "cleaning",
        "repair",
        "delivery",
        "assembly",
        "gardening",
        "petcare",
        "packers-movers",
        "other",
        // ── Canonical category IDs (from categoryTree.ts) ──────────────────
        "electrician",
        "appliance_repair",
        "ac_service",
        "plumbing",
        "carpentry",
        "pest_control",
        "beauty_services",
        "delivery_logistics",
        "driving",
        "painting",
        "car_wash",
        "pet_services",
        "event_services",
        "professional_services",
        "care_services",
        "laundry",
        "deep_cleaning",
        "maid",
        "handyperson",
        "accounting",
        "daily_labour",
      ],
      required: true,
      index: true,
    },
    categorySlug: { type: String, index: true },
    categoryLabel: String,
    /** Exact partner profile category ID (matches profiles.partnerProfile.categories[]). */
    partnerCategoryId: { type: String, index: true },
    subcategory: String,

    // ── Packers & Movers specific fields ──────────────────────────────────────
    packersMoversDetails: {
      type: {
        serviceType: { type: String, enum: ['intracity', 'intercity'] },
        houseType: String,
        pickupAddress: String,
        pickupCoordinates: [Number],
        dropAddress: String,
        dropCoordinates: [Number],
        liftAtPickup: { type: Boolean, default: true },
        liftAtDrop: { type: Boolean, default: true },
        pickupFloor: String,
        dropFloor: String,
        moveDate: String,
        moveTimeSlot: String,
        selectedItems: String,
        packing: { type: Boolean, default: false },
        unpacking: { type: Boolean, default: false },
        loadingOnly: { type: Boolean, default: false },
        helpers: { type: Number, default: 2 },
        offeredPrice: Number,
      },
      default: undefined,
    },

    // ── Delivery / Pickup specific fields ──────────────────────────────────────
    groceryPickupDetails: {
      type: {
        groceryItems: String,
        preferredStore: String,
        shopLocation: String,
        quantityNotes: String,
        urgentDelivery: { type: Boolean, default: false },
        deliveryAddress: String,
        deliveryLabel: String,
        preferences: String,
        estimatedAmount: Number,
      },
      default: undefined,
    },

    medicinePickupDetails: {
      type: {
        medicines: String,
        specialInstructions: String,
        preferredPharmacy: String,
        pharmacyLocation: String,
        deliveryAddress: String,
        deliveryLabel: String,
        estimatedAmount: Number,
      },
      default: undefined,
    },

    pickDropDetails: {
      type: {
        itemType: String,
        itemDescription: String,
        itemWeight: String,
        packageType: String,
        packageContents: [String],
        packageTypeOther: String,
        packageContentsOther: String,
        pickupAddress: String,
        pickupLabel: String,
        dropAddress: String,
        receiverName: String,
        receiverMobile: String,
        useMyNumber: { type: Boolean, default: false },
        specialInstructions: String,
        estimatedItemValue: Number,
        deliveryBudget: Number,
        packagePhotoUrl: String,
      },
      default: undefined,
    },

    budget: {
      amount: { type: Number, required: true, min: 0 },
      currency: { type: String, default: "INR" },
      type: { type: String, enum: ["fixed", "hourly"], default: "fixed" },
    },
    isNegotiable: { type: Boolean, default: false },
    posterBudgetEditedViaFormOnce: { type: Boolean, default: false },

    location: {
      type: { type: String, enum: ["Point"], default: "Point" },
      coordinates: [Number],
      address: String,
      city: { type: String, index: true },
      state: String,
      pinCode: String,
      country: { type: String, default: "India" },
      taskArea: { type: String, trim: true },
    },

    urgency: {
      type: String,
      enum: ["low", "medium", "high", "urgent"],
      default: "medium",
      index: true,
    },

    priority: {
      type: String,
      enum: ["low", "normal", "high"],
      default: "normal",
    },

    status: {
      type: String,
      enum: [
        "open",
        "assigned",
        "started",
        "in_progress",
        "review",
        "completed",
        "cancelled",
      ],
      default: "open",
      index: true,
    },

    requesterId: {
      type: Schema.Types.ObjectId,
      ref: "Profile", // Reference for documentation only - populate won't work across services
      required: true,
      index: true,
    },
    // ❌ Removed requesterName - API Gateway will enrich with Profile data

    assigneeId: {
      type: Schema.Types.ObjectId,
      ref: "Profile",
      index: true,
      default: null,
    },
    assigneeUid: { type: String, default: null, index: true },
    rejectedByHelperUids: { type: [String], default: [], select: false },
    /** Stored at assignment time — exact helper name for work progress / history. */
    assignedHelperName: { type: String, default: null },
    assignedToName: { type: String, default: null },
    assigneeName: { type: String, default: null },
    assignedAt: Date,
    acceptedApplicationId: {
      type: Schema.Types.ObjectId,
      ref: "TaskApplication",
      default: null,
    },

    estimatedDuration: Number,
    actualDuration: Number,

    scheduledDate: Date,
    scheduledTimeStart: String,
    scheduledTimeEnd: String,
    rescheduleCount: { type: Number, default: 0, min: 0 },
    lastRescheduledAt: Date,
    originalScheduledDate: Date,
    originalScheduledTimeStart: String,
    originalScheduledTimeEnd: String,
    rescheduleHistory: { type: [RescheduleHistoryEntrySchema], default: undefined },
    dateOption: {
      type: String,
      enum: ["flexible", "on-date", "before-date"],
    },
    timeSlot: {
      type: String,
      enum: ["morning", "midday", "afternoon", "evening"],
    },
    flexibility: {
      type: String,
      enum: ["strict", "flexible", "anytime"],
      default: "flexible",
    },
    timeFlexibilityValue: {
      type: String,
      enum: ["exact", "1h", "3h"],
    },

    recurring: {
      enabled: { type: Boolean, default: false },
      frequency: {
        type: String,
        enum: ["daily", "weekly", "custom"],
        default: "daily",
      },
      startDate: Date,
      endDate: Date,
      requireApproval: { type: Boolean, default: true },
      minCommitment: Number,
    },

    recurringPlan: {
      planVersion: Number,
      status: {
        type: String,
        enum: ["draft", "active", "paused", "ended"],
      },
      taskerProfileId: { type: Schema.Types.ObjectId, ref: "Profile", default: null },
      taskerUid: String,
      acceptedApplicationId: { type: Schema.Types.ObjectId, ref: "TaskApplication", default: null },
      pattern: String,
      selectedWeekdays: [Number],
      endType: { type: String, enum: ["until_cancelled", "end_on_date"] },
      endDate: Date,
      visitTime: String,
      expectedDurationMinutes: Number,
      budgetPerVisit: Number,
      lastMaterializedDate: Date,
      materializedBufferSize: { type: Number, default: 2 },
      /** Total visits for end_on_date plans; unset for until_cancelled. */
      totalPlanned: Number,
      nextVisitIndex: Number,
      completedVisitCount: { type: Number, default: 0 },
      consecutiveUnpaidCount: { type: Number, default: 0 },
      nextVisitDate: Date,
      pendingPaymentVisitId: String,
      visitStorage: { type: String, enum: ['embedded', 'collection'] },
      pausedAt: Date,
      pausedReason: String,
      endedAt: Date,
      lastPaymentSyncAt: Date,
    },

    activeVisitId: String,
    parentTaskId: { type: Schema.Types.ObjectId, ref: "Task", default: null, index: true },
    recurringVisitId: String,
    recurringParentPlan: { type: Boolean, default: false },

    /**
     * @deprecated Visit instance data migrates to RecurringVisit collection.
     * Retained for rollback until: backfill complete, validation clean, collection reads/writes
     * enabled in production, schedulers/payments no longer depend on schedule[], mobile hydrated.
     */
    schedule: {
      type: [
        {
          visitId: String,
          visitIndex: Number,
          date: { type: Date, required: true },
          scheduledTimeStart: String,
          scheduledTimeEnd: String,
          expectedDurationMinutes: Number,
          status: {
            type: String,
            enum: [
              "open",
              "reserved",
              "assigned",
              "completed",
              "cancelled",
              "scheduled",
              "payment_pending",
              "confirmed",
              "in_progress",
              "skipped",
              "skipped_unpaid",
              "cancelled_late",
            ],
            default: "open",
          },
          paymentStatus: {
            type: String,
            enum: ["not_required", "pending", "held", "released", "refunded", "failed"],
            default: "not_required",
          },
          escrowId: String,
          paymentDeadline: Date,
          paidAt: Date,
          amount: Number,
          assigneeId: {
            type: Schema.Types.ObjectId,
            ref: "Profile",
            default: null,
          },
          assigneeUid: { type: String, default: null },
          childTaskId: {
            type: Schema.Types.ObjectId,
            ref: "Task",
            default: null,
          },
          skippedAt: Date,
          skippedBy: String,
          skipReason: String,
          paymentReminderSentAt: Date,
          cancellationChargeAmount: Number,
          rescheduleRequest: {
            requestedBy: { type: String, enum: ['customer', 'tasker'] },
            status: { type: String, enum: ['pending', 'approved', 'rejected'] },
            newDate: Date,
            scheduledTimeStart: String,
            scheduledTimeEnd: String,
            reason: String,
            requestedAt: Date,
            respondedAt: Date,
          },
          cancelRequest: {
            requestedBy: { type: String, enum: ['tasker'] },
            status: { type: String, enum: ['pending', 'approved', 'rejected'] },
            reason: String,
            requestedAt: Date,
            respondedAt: Date,
          },
          createdAt: Date,
          updatedAt: Date,
        },
      ],
      default: [],
    },

    requirements: [String],
    images: [String],
    tags: [String],

    views: { type: Number, default: 0 },
    isFeatured: { type: Boolean, default: false },

    expiresAt: { type: Date, index: true },

    completionProof: [{
      url: { type: String, required: true },
      filename: String,
      uploadedAt: Date,
      uploadedBy: String,
    }],
    completionStatus: {
      type: String,
      enum: ["pending_approval", "approved", "rejected", "revision_requested"],
      index: true,
    },
    completionNotes: String,
    completionRejectedReason: String,
    completionApprovedAt: Date,
    completionRejectedAt: Date,
    feedback: [{
      message: { type: String, required: true },
      createdById: {
        type: Schema.Types.ObjectId,
        ref: "Profile",
        required: true,
      },
      createdAt: { type: Date, default: Date.now },
    }],
    executionPhase: {
      type: String,
      enum: ['assigned', 'on_the_way', 'arrived'],
      index: true,
    },
    executionPhaseUpdatedAt: Date,
    journeyStarted: {
      at: Date,
      location: {
        lat: { type: Number, min: -90, max: 90 },
        lng: { type: Number, min: -180, max: 180 },
      },
    },
    onTheWayAt: Date,
    arrivedAt: Date,
    startOtp: {
      codeHash: String,
      codePlain: String,
      requestedAt: Date,
      verifiedAt: Date,
      attempts: { type: Number, default: 0 },
      resendCount: { type: Number, default: 0 },
      requestedById: {
        type: Schema.Types.ObjectId,
        ref: "Profile",
      },
    },
    additionalQuoteRequests: [{
      requestId: { type: String, required: true },
      amount: { type: Number, required: true, min: 1 },
      reason: { type: String, required: true, trim: true, maxlength: 1000 },
      proofImages: [{ type: String }],
      // TEMP DISABLED: selfie/work-photo specific required fields.
      // selfieImage: { type: String, required: true },
      // workImage: { type: String, required: true },
      selfieImage: { type: String, required: false },
      workImage: { type: String, required: false },
      status: {
        type: String,
        enum: ["pending", "accepted", "rejected", "withdrawn"],
        default: "pending",
      },
      createdAt: { type: Date, default: Date.now },
      decidedAt: Date,
      decidedById: {
        type: Schema.Types.ObjectId,
        ref: "Profile",
      },
      decisionReason: String,
    }],
    activeAdditionalQuoteRequestId: { type: String, default: null },
    serviceFlowType: {
      type: String,
      enum: ['standard', 'consultation_project'],
      default: 'standard',
      index: true,
    },
    bookingKind: {
      type: String,
      enum: ['standard', 'consultation', 'project'],
      default: 'standard',
      index: true,
    },
    serviceType: {
      type: String,
      trim: true,
      index: true,
    },
    projectExecution: {
      status: {
        type: String,
        enum: ['not_started', 'active', 'completed', 'ended_early'],
      },
      totalPlannedDays: { type: Number, min: 1, max: 30 },
      completedDayCount: { type: Number, min: 0, default: 0 },
      activeDayNumber: { type: Number, min: 1, max: 30, default: null },
      quotationId: {
        type: Schema.Types.ObjectId,
        ref: 'ServiceQuotation',
      },
      plannedStartDate: Date,
      startedAt: Date,
      completedAt: Date,
      days: [
        {
          dayNumber: { type: Number, required: true, min: 1, max: 30 },
          status: {
            type: String,
            enum: ['planned', 'active', 'completed', 'skipped'],
            required: true,
          },
          startedAt: Date,
          completedAt: Date,
          notePreview: { type: String, maxlength: 120 },
          proofCount: { type: Number, min: 0, default: 0 },
        },
      ],
    },
    consultationState: {
      currentStage: {
        type: String,
        enum: [
          'consultation_booked',
          'assessment_submitted',
          'quotation_sent',
          'quotation_accepted',
          'quotation_rejected',
          'project_created',
        ],
      },
      sourceTaskId: {
        type: Schema.Types.ObjectId,
        ref: 'Task',
      },
      currentQuotationId: {
        type: Schema.Types.ObjectId,
        ref: 'ServiceQuotation',
      },
      latestAssessmentId: {
        type: Schema.Types.ObjectId,
        ref: 'ConsultationAssessment',
      },
      projectTaskId: {
        type: Schema.Types.ObjectId,
        ref: 'Task',
      },
      projectBookingOrderId: String,
      samePartnerPreferred: Boolean,
      consultationFee: Number,
      estimateSnapshot: {
        amount: Number,
        currency: String,
        durationLabel: String,
        notes: String,
        selections: { type: Schema.Types.Mixed, default: undefined },
      },
      customerRequirements: String,
      lastUpdatedAt: Date,
    },

    // ── Global Budget Revision (Phase 1) ────────────────────────────────────
    currentRevisionRound: { type: Number, default: 0, min: 0, max: 1 },
    negotiationStatus: {
      type: String,
      enum: ["open", "revised", "closed"],
      default: "open",
      index: true,
    },
    budgetRevisions: {
      type: [
        {
          round: { type: Number, required: true, min: 1 },
          previousAmount: { type: Number, required: true, min: 0 },
          newAmount: { type: Number, required: true, min: 0 },
          revisedAt: { type: Date, default: Date.now },
          revisedById: {
            type: Schema.Types.ObjectId,
            ref: "Profile",
            required: true,
          },
          notifiedBidderCount: { type: Number, default: 0, min: 0 },
        },
      ],
      default: [],
    },

    startedAt: Date,
    inProgressAt: Date,
    reviewAt: Date,
    completionSubmittedAt: Date,
    completedAt: Date,
    /** Set once on first completion; never cleared on raise-issue reopen. */
    firstCompletedAt: Date,
    cancelledAt: Date,
    cancelledById: {
      type: Schema.Types.ObjectId,
      ref: "Profile",
      index: true,
    },
    cancellationReason: String,
    cancellationRefundStatus: {
      type: String,
      enum: ['not_required', 'initiated', 'pending_admin', 'bank_processing', 'refund_credited'],
    },
    refundFollowUpAdminUpdatedAt: Date,
    cancellationRefundId: String,
    assignmentAttempts: {
      type: [
        {
          attempt: { type: Number, required: true, min: 1 },
          partnerId: { type: Schema.Types.ObjectId, ref: "Profile" },
          partnerUid: String,
          partnerName: String,
          assignedAt: { type: Date, required: true },
          status: {
            type: String,
            enum: ["assigned", "cancelled", "started", "in_progress", "completed"],
            required: true,
          },
          cancelledAt: Date,
          cancellationReason: String,
          journeyStartedAt: Date,
          arrivedAt: Date,
          startedAt: Date,
          completedAt: Date,
        },
      ],
      default: [],
    },

    isDeletedByCustomer: { type: Boolean, default: false, index: true },
    deletedByCustomerAt: Date,
    deletedByCustomerId: { type: String, index: true },
    isDeletedBySupport: { type: Boolean, default: false, index: true },
    deletedBySupportAt: Date,
    deletedBySupportId: String,
    deleteReason: String,

    bookingSource: {
      type: String,
      enum: ['marketplace', 'book_now'],
      default: 'marketplace',
      index: true,
    },
    operationsCreated: { type: Boolean, default: undefined, index: true },
    operationsDispatchStartedAt: { type: Date, default: undefined },
    operationsDispatchStoppedAt: { type: Date, default: undefined },
    operationsDispatchPreferredUids: { type: [String], default: undefined },
    operationsDispatchOtherUids: { type: [String], default: undefined },
    operationsPaymentStatus: {
      type: String,
      enum: ['pending', 'paid'],
      default: undefined,
    },
    isTeamPosted: { type: Boolean, default: undefined, index: true },
    bookingOrderId: { type: String, index: true },
    bookingItemId: String,
    bookingQuantity: { type: Number, min: 1 },
    preferredHelperGender: {
      type: String,
      enum: ['any', 'male', 'female'],
      required: false,
    },
    serviceRecipient: {
      type: {
        type: String,
        enum: ['self', 'someone_else'],
        required: true,
        default: 'self',
      },
      name: { type: String, trim: true },
      mobile: { type: String, trim: true },
    },
    assignmentStatus: {
      type: String,
      enum: ['pending', 'assigned', 'failed'],
    },
    assignmentOffer: {
      stage: {
        type: String,
        enum: ['preferred', 'area_rule', 'all', 'closed'],
      },
      recipientUids: { type: [String], default: [] },
      notifiedPartnerUids: { type: [String], default: [] },
      rejectedPartnerUids: { type: [String], default: [] },
      notifiedAt: Date,
      expiresAt: Date,
    },
    dispatchProgress: {
      currentStage: {
        type: String,
        enum: ['preferred', 'area_rule', 'all', 'assigned', 'closed'],
      },
      startedAt: Date,
      acceptanceWindowMinutes: Number,
      stages: {
        type: [
          {
            stage: { type: String, enum: ['preferred', 'area_rule', 'all'] },
            status: {
              type: String,
              enum: ['pending', 'in_progress', 'completed', 'skipped'],
              default: 'pending',
            },
            eligibleCount: { type: Number, default: 0 },
            notifiedCount: { type: Number, default: 0 },
            acceptedCount: { type: Number, default: 0 },
            rejectedCount: { type: Number, default: 0 },
            timedOutCount: { type: Number, default: 0 },
            startedAt: Date,
            expiresAt: Date,
            completedAt: Date,
          },
        ],
        default: [],
      },
      assignedPartnerName: String,
      assignedPartnerUid: String,
      assignedAt: Date,
      supportEscalation: {
        status: {
          type: String,
          enum: ['pending', 'escalated', 'stopped'],
          default: 'pending',
        },
        dueAt: Date,
        escalatedAt: Date,
      },
    },

    partnerId: {
      type: Schema.Types.ObjectId,
      ref: 'Profile',
      default: null,
      index: true,
    },
    partnerUid: { type: String, default: null, index: true },
    partnerAcceptedAt: Date,

    /** Confirmation status of partner assignment */
    confirmed: { type: Boolean, default: false, index: true },
    confirmedAt: { type: Date, default: null },

    /** Auto-assignment dispatch logs */
    dispatchLogs: {
      type: [
        {
          area: String,
          isJobArea: Boolean,
          distanceKm: Number,
          matchedCategoryCount: Number,
          eligibleCount: Number,
          notifiedCount: Number,
          acceptedCount: Number,
          rejectedCount: Number,
          timedOutCount: Number,
          assignedCount: Number,
          candidates: [
            {
              partnerId: String,
              partnerUid: String,
              name: String,
              status: {
                type: String,
                enum: ['eligible', 'ineligible', 'assigned', 'notified', 'timed_out', 'declined'],
              },
              responseStatus: {
                type: String,
                enum: ['pending', 'accepted', 'rejected', 'timed_out', 'closed'],
              },
              reasons: [String],
              details: String,
              shiftTiming: String,
              distanceKm: Number,
              notifiedAt: Date,
              respondedAt: Date,
              dispatchStage: {
                type: String,
                enum: ['preferred', 'area_rule', 'all'],
              },
            },
          ],
        },
      ],
      default: undefined,
    },

    notificationGovernance: {
      scheduleVersion: String,
      applicantsViewedAt: Date,
      offerDigest: {
        pendingSinceLastDigest: { type: Number, default: 0 },
        lastDigestAt: Date,
        digestsToday: { type: Number, default: 0 },
        digestDayKey: String,
        firstOfferWaSent: { type: Boolean, default: false },
      },
    },
  },
  { timestamps: true }
);

// Indexes
TaskSchema.index({ "location.coordinates": "2dsphere" });
TaskSchema.index({ category: 1, status: 1 });
TaskSchema.index({ requesterId: 1, status: 1 });
TaskSchema.index({ assigneeId: 1, status: 1 }); // ✅ Updated from assigneeUid
TaskSchema.index({ expiresAt: 1, status: 1 });
TaskSchema.index({ "schedule.date": 1, status: 1 });
// List queries: filter by category+status (or status) then sort by date or price
TaskSchema.index({ category: 1, status: 1, createdAt: -1 });
TaskSchema.index({ category: 1, status: 1, "budget.amount": 1 });
TaskSchema.index({ status: 1, createdAt: -1 });
TaskSchema.index({ status: 1, scheduledDate: 1 });
TaskSchema.index(
  { assigneeUid: 1, status: 1, scheduledDate: 1 },
  { name: "assignee_status_scheduled_date" },
);
// Global revision: poster's revisable open tasks
TaskSchema.index({ requesterId: 1, status: 1, currentRevisionRound: 1 }, { name: "requester_status_revision" });
TaskSchema.index({ bookingSource: 1, status: 1 });
TaskSchema.index({ bookingSource: 1, status: 1, 'assignmentOffer.expiresAt': 1 });
TaskSchema.index({ partnerId: 1, status: 1 });
TaskSchema.index({ partnerUid: 1, status: 1 });
TaskSchema.index({ partnerId: 1, bookingSource: 1, status: 1 });
TaskSchema.index({ bookingOrderId: 1 });
TaskSchema.index(
  { bookingItemId: 1 },
  {
    unique: true,
    name: 'book_now_task_booking_item_unique',
    partialFilterExpression: { bookingItemId: { $type: 'string' } },
  },
);
TaskSchema.index({ serviceFlowType: 1, bookingKind: 1, status: 1 });
TaskSchema.index({ serviceType: 1, bookingKind: 1, status: 1 });
TaskSchema.index(
  { status: 1, cancellationRefundStatus: 1, updatedAt: -1, _id: -1 },
  {
    name: "cancelled_refund_follow_up_updated",
    partialFilterExpression: {
      status: "cancelled",
      cancellationRefundStatus: "pending_admin",
    },
  },
);
TaskSchema.index(
  { status: 1, cancellationRefundStatus: 1, requesterId: 1 },
  {
    name: "cancelled_refund_follow_up_requester",
    partialFilterExpression: {
      status: "cancelled",
      cancellationRefundStatus: "pending_admin",
    },
  },
);
TaskSchema.index({ 'consultationState.projectTaskId': 1 });
TaskSchema.index({ 'consultationState.projectBookingOrderId': 1 });
TaskSchema.index({ 'consultationState.sourceTaskId': 1 });
TaskSchema.index(
  { parentTaskId: 1, status: 1, recurringVisitId: 1 },
  { name: 'recurring_child_visit_lookup' },
);
// Legacy embedded plans only: deleted-child recovery on GET /tasks/:id misses.
TaskSchema.index(
  { 'schedule.childTaskId': 1 },
  {
    name: 'legacy_schedule_child_lookup',
    partialFilterExpression: { 'schedule.childTaskId': { $type: 'objectId' } },
  },
);
// Recurring scheduler: active plan scan with deterministic _id paging.
TaskSchema.index(
  { 'recurringPlan.status': 1, 'recurring.enabled': 1, _id: 1 },
  { name: 'recurring_active_plan_scan' },
);

/**
 * Collection-backed recurring plans keep visits in RecurringVisit; task.schedule is only an
 * in-memory working set there. Never persist it back to the deprecated embedded array.
 */
TaskSchema.pre('save', function (next) {
  const doc = this as unknown as Document & {
    recurringPlan?: { visitStorage?: string };
    schedule?: unknown[];
  };
  if (
    doc.recurringPlan?.visitStorage !== 'collection' ||
    recurringVisitConfig.dualWrite ||
    !Array.isArray(doc.schedule) ||
    doc.schedule.length === 0 ||
    !doc.isModified('schedule')
  ) {
    return next();
  }
  doc.$locals.recurringVisitWorkingSet = [...doc.schedule];
  doc.schedule = [];
  next();
});

TaskSchema.post('save', function (doc: Document & { schedule?: unknown[] }) {
  const working = doc.$locals?.recurringVisitWorkingSet as unknown[] | undefined;
  if (!working) return;
  delete doc.$locals.recurringVisitWorkingSet;
  doc.schedule = working;
  doc.unmarkModified('schedule');
});

const Task: Model<ITask> =
  mongoose.models.Task || mongoose.model<ITask>("Task", TaskSchema);

export default Task;
