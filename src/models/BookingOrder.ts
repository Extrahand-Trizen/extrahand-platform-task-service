import mongoose, { Schema, Document, Model, Types } from 'mongoose';
import { RescheduleHistoryEntrySchema, type IRescheduleHistoryEntry } from './rescheduleHistory';

export type BookingOrderStatus =
  | 'draft'
  | 'awaiting_payment'
  | 'payment_processing'
  | 'paid'
  | 'assigning'
  | 'assigned'
  | 'cancelled'
  | 'refunded';

export type BookingRefundFollowUpStatus =
  | 'not_required'
  | 'initiated'
  | 'pending_admin'
  | 'bank_processing'
  | 'refund_credited';
export type BookingRefundFollowUpAdminStatus = Exclude<
  BookingRefundFollowUpStatus,
  'not_required'
>;

/** Visit scheduling mode for a single BookingOrder (Instant | Scheduled). Not recurring. */
export type BookingFulfillmentType = 'instant' | 'scheduled';

export type BookingServiceRecipient = {
  type: 'self' | 'someone_else';
  name?: string;
  mobile?: string;
};

export interface IBookingAddress {
  label?: string;
  line1: string;
  line2?: string;
  city: string;
  state?: string;
  pinCode?: string;
  coordinates?: [number, number];
}

export interface IBookingOrder extends Document {
  orderId: string;
  checkoutAttemptId?: string;
  checkoutRequestFingerprint?: string;
  customerUid: string;
  customerProfileId: Types.ObjectId;
  status: BookingOrderStatus;
  checkoutReservationExpiresAt?: Date;
  operationsCreated?: boolean;
  operationsCreatedBy?: string;
  address: IBookingAddress;
  /**
   * How this visit starts. Missing on legacy package orders ⇒ treat as `scheduled`.
   * Recurring is a future RecurringPlan — never a fulfillmentType value.
   */
  fulfillmentType?: BookingFulfillmentType;
  scheduledDate?: Date;
  scheduledTimeStart?: string;
  scheduledTimeEnd?: string;
  timeSlot?: 'morning' | 'midday' | 'afternoon' | 'evening';
  subtotal: number;
  addonsTotal: number;
  platformFee: number;
  gst: number;
  total: number;
  paymentEscrowId?: string;
  razorpayOrderId?: string;
  razorpayPaymentId?: string;
  paymentStatus?: string | null;
  escrowStatus?: string | null;
  paidAt?: Date;
  cancelledAt?: Date;
  cancellationReason?: string;
  refundFollowUpStatus?: BookingRefundFollowUpStatus;
  refundFollowUpAdminUpdatedAt?: Date;
  refundFollowUpError?: string;
  /**
   * Snapshot from Hourly Helper cancellation evaluator (idempotency / disputes).
   * Fixed-price Book Now cancel does not use this field.
   */
  cancellationResult?: Record<string, unknown> | null;
  /** Optional coupon snapshot (nullable for historical orders) */
  couponId?: string | null;
  couponCode?: string | null;
  couponDiscount?: number | null;
  totalBeforeCoupon?: number | null;
  totalAfterCoupon?: number | null;
  /** Customer soft-delete — hide from customer booking lists only. */
  isDeletedByCustomer?: boolean;
  deletedByCustomerAt?: Date;
  deletedByCustomerId?: string;
  /** Support/admin soft-delete — hide from all listing views. */
  isDeletedBySupport?: boolean;
  deletedBySupportAt?: Date;
  deletedBySupportId?: string;
  deleteReason?: string;
  /** Serialized cart lines — tasks are created only after payment succeeds. */
  pendingLines?: Record<string, unknown>[];
  bookingNotes?: string;
  /**
   * Soft customer preference for helper gender (Hourly Direct Buy).
   * Values align with Profile.gender: male | female | any.
   */
  preferredHelperGender?: 'any' | 'male' | 'female';
  /** Soft preference for recurring Book Now visits — not a guarantee. */
  preferredPartnerUid?: string;
  serviceRecipient?: BookingServiceRecipient;
  serviceFlowType?: 'standard' | 'consultation_project';
  bookingKind?: 'standard' | 'consultation' | 'project';
  serviceType?: string;
  pricingProfile?: {
    gstExempt?: boolean;
  };
  consultationMeta?: {
    samePartnerPreferred?: boolean;
    consultationFee?: number;
    customerRequirements?: string;
    sourceTaskId?: string;
    sourceQuotationId?: string;
    projectTitle?: string;
    estimateSnapshot?: {
      amount?: number;
      currency?: string;
      durationLabel?: string;
      notes?: string;
      selections?: Record<string, unknown>;
    };
  };
  rescheduleCount?: number;
  lastRescheduledAt?: Date;
  originalScheduledDate?: Date;
  originalScheduledTimeStart?: string;
  originalScheduledTimeEnd?: string;
  rescheduleHistory?: IRescheduleHistoryEntry[];
  createdAt: Date;
  updatedAt: Date;
}

const BookingOrderSchema = new Schema<IBookingOrder>(
  {
    orderId: { type: String, required: true, unique: true, index: true },
    checkoutAttemptId: { type: String, trim: true },
    checkoutRequestFingerprint: { type: String },
    customerUid: { type: String, required: true, index: true },
    customerProfileId: { type: Schema.Types.ObjectId, required: true, index: true },
    status: {
      type: String,
      enum: ['draft', 'awaiting_payment', 'payment_processing', 'paid', 'assigning', 'assigned', 'cancelled', 'refunded'],
      default: 'awaiting_payment',
      index: true,
    },
    checkoutReservationExpiresAt: { type: Date, index: true },
    operationsCreated: { type: Boolean, default: false, index: true },
    operationsCreatedBy: { type: String, trim: true },
    address: {
      label: String,
      line1: { type: String, required: true },
      line2: String,
      city: { type: String, required: true },
      state: String,
      pinCode: String,
      coordinates: [Number],
    },
    fulfillmentType: {
      type: String,
      enum: ['instant', 'scheduled'],
      required: false,
    },
    scheduledDate: Date,
    scheduledTimeStart: String,
    scheduledTimeEnd: String,
    timeSlot: { type: String, enum: ['morning', 'midday', 'afternoon', 'evening'] },
    subtotal: { type: Number, required: true, min: 0 },
    addonsTotal: { type: Number, default: 0, min: 0 },
    platformFee: { type: Number, default: 0, min: 0 },
    gst: { type: Number, default: 0, min: 0 },
    total: { type: Number, required: true, min: 0 },
    paymentEscrowId: String,
    razorpayOrderId: String,
    razorpayPaymentId: { type: String, trim: true },
    paymentStatus: { type: String, trim: true },
    escrowStatus: { type: String, trim: true },
    paidAt: Date,
    cancelledAt: Date,
    cancellationReason: String,
    refundFollowUpStatus: {
      type: String,
      enum: ['not_required', 'initiated', 'pending_admin', 'bank_processing', 'refund_credited'],
    },
    refundFollowUpAdminUpdatedAt: Date,
    refundFollowUpError: { type: String, trim: true },
    cancellationResult: { type: Schema.Types.Mixed, default: undefined },
    couponId: { type: String, default: null },
    couponCode: { type: String, default: null },
    couponDiscount: { type: Number, default: null, min: 0 },
    totalBeforeCoupon: { type: Number, default: null, min: 0 },
    totalAfterCoupon: { type: Number, default: null, min: 0 },
    isDeletedByCustomer: { type: Boolean, default: false, index: true },
    deletedByCustomerAt: Date,
    deletedByCustomerId: { type: String, index: true },
    isDeletedBySupport: { type: Boolean, default: false, index: true },
    deletedBySupportAt: Date,
    deletedBySupportId: { type: String, index: true },
    deleteReason: String,
    pendingLines: { type: [Schema.Types.Mixed], default: undefined },
    bookingNotes: String,
    preferredHelperGender: {
      type: String,
      enum: ['any', 'male', 'female'],
      required: false,
    },
    preferredPartnerUid: { type: String, trim: true, index: true },
    serviceRecipient: {
      type: {
        type: String,
        enum: ['self', 'someone_else'],
        required: false,
      },
      name: { type: String, trim: true },
      mobile: { type: String, trim: true },
    },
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
    pricingProfile: {
      gstExempt: { type: Boolean, default: false },
    },
    consultationMeta: {
      samePartnerPreferred: Boolean,
      consultationFee: Number,
      customerRequirements: String,
      sourceTaskId: String,
      sourceQuotationId: String,
      projectTitle: String,
      estimateSnapshot: {
        amount: Number,
        currency: String,
        durationLabel: String,
        notes: String,
        selections: { type: Schema.Types.Mixed, default: undefined },
      },
    },
    rescheduleCount: { type: Number, default: 0, min: 0 },
    lastRescheduledAt: Date,
    originalScheduledDate: Date,
    originalScheduledTimeStart: String,
    originalScheduledTimeEnd: String,
    rescheduleHistory: { type: [RescheduleHistoryEntrySchema], default: undefined },
  },
  { timestamps: true }
);

BookingOrderSchema.index(
  { customerUid: 1, checkoutAttemptId: 1 },
  {
    unique: true,
    name: 'customer_checkout_attempt_unique',
    partialFilterExpression: { checkoutAttemptId: { $type: 'string' } },
  },
);

BookingOrderSchema.index(
  { fulfillmentType: 1, status: 1, createdAt: -1 },
  { sparse: true, name: 'booking_fulfillment_status_created' },
);
BookingOrderSchema.index(
  { bookingKind: 1, serviceType: 1, status: 1, createdAt: -1 },
  { sparse: true, name: 'booking_kind_service_status_created' },
);
BookingOrderSchema.index(
  { status: 1, scheduledDate: 1 },
  { name: 'booking_status_scheduled_date' },
);
BookingOrderSchema.index(
  { refundFollowUpStatus: 1, updatedAt: -1, _id: -1 },
  {
    name: 'booking_order_refund_status_updated',
    partialFilterExpression: { refundFollowUpStatus: 'pending_admin' },
  },
);

const BookingOrder: Model<IBookingOrder> =
  mongoose.models.BookingOrder || mongoose.model<IBookingOrder>('BookingOrder', BookingOrderSchema);

export default BookingOrder;
