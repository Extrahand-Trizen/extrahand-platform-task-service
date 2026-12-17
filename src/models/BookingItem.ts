import mongoose, { Schema, Document, Model, Types } from 'mongoose';
import { RescheduleHistoryEntrySchema, type IRescheduleHistoryEntry } from './rescheduleHistory';
import type { BookingRefundFollowUpStatus } from './BookingOrder';

export interface IBookingItem extends Document {
  orderId: string;
  checkoutLineIndex?: number;
  /** Optional when checkout uses mobile app catalog (skuSnapshot only). */
  skuId?: Types.ObjectId;
  variantId?: Types.ObjectId;
  addonIds: Types.ObjectId[];
  quantity: number;
  unitPrice: number;
  lineTotal: number;
  taskId?: Types.ObjectId;
  status?: 'active' | 'cancelled';
  cancelledAt?: Date;
  cancellationReason?: string;
  refundFollowUpStatus?: BookingRefundFollowUpStatus;
  refundFollowUpAdminUpdatedAt?: Date;
  refundFollowUpError?: string;
  skuSnapshot?: {
    name: string;
    slug: string;
    categorySlug?: string;
  };
  serviceFlowType?: 'standard' | 'consultation_project';
  bookingKind?: 'standard' | 'consultation' | 'project';
  serviceType?: string;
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
  scheduledDate?: Date;
  scheduledTimeStart?: string;
  scheduledTimeEnd?: string;
  timeSlot?: 'morning' | 'midday' | 'afternoon' | 'evening';
  durationMinutes?: number;
  packageGroupId?: string;
  packageVisitNumber?: number;
  packageVisitCount?: number;
  packageAllowedWeekdays?: number[];
  packageSchedulingPlanId?: 'weekdays_only' | 'all_days';
  packageTermsAcceptance?: {
    accepted: boolean;
    version: string;
    acceptedAt: Date;
    terms: string[];
  };
  packageScheduleStatus?: 'pending' | 'scheduled' | 'completed';
  packageMinimumGapDays?: number;
  packageAdvanceBookingWindowDays?: number;
  packageReschedulingCutoffHours?: number;
  packageExpiresAt?: Date;
  packageSamePartnerPreference?: boolean;
  rescheduleCount?: number;
  lastRescheduledAt?: Date;
  rescheduleHistory?: IRescheduleHistoryEntry[];
  createdAt: Date;
  updatedAt: Date;
}

const BookingItemSchema = new Schema<IBookingItem>(
  {
    orderId: { type: String, required: true, index: true },
    checkoutLineIndex: { type: Number, min: 0 },
    skuId: { type: Schema.Types.ObjectId, ref: 'ServiceSku' },
    variantId: { type: Schema.Types.ObjectId, ref: 'ServiceVariant' },
    addonIds: [{ type: Schema.Types.ObjectId, ref: 'ServiceAddon' }],
    quantity: { type: Number, default: 1, min: 1 },
    unitPrice: { type: Number, required: true, min: 0 },
    lineTotal: { type: Number, required: true, min: 0 },
    taskId: { type: Schema.Types.ObjectId, ref: 'Task', index: true },
    status: {
      type: String,
      enum: ['active', 'cancelled'],
      default: 'active',
      index: true,
    },
    cancelledAt: Date,
    cancellationReason: String,
    refundFollowUpStatus: {
      type: String,
      enum: ['not_required', 'initiated', 'pending_admin', 'bank_processing', 'refund_credited'],
    },
    refundFollowUpAdminUpdatedAt: Date,
    refundFollowUpError: { type: String, trim: true },
    skuSnapshot: {
      name: String,
      slug: String,
      categorySlug: String,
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
    scheduledDate: Date,
    scheduledTimeStart: String,
    scheduledTimeEnd: String,
    timeSlot: { type: String, enum: ['morning', 'midday', 'afternoon', 'evening'] },
    durationMinutes: { type: Number, min: 1 },
    packageGroupId: { type: String, trim: true, index: true },
    packageVisitNumber: { type: Number, min: 1, max: 20 },
    packageVisitCount: { type: Number, min: 2, max: 20 },
    packageAllowedWeekdays: [{ type: Number, min: 0, max: 6 }],
    packageSchedulingPlanId: { type: String, enum: ['weekdays_only', 'all_days'] },
    packageTermsAcceptance: {
      accepted: Boolean,
      version: { type: String, trim: true },
      acceptedAt: Date,
      terms: [{ type: String, trim: true }],
    },
    packageScheduleStatus: {
      type: String,
      enum: ['pending', 'scheduled', 'completed'],
      index: true,
    },
    packageMinimumGapDays: { type: Number, min: 0, max: 365 },
    packageAdvanceBookingWindowDays: { type: Number, min: 1, max: 365 },
    packageReschedulingCutoffHours: { type: Number, min: 0, max: 720 },
    packageExpiresAt: Date,
    packageSamePartnerPreference: Boolean,
    rescheduleCount: { type: Number, min: 0, default: 0 },
    lastRescheduledAt: Date,
    rescheduleHistory: { type: [RescheduleHistoryEntrySchema], default: [] },
  },
  { timestamps: true }
);

BookingItemSchema.index(
  { orderId: 1, checkoutLineIndex: 1 },
  {
    unique: true,
    name: 'booking_order_line_unique',
    partialFilterExpression: { checkoutLineIndex: { $type: 'number' } },
  },
);
BookingItemSchema.index(
  { scheduledDate: 1, status: 1, orderId: 1 },
  { name: 'booking_item_schedule_status_order' },
);
BookingItemSchema.index(
  { refundFollowUpStatus: 1, orderId: 1, _id: 1 },
  {
    name: 'booking_item_refund_status_order',
    partialFilterExpression: { refundFollowUpStatus: 'pending_admin' },
  },
);
BookingItemSchema.index(
  { refundFollowUpStatus: 1, updatedAt: -1, _id: -1 },
  {
    name: 'booking_item_refund_status_updated',
    partialFilterExpression: { refundFollowUpStatus: 'pending_admin' },
  },
);

const BookingItem: Model<IBookingItem> =
  mongoose.models.BookingItem || mongoose.model<IBookingItem>('BookingItem', BookingItemSchema);

export default BookingItem;
