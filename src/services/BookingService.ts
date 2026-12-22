// import crypto from 'crypto';
import mongoose from 'mongoose';
import Task, { type ITask } from '../models/Task';
import BookingOrder, {
  type BookingRefundFollowUpAdminStatus,
  type BookingRefundFollowUpStatus,
} from '../models/BookingOrder';
import { buildOriginalScheduleFields, buildRescheduleHistoryEntry } from '../models/rescheduleHistory';
import BookingItem, { type IBookingItem } from '../models/BookingItem';
import ServiceQuotation from '../models/ServiceQuotation';
import ServiceCategory from '../models/ServiceCategory';
import BookNowHubSection from '../models/BookNowHubSection';
import { CatalogService } from './CatalogService';
import { PaymentClient } from './PaymentClient';
import { computeBookingTotals, computeLinePrice } from '../utils/bookingPricing';
import {
  normalizeBookNowTaskCategory,
  resolveBookNowCategoryLabel,
  resolveBookNowTaskCategory,
  resolveParentCategory,
  resolvePartnerCategoryId,
} from '../utils/bookNowClientCatalog';
import {
  BadRequestError,
  NotFoundError,
  ForbiddenError,
  ConflictError,
  ServiceUnavailableError,
} from '../errors/AppError';
import logger from '../config/logger';
import {
  assertBookNowSlotAvailable,
  deriveBookNowTimeSlot,
  getOccupiedBookNowSlots,
  getPartnerCapacityForSlots,
  normalizeBookNowSlotLabel,
  type BookNowTimeBucket,
} from '../utils/bookNowSlotAvailability';
import {
  assertPerItemScheduleFieldsComplete,
  collectCategoryBookNowSlotChecks,
  isCompleteResolvedBookNowSchedule,
  resolveBookNowLineDurationMinutes,
  resolveBookNowLineSchedule,
  scheduleFieldsFromResolved,
  usesPerItemBookNowScheduling,
  type BookNowScheduleInput,
  type ResolvedBookNowLineSchedule,
} from '../utils/bookNowScheduleResolution';
import { applyTaskAreaToLocation } from '../utils/resolveTaskArea';
import { formatPaymentCancellationError } from '../utils/paymentCancellationError';
import { isBookNowScopeDescription } from '../utils/isBookNowScopeDescription';
import { buildBookNowCatalogTaskDescription } from '../utils/operationsBookingTaskDescription';
import { schedulePostCreateNotifications } from './taskPostCreateNotifications';
import { BookNowAutoAssignService } from './BookNowAutoAssignService';
import { HourlyHelperAvailabilityService } from './HourlyHelperAvailabilityService';
import { HourlyHelperLocationAvailabilityService } from './HourlyHelperLocationAvailabilityService';
import { buildHourlyServiceAreaCandidates } from '../utils/hourlyHelperServiceArea';
import {
  getHourlyHelperSkuDisplayName,
  HOURLY_HELPER_CATEGORY_SLUG,
  HOURLY_HELPER_COMING_SOON_CODE,
} from '../constants/hourlyBooking';
import {
  assertHourlyInstantOperatingHours,
  assertHourlyScheduledSlotWithinOperatingHours,
  assertHourlySingleVisitCheckout,
  isHourlyCatalogLineInput,
  isHourlyResolvedLine,
  parseBookingFulfillmentType,
} from '../utils/hourlyBookingGuards';
import {
  assertBookNowFixedPriceMinimumCheckout,
  isLineExemptFromMinimum,
  resolveEffectiveCategoryMinimum,
  type CategoryMinimumConfig,
} from '../utils/bookNowFixedPriceMinimum';
import { BookNowAvailabilityService } from './BookNowAvailabilityService';
import { abandonUnpaidBookingOrder } from './bookingAbandonUnpaid';
import { cancelHourlyBooking } from './cancellation/cancellationOrchestrator';
import { evaluateProjectCancellation } from './cancellation/projectCancellationPolicy';
import {
  applyBookingFlowDefaults,
  buildConsultationTaskState,
  isConsultationBookingKind,
  resolveBookingFlowDefaults,
  type BookingKind,
  type ConsultationBookingMeta,
  type ServiceFlowType,
} from '../utils/consultationBooking';
import { resolveBookNowServiceFlowConfig } from '../utils/bookNowServiceFlowConfig';
import {
  buildConsultationProjectPlan,
  buildConsultationTaskProjectTransitionPatch,
} from '../utils/consultationProject';
import {
  hasSingleActiveBookingItem,
  isHourlyBookingFromHints,
  resolveTaskStartForCancellationPolicy,
} from './cancellation/cancellationContext';
import { resolveCancellationRefundStatus } from '../utils/cancellationRefundStatus';
import { config } from '../config/env';
import {
  DAILY_LABOUR_ACTIVE,
  DAILY_LABOUR_CATEGORY,
  DAILY_LABOUR_OPTIONS,
} from '../constants/dailyLabour';
import type { BookingFulfillmentType, BookingServiceRecipient } from '../models/BookingOrder';
import {
  isHelperAssignedOnTask,
  type HourlyCancellationOrchestratorResult,
} from './cancellation/cancellationTypes';
import { notifyPartnerOnTaskCancelledByCustomer } from './taskCancellationPartnerNotify';
import {
  evaluateBookingLineReschedulePolicy,
  resolveReschedulePartnerState,
  resolveScheduledAt,
  type ReschedulePartnerState,
} from '../utils/reschedulePolicy';
import { ProfileUtils } from '../utils/ProfileUtils';
import { LocationPricingService } from './LocationPricingService';
import { allocatePackageVisitPrice, locationAdjustedUnitPrice } from '../utils/skuPricing';
import { NOTIFICATION_EVENT_KEYS } from '../constants/notifications';
import { NotificationClient } from './NotificationClient';
import { InAppNotificationClient } from '../clients/InAppNotificationClient';
import { MainAdminNotificationClient } from '../clients/MainAdminNotificationClient';
import {
  isRescheduleSlotTimeAllowed,
  resolveRescheduleEndTime,
} from '../utils/rescheduleSchedule';
import {
  buildHourlyScheduleCapacity,
  isHourlySlotAllowedBySettings,
} from '../utils/hourlySlotPolicy';

const BOOK_NOW_CHECKOUT_RESERVATION_MS = 5 * 60 * 1000;

function extractCancellationRefundAmount(result: unknown): string | undefined {
  if (!result || typeof result !== 'object') return undefined;
  const refund = (result as { refund?: unknown }).refund;
  if (!refund || typeof refund !== 'object') return undefined;
  const amount = (refund as { amount?: unknown }).amount;
  return typeof amount === 'string' || typeof amount === 'number'
    ? String(amount)
    : undefined;
}

function extractCancellationRefundId(result: unknown): string | undefined {
  if (!result || typeof result !== 'object') return undefined;
  const refund = (result as { refund?: unknown }).refund;
  if (!refund || typeof refund !== 'object') return undefined;
  const refundRecord = refund as { amount?: unknown; refundAmount?: unknown; refundId?: unknown };
  const amount = refundRecord.refundAmount ?? refundRecord.amount;
  if (amount != null && Number.isFinite(Number(amount)) && Number(amount) <= 0) {
    return undefined;
  }
  const refundId = String(refundRecord.refundId || '').trim();
  return refundId || undefined;
}

export type BookingAddress = {
  label?: string;
  line1: string;
  line2?: string;
  area?: string;
  city: string;
  state?: string;
  pinCode?: string;
  coordinates?: [number, number];
};

/** Neighbourhood/area for partner matching — not the saved-address nickname (Home/Work). */
function resolveBookingAreaForCapacity(address: {
  label?: string | null;
  line2?: string | null;
  line1?: string | null;
}): string | undefined {
  const line2 = String(address.line2 || '').trim();
  if (line2) return line2;
  const label = String(address.label || '').trim();
  if (label && !/^(home|work|other|office|default)$/i.test(label)) return label;
  return undefined;
}

function resolveHourlyBookingAreaForCapacity(address: BookingAddress): string | undefined {
  const area = String(address.area || '').trim();
  return area || resolveBookingAreaForCapacity(address);
}

/**
 * Hourly Helper is bookable only when an eligible helper works in the
 * customer's exact named area. Returns the eligible helper uids.
 */
async function assertHourlyHelperAvailableForAddress(
  address: BookingAddress,
  allowNoEligibleHelpers = false,
): Promise<string[]> {
  const resolvedArea = resolveHourlyBookingAreaForCapacity(address);
  const isEnabled = await HourlyHelperLocationAvailabilityService.isHourlyHelperEnabledForAddress({
    areaName: resolvedArea || address.area,
    cityName: address.city,
    address: address.line1,
  });
  if (!isEnabled) {
    logger.info('Hourly Helper booking rejected: location availability is disabled or unconfigured', {
      area: resolvedArea || address.area,
      city: address.city,
    });
    throw new BadRequestError(
      'Hourly Helper is coming soon in your area. Please choose another service location.',
      HOURLY_HELPER_COMING_SOON_CODE,
    );
  }

  const candidates = buildHourlyServiceAreaCandidates({
    area: address.area,
    city: address.city,
    state: address.state,
    address: address.line1,
  });
  const helpers = await HourlyHelperAvailabilityService.findEligibleHelpers(candidates);
  if (helpers.length === 0 && !allowNoEligibleHelpers) {
    logger.info('Hourly Helper booking rejected: no eligible helper in exact area', {
      candidates,
      city: address.city,
      pinCode: address.pinCode,
    });
    throw new BadRequestError(
      'Hourly Helper is coming soon in your area. Please choose another service location.',
      HOURLY_HELPER_COMING_SOON_CODE,
    );
  }
  return helpers.map((helper) => helper.uid);
}

async function assertBookNowLocationAvailable(
  address: BookingAddress,
  catalogIds: string[] = [],
): Promise<void> {
  const availabilities = await Promise.all(
    [...new Set(catalogIds.filter(Boolean))].map((catalogId) =>
      BookNowAvailabilityService.getAvailabilityForAddress(address, catalogId),
    ),
  );
  const availability =
    availabilities.find((result) => !result.isEnabled) ||
    (availabilities.length === 0
      ? await BookNowAvailabilityService.getAvailabilityForAddress(address)
      : undefined);
  if (availability && !availability.isEnabled) {
    throw new BadRequestError(
      availability.message ||
        'Book Now services are not available at this location. Please choose another service location.',
      'BOOK_NOW_LOCATION_UNAVAILABLE',
    );
  }
}

export type PackageTermsAcceptanceInput = {
  accepted: true;
  version: string;
  acceptedAt: string;
  terms: string[];
};

function getExpectedMaintenancePackageTerms(config: {
  validityDays?: number;
  reschedulingCutoffHours?: number;
  cancellationPolicyText?: string;
  expiryPolicyText?: string;
}, version: string): string[] {
  const isLegacyVersion = version === 'maintenance-package-terms-v1';
  const validityDays = Math.max(1, Number(config.validityDays || (isLegacyVersion ? 1 : 30)));
  const cutoffHours = isLegacyVersion
    ? Number(config.reschedulingCutoffHours || 0)
    : Number(config.reschedulingCutoffHours ?? 24);
  const cancellationPolicy = config.cancellationPolicyText?.trim();
  const expiryPolicy = config.expiryPolicyText?.trim();

  return [
    `Cancellation: ${[
      isLegacyVersion
        ? 'You may cancel the entire package only before Visit 1 begins.'
        : 'Cancel the full package only before Visit 1 begins.',
      isLegacyVersion
        ? 'After any visit is completed, the package cannot be cancelled.'
        : 'Once any visit is completed, the package cannot be cancelled.',
      'Individual visits cannot be cancelled.',
      cancellationPolicy ? `Cancellation charges/refunds: ${cancellationPolicy}` : '',
    ]
      .filter(Boolean)
      .join(' ')}`,
    `Rescheduling: ${[
      isLegacyVersion
        ? cutoffHours > 0
          ? `Upcoming, incomplete visits may be rescheduled at least ${cutoffHours} hours before the appointment.`
          : 'Upcoming, incomplete visits may be rescheduled according to the package rescheduling policy.'
        : cutoffHours > 0
          ? `Reschedule upcoming visits at least ${cutoffHours} hours before the appointment.`
          : 'Reschedule upcoming visits according to the package policy.',
      isLegacyVersion
        ? 'Other visits are not affected. Completed visits cannot be rescheduled.'
        : 'Other visits are unchanged. Completed visits cannot be rescheduled.',
    ].join(' ')}`,
    `Validity and expiry: ${[
      `The package is valid for ${validityDays} days from purchase.`,
      'Unused visits expire when the validity period ends.',
      expiryPolicy ? `Expiry policy: ${expiryPolicy}` : '',
    ]
      .filter(Boolean)
      .join(' ')}`,
    ...(isLegacyVersion
      ? [
          'Partner availability: If a partner becomes unavailable, we will try to assign another eligible partner.',
          'Package completion: The package is automatically completed after all visits are completed.',
        ]
      : ['Package completion: The package completes automatically when all visits are completed.']),
  ];
}

export type BookingLineInput = {
  skuSlug?: string;
  categorySlug?: string;
  catalogId?: string;
  packageId?: string;
  variantSlug?: string;
  addonSlugs?: string[];
  quantity?: number;
  bathroomCount?: number;
  fridgeDoorType?: string;
  sofaTierId?: string;
  acVariantId?: string;
  applianceVariantId?: string;
  /** Catalog SKU _id the app priced this line from; used to apply location pricing. */
  catalogSkuId?: string;
  /** From mobile app package catalog — preferred over MongoDB SKU lookup */
  name?: string;
  unitPrice?: number;
  lineTotal?: number;
  taskDescription?: string;
  serviceIncludes?: string[];
  serviceNotIncludes?: string[];
  images?: string[];
  scheduledDate?: string;
  scheduledTimeStart?: string;
  scheduledTimeEnd?: string;
  timeSlot?: BookNowTimeBucket;
  durationMinutes?: number;
  serviceFlowType?: ServiceFlowType;
  bookingKind?: BookingKind;
  serviceType?: string;
  consultationMeta?: ConsultationBookingMeta;
  packageGroupId?: string;
  packageVisitNumber?: number;
  packageVisitCount?: number;
  packageAllowedWeekdays?: number[];
  packageSchedulingPlanId?: 'weekdays_only' | 'all_days';
  packageTermsAcceptance?: PackageTermsAcceptanceInput;
};

const VARIANT_PRICED_LINE_FIELDS = ['bathroomCount', 'fridgeDoorType', 'sofaTierId', 'acVariantId', 'applianceVariantId'] as const;

/** Variant options are priced in the app relative to the package price, so location pricing scales them. */
function isVariantPricedLine(line: BookingLineInput): boolean {
  return VARIANT_PRICED_LINE_FIELDS.some((field) => line[field] != null && line[field] !== '');
}

function isConsultationOrProjectLine(line: BookingLineInput): boolean {
  return Boolean(line.consultationMeta)
    || line.serviceFlowType === 'consultation_project'
    || line.bookingKind === 'consultation'
    || line.bookingKind === 'project';
}

function clientUnitPrice(line: BookingLineInput): number | null {
  const quantity = line.quantity && line.quantity > 0 ? line.quantity : 1;
  if (line.unitPrice != null && Number.isFinite(line.unitPrice)) return Number(line.unitPrice);
  if (line.lineTotal != null && Number.isFinite(line.lineTotal)) return Number(line.lineTotal) / quantity;
  return null;
}

export type BookNowLineLocationQuote = {
  index: number;
  unitPrice: number | null;
  lineTotal: number | null;
  globalUnitPrice: number | null;
  pricingSource: 'global' | 'area' | 'pincode' | 'city' | 'catalog' | 'client';
  locationAdjusted: boolean;
};

type ResolvedLine = {
  skuId?: mongoose.Types.ObjectId;
  variantId?: mongoose.Types.ObjectId;
  addonIds: mongoose.Types.ObjectId[];
  packageSlug: string;
  categorySlug: string;
  categoryLabel: string;
  taskCategory: string;
  partnerCategoryId?: string;
  pricingUnit: 'fixed' | 'hourly';
  quantity: number;
  lineTotal: number;
  durationMinutes: number;
  title: string;
  snapshotName: string;
  taskDescription?: string;
  serviceIncludes?: string[];
  serviceNotIncludes?: string[];
  images?: string[];
  schedule?: ResolvedBookNowLineSchedule;
  serviceFlowType?: ServiceFlowType;
  bookingKind?: BookingKind;
  serviceType?: string;
  consultationMeta?: ConsultationBookingMeta;
  packageGroupId?: string;
  packageVisitNumber?: number;
  packageVisitCount?: number;
  packageAllowedWeekdays?: number[];
  packageSchedulingPlanId?: 'weekdays_only' | 'all_days';
  packageTermsAcceptance?: PackageTermsAcceptanceInput;
  packageScheduleStatus?: 'pending' | 'scheduled' | 'completed';
  packageMinimumGapDays?: number;
  packageAdvanceBookingWindowDays?: number;
  packageReschedulingCutoffHours?: number;
  packageExpiresAt?: Date;
  packageSamePartnerPreference?: boolean;
};

type PendingBookingLine = {
  skuId?: string;
  variantId?: string;
  addonIds: string[];
  packageSlug: string;
  categorySlug: string;
  categoryLabel: string;
  taskCategory: string;
  partnerCategoryId?: string;
  pricingUnit: 'fixed' | 'hourly';
  quantity: number;
  lineTotal: number;
  durationMinutes: number;
  title: string;
  snapshotName: string;
  taskDescription?: string;
  serviceIncludes?: string[];
  serviceNotIncludes?: string[];
  images?: string[];
  scheduledDate?: string;
  scheduledTimeStart?: string;
  scheduledTimeEnd?: string;
  timeSlot?: BookNowTimeBucket;
  serviceFlowType?: ServiceFlowType;
  bookingKind?: BookingKind;
  serviceType?: string;
  consultationMeta?: ConsultationBookingMeta;
  packageGroupId?: string;
  packageVisitNumber?: number;
  packageVisitCount?: number;
  packageAllowedWeekdays?: number[];
  packageSchedulingPlanId?: 'weekdays_only' | 'all_days';
  packageTermsAcceptance?: PackageTermsAcceptanceInput;
  packageScheduleStatus?: 'pending' | 'scheduled' | 'completed';
  packageMinimumGapDays?: number;
  packageAdvanceBookingWindowDays?: number;
  packageReschedulingCutoffHours?: number;
  packageExpiresAt?: string;
  packageSamePartnerPreference?: boolean;
};

const MAX_ONE_TIME_RESCHEDULES = 2;
const CONSULTATION_PROJECT_TAX_RATE = Number(process.env.CONSULTATION_PROJECT_TAX_RATE || '0');
const RESCHEDULE_SLOT_STARTS = [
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
const HOURLY_RESCHEDULE_SLOT_STARTS = [
  '7:00 AM',
  '7:30 AM',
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
];

function partnerStateSeverity(state: ReschedulePartnerState): number {
  switch (state) {
    case 'started':
      return 5;
    case 'arrived':
      return 4;
    case 'on_the_way':
      return 3;
    case 'assigned':
      return 2;
    default:
      return 1;
  }
}

function normalizePreferredHelperGender(
  value: unknown,
): 'any' | 'male' | 'female' | undefined {
  if (value == null || value === '') return undefined;
  const raw = String(value).trim().toLowerCase();
  if (raw === 'any') return 'any';
  if (raw === 'male' || raw === 'man') return 'male';
  if (raw === 'female' || raw === 'woman') return 'female';
  throw new BadRequestError('preferredHelperGender must be any, male, or female');
}

function normalizeServiceRecipient(value: unknown): BookingServiceRecipient | undefined {
  if (value == null) return undefined;
  if (typeof value !== 'object') {
    throw new BadRequestError('serviceRecipient must be an object');
  }
  const input = value as Record<string, unknown>;
  const type = String(input.type || '').trim().toLowerCase();
  if (type === 'self') {
    const name = String(input.name || '').trim();
    const mobile = String(input.mobile || '').replace(/\D/g, '');
    return {
      type: 'self',
      ...(name ? { name } : {}),
      ...(mobile ? { mobile: mobile.slice(-10) } : {}),
    };
  }
  if (type !== 'someone_else') {
    throw new BadRequestError('serviceRecipient.type must be self or someone_else');
  }
  const name = String(input.name || '').trim();
  const mobile = String(input.mobile || '').replace(/\D/g, '');
  if (!name || !/^\d{10}$/.test(mobile)) {
    throw new BadRequestError('Someone else bookings require a full name and valid 10-digit mobile number');
  }
  return { type: 'someone_else', name, mobile };
}

async function resolveServiceRecipient(
  value: unknown,
  customerProfileId: mongoose.Types.ObjectId,
): Promise<BookingServiceRecipient | undefined> {
  const normalized = normalizeServiceRecipient(value);
  if (!normalized || normalized.type === 'someone_else') return normalized;

  const profile = await ProfileUtils.getByProfileId(
    customerProfileId,
    'name firstName lastName displayName phone phoneNumber mobile',
  );
  const name = ProfileUtils.resolveProfileDisplayName(profile) || normalized.name;
  const rawMobile = profile?.phone || profile?.phoneNumber || profile?.mobile || normalized.mobile;
  const mobileDigits = String(rawMobile || '').replace(/\D/g, '');
  const mobile = mobileDigits.length >= 10 ? mobileDigits.slice(-10) : normalized.mobile;

  return {
    type: 'self',
    ...(name ? { name } : {}),
    ...(mobile ? { mobile } : {}),
  };
}

function parseCalendarDate(date: string): Date {
  const trimmed = String(date || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    throw new BadRequestError('scheduledDate must be YYYY-MM-DD');
  }
  return new Date(`${trimmed}T00:00:00.000+05:30`);
}

function parseSlotMinutes(slot: string): number | null {
  const match = String(slot || '').trim().match(/^(\d{1,2}):(\d{2})\s*(AM|PM)$/i);
  if (!match) return null;
  let hours = Number(match[1]);
  const minutes = Number(match[2]);
  const period = match[3].toUpperCase();
  if (period === 'PM' && hours !== 12) hours += 12;
  if (period === 'AM' && hours === 12) hours = 0;
  return hours * 60 + minutes;
}

function minutesToSlot(totalMinutes: number): string {
  const h24 = Math.floor(totalMinutes / 60) % 24;
  const minutes = totalMinutes % 60;
  const period = h24 >= 12 ? 'PM' : 'AM';
  const h12 = h24 % 12 || 12;
  return `${h12}:${minutes.toString().padStart(2, '0')} ${period}`;
}

function defaultSlotEnd(start: string): string {
  const minutes = parseSlotMinutes(start);
  return minutes == null ? '' : minutesToSlot(minutes + 30);
}

function isHourlyBookingItem(item: {
  durationMinutes?: number;
  skuSnapshot?: { categorySlug?: string };
}): boolean {
  return (
    Number(item.durationMinutes || 0) > 0 &&
    String(item.skuSnapshot?.categorySlug || '').trim().toLowerCase() === 'hourly-helper'
  );
}

function resolveStoredBookingDuration(
  items: Array<{ durationMinutes?: number }>,
  fallbackDurations: Array<{ estimatedDuration?: number }> = [],
): number {
  const durations = items
    .map((item) => Number(item.durationMinutes || 0))
    .filter((duration) => Number.isFinite(duration) && duration > 0);
  if (durations.length) return Math.max(...durations);
  const taskDurations = fallbackDurations
    .map((task) => Number(task.estimatedDuration || 0))
    .filter((duration) => Number.isFinite(duration) && duration > 0);
  return taskDurations.length ? Math.max(...taskDurations) : 30;
}

async function assertRescheduleSlotAvailable(
  params: Parameters<typeof assertBookNowSlotAvailable>[0],
): Promise<void> {
  try {
    await assertBookNowSlotAvailable(params);
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    if (error.message === 'SLOT_TOO_SOON') {
      throw new BadRequestError('The selected slot is too soon. Please choose a later slot.');
    }
    if (error.message === 'SLOT_UNAVAILABLE' || error.message === 'ASSIGNED_HELPER_UNAVAILABLE') {
      throw new BadRequestError('The selected slot is no longer available. Please choose another slot.');
    }
    throw error;
  }
}

function formatScheduleDateKey(date?: Date | null): string | null {
  if (!date || Number.isNaN(date.getTime())) return null;
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
}

function roundCurrency(value: number): number {
  return Math.round(value * 100) / 100;
}

function resolveConsultationProjectPaymentTotals(quotation: InstanceType<typeof ServiceQuotation>) {
  const subtotal = Math.max(
    0,
    Number(quotation.subtotal || 0) || Number(quotation.total || 0) || 0,
  );
  const normalizedTaxRate =
    Number.isFinite(CONSULTATION_PROJECT_TAX_RATE) && CONSULTATION_PROJECT_TAX_RATE > 0
      ? CONSULTATION_PROJECT_TAX_RATE
      : 0;
  const gst =
    Number(quotation.gst || 0) > 0
      ? roundCurrency(Number(quotation.gst || 0))
      : roundCurrency(subtotal * normalizedTaxRate);
  return {
    subtotal,
    gst,
    total: roundCurrency(subtotal + gst),
  };
}

function pendingBookNowTaskId(orderId: string): string {
  return `booknow-pending-${orderId}`;
}

function serializePendingLine(line: ResolvedLine): PendingBookingLine {
  const schedule = scheduleFieldsFromResolved(line.schedule);
  return {
    packageSlug: line.packageSlug,
    categorySlug: line.categorySlug,
    categoryLabel: line.categoryLabel,
    taskCategory: line.taskCategory,
    partnerCategoryId: line.partnerCategoryId,
    pricingUnit: line.pricingUnit,
    quantity: line.quantity,
    lineTotal: line.lineTotal,
    durationMinutes: line.durationMinutes,
    title: line.title,
    snapshotName: line.snapshotName,
    taskDescription: line.taskDescription,
    serviceIncludes: line.serviceIncludes,
    serviceNotIncludes: line.serviceNotIncludes,
    images: Array.isArray(line.images) ? line.images.filter(Boolean) : undefined,
    skuId: line.skuId ? String(line.skuId) : undefined,
    variantId: line.variantId ? String(line.variantId) : undefined,
    addonIds: line.addonIds.map((id) => String(id)),
    scheduledDate: schedule?.scheduledDate,
    scheduledTimeStart: schedule?.scheduledTimeStart,
    scheduledTimeEnd: schedule?.scheduledTimeEnd,
    timeSlot: schedule?.timeSlot,
    serviceFlowType: line.serviceFlowType,
    bookingKind: line.bookingKind,
    serviceType: line.serviceType,
    consultationMeta: line.consultationMeta,
    packageGroupId: line.packageGroupId,
    packageVisitNumber: line.packageVisitNumber,
    packageVisitCount: line.packageVisitCount,
    packageAllowedWeekdays: line.packageAllowedWeekdays,
    packageSchedulingPlanId: line.packageSchedulingPlanId,
    packageTermsAcceptance: line.packageTermsAcceptance,
    packageScheduleStatus: line.packageScheduleStatus,
    packageMinimumGapDays: line.packageMinimumGapDays,
    packageAdvanceBookingWindowDays: line.packageAdvanceBookingWindowDays,
    packageReschedulingCutoffHours: line.packageReschedulingCutoffHours,
    packageExpiresAt: line.packageExpiresAt?.toISOString(),
    packageSamePartnerPreference: line.packageSamePartnerPreference,
  };
}

function deserializePendingLine(line: PendingBookingLine): ResolvedLine {
  const schedule = resolveBookNowLineSchedule({
    lineSchedule: {
      scheduledDate: line.scheduledDate,
      scheduledTimeStart: line.scheduledTimeStart,
      scheduledTimeEnd: line.scheduledTimeEnd,
      timeSlot: line.timeSlot,
      durationMinutes: line.durationMinutes,
    },
    catalogDurationMinutes: line.durationMinutes,
  });

  return {
    packageSlug: line.packageSlug,
    categorySlug: line.categorySlug,
    categoryLabel: line.categoryLabel,
    taskCategory: line.taskCategory,
    partnerCategoryId: line.partnerCategoryId,
    pricingUnit: line.pricingUnit,
    quantity: line.quantity,
    lineTotal: line.lineTotal,
    durationMinutes: line.durationMinutes,
    title: line.title,
    snapshotName: line.snapshotName,
    taskDescription: line.taskDescription,
    serviceIncludes: line.serviceIncludes,
    serviceNotIncludes: line.serviceNotIncludes,
    images: Array.isArray(line.images) ? line.images.filter(Boolean) : undefined,
    schedule: schedule ?? undefined,
    serviceFlowType: line.serviceFlowType,
    bookingKind: line.bookingKind,
    serviceType: line.serviceType,
    consultationMeta: line.consultationMeta,
    packageGroupId: line.packageGroupId,
    packageVisitNumber: line.packageVisitNumber,
    packageVisitCount: line.packageVisitCount,
    packageAllowedWeekdays: line.packageAllowedWeekdays,
    packageSchedulingPlanId: line.packageSchedulingPlanId,
    packageTermsAcceptance: line.packageTermsAcceptance,
    packageScheduleStatus: line.packageScheduleStatus,
    packageMinimumGapDays: line.packageMinimumGapDays,
    packageAdvanceBookingWindowDays: line.packageAdvanceBookingWindowDays,
    packageReschedulingCutoffHours: line.packageReschedulingCutoffHours,
    packageExpiresAt: line.packageExpiresAt ? new Date(line.packageExpiresAt) : undefined,
    packageSamePartnerPreference: line.packageSamePartnerPreference,
    skuId: line.skuId && mongoose.Types.ObjectId.isValid(line.skuId)
      ? new mongoose.Types.ObjectId(line.skuId)
      : undefined,
    variantId: line.variantId && mongoose.Types.ObjectId.isValid(line.variantId)
      ? new mongoose.Types.ObjectId(line.variantId)
      : undefined,
    addonIds: (line.addonIds || [])
      .filter((id) => mongoose.Types.ObjectId.isValid(id))
      .map((id) => new mongoose.Types.ObjectId(id)),
  };
}

function bookingItemScheduleFields(line: ResolvedLine) {
  if (!line.schedule) return {};
  return {
    scheduledDate: line.schedule.scheduledDateValue,
    scheduledTimeStart: line.schedule.scheduledTimeStart,
    scheduledTimeEnd: line.schedule.scheduledTimeEnd,
    timeSlot: line.schedule.timeSlot,
    durationMinutes: line.schedule.durationMinutes,
  };
}

function orderScheduleFromLine(line: ResolvedLine | undefined) {
  if (!line?.schedule) {
    return {
      scheduledDate: undefined,
      scheduledTimeStart: undefined,
      scheduledTimeEnd: undefined,
      timeSlot: undefined,
    };
  }

  return {
    scheduledDate: line.schedule.scheduledDateValue,
    scheduledTimeStart: line.schedule.scheduledTimeStart,
    scheduledTimeEnd: line.schedule.scheduledTimeEnd,
    timeSlot: line.schedule.timeSlot,
  };
}

type RefundFollowUpStatusField = 'refundFollowUpStatus' | 'cancellationRefundStatus';

function buildRefundFollowUpStatusFilter(
  field: RefundFollowUpStatusField,
  status?: BookingRefundFollowUpAdminStatus,
): Record<string, unknown> {
  const adminUpdated = { refundFollowUpAdminUpdatedAt: { $exists: true } };

  if (status === 'pending_admin') {
    return {
      $or: [
        { [field]: 'pending_admin' },
        { [field]: 'not_required', ...adminUpdated },
      ],
    };
  }
  if (status) {
    return { [field]: status, ...adminUpdated };
  }

  return {
    $or: [
      { [field]: 'pending_admin' },
      {
        [field]: { $in: ['not_required', 'initiated', 'bank_processing', 'refund_credited'] },
        ...adminUpdated,
      },
    ],
  };
}

function normalizeRefundFollowUpStatus(
  status?: BookingRefundFollowUpStatus,
): BookingRefundFollowUpAdminStatus {
  return !status || status === 'not_required' ? 'pending_admin' : status;
}

export class BookingService {
  static async listPendingRefundFollowUps(params: {
    search?: string;
    postedBy?: 'customer' | 'team_member';
    status?: BookingRefundFollowUpAdminStatus;
    excludedCustomerIds?: string[];
    limit: number;
    offset: number;
  }): Promise<{ rows: Array<Record<string, unknown>>; total: number }> {
    const excludedProfileIds = new Set(params.excludedCustomerIds ?? []);
    const excludedProfileIdentifiers = [...excludedProfileIds];
    const search = params.search?.trim();
    const searchRegex = search
      ? new RegExp(search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i')
      : undefined;
    const phoneSearch =
      Boolean(search && /^[+()\d\s-]+$/.test(search) && search.replace(/\D/g, '').length >= 7);
    const [phoneMatchCustomerIds, pendingItems] = await Promise.all([
      search
        ? ProfileUtils.getProfileIdentifiersByPhoneSearch(search)
        : Promise.resolve([]),
      BookingItem.find(buildRefundFollowUpStatusFilter('refundFollowUpStatus'))
        .select('_id orderId')
        .lean(),
    ]);
    const pendingItemOrderIds = [
      ...new Set(pendingItems.map((item) => item.orderId)),
    ];
    const pendingBookingItemIdStrings = pendingItems.map((item) => String(item._id));
    const phoneMatchProfileObjectIds = phoneMatchCustomerIds.filter((id) =>
      mongoose.isValidObjectId(id),
    );
    const itemConditions: Record<string, unknown>[] = [
      buildRefundFollowUpStatusFilter('refundFollowUpStatus', params.status),
    ];
    const itemFilter: Record<string, unknown> = { $and: itemConditions };
    const [
      tasksWithPendingItems,
      genericFallbackProfileIds,
    ] = params.postedBy
      ? await Promise.all([
          Task.find({
            bookingItemId: { $in: pendingBookingItemIdStrings },
          })
            .select('bookingItemId isTeamPosted requesterId')
            .lean(),
          Task.distinct('requesterId', {
            status: 'cancelled',
            $and: [
              buildRefundFollowUpStatusFilter(
                'cancellationRefundStatus',
                params.status,
              ),
              {
                $or: [
                  { bookingOrderId: { $exists: false } },
                  { bookingOrderId: null },
                  { bookingOrderId: '' },
                ],
              },
              { isTeamPosted: { $exists: false } },
            ],
          }),
        ])
      : [[], []];
    const teamPostedItemIdSet = new Set(
      tasksWithPendingItems
        .filter((task) => task.isTeamPosted === true)
        .map((task) => String(task.bookingItemId)),
    );
    const customerPostedItemIdSet = new Set(
      tasksWithPendingItems
        .filter((task) => task.isTeamPosted === false)
        .map((task) => String(task.bookingItemId)),
    );
    const itemsWithUnspecifiedPoster = tasksWithPendingItems.filter(
      (task) => typeof task.isTeamPosted !== 'boolean',
    );
    const fallbackProfileIds = itemsWithUnspecifiedPoster
      .map((task) => String(task.requesterId || '').trim())
      .filter(Boolean);
    const genericFallbackProfileIdStrings = genericFallbackProfileIds
      .map((id) => String(id || '').trim())
      .filter(Boolean);
    const combinedFallbackProfileIds = Array.from(
      new Set([...fallbackProfileIds, ...genericFallbackProfileIdStrings]),
    );
    const creatorFilter =
      params.postedBy === 'team_member'
        ? {
            $or: [
              { operationsCreated: true },
              { operationsCreatedBy: { $exists: true, $nin: ['', null] } },
              ...(excludedProfileIdentifiers.length > 0
                ? [{ customerUid: { $in: excludedProfileIdentifiers } }]
                : []),
            ],
          }
        : params.postedBy === 'customer'
          ? {
              operationsCreated: { $ne: true },
              operationsCreatedBy: { $in: [null, ''] },
              ...(excludedProfileIdentifiers.length > 0
                ? { customerUid: { $nin: excludedProfileIdentifiers } }
                : {}),
            }
          : {};
    const [existingProfileIds, matchingItemOrderIds] = await Promise.all([
      params.postedBy
        ? ProfileUtils.getExistingProfileIds(combinedFallbackProfileIds)
        : Promise.resolve(new Set<string>()),
      params.postedBy
        ? BookingOrder.distinct('orderId', {
            orderId: { $in: pendingItemOrderIds },
            ...creatorFilter,
          })
        : Promise.resolve(pendingItemOrderIds),
    ]);
    const existingFallbackProfileIds = new Set(
      fallbackProfileIds.filter((id) => existingProfileIds.has(id)),
    );
    const customerFallbackProfileIds = new Set(
      [...existingFallbackProfileIds].filter((id) => !excludedProfileIds.has(id)),
    );
    const fallbackTeamPostedItemIdSet = new Set<string>();
    const fallbackCustomerPostedItemIdSet = new Set<string>();
    for (const task of itemsWithUnspecifiedPoster) {
      const itemId = String(task.bookingItemId || '').trim();
      if (!itemId) continue;
      if (!customerFallbackProfileIds.has(String(task.requesterId || ''))) {
        fallbackTeamPostedItemIdSet.add(itemId);
      } else {
        fallbackCustomerPostedItemIdSet.add(itemId);
      }
    }
    for (const itemId of fallbackTeamPostedItemIdSet) {
      teamPostedItemIdSet.add(itemId);
    }
    for (const itemId of fallbackCustomerPostedItemIdSet) {
      customerPostedItemIdSet.add(itemId);
    }
    const existingGenericFallbackProfileIds = new Set(
      genericFallbackProfileIdStrings.filter((id) => existingProfileIds.has(id)),
    );
    const genericCustomerFallbackProfileIds = new Set(
      [...existingGenericFallbackProfileIds].filter((id) => !excludedProfileIds.has(id)),
    );
    if (params.postedBy) {
      itemFilter.$or =
        params.postedBy === 'team_member'
          ? [
              {
                orderId: { $in: matchingItemOrderIds },
                _id: { $nin: [...customerPostedItemIdSet] },
              },
              { _id: { $in: [...teamPostedItemIdSet] } },
            ]
          : [
              {
                orderId: { $in: matchingItemOrderIds },
                _id: { $nin: [...teamPostedItemIdSet] },
              },
              { _id: { $in: [...customerPostedItemIdSet] } },
            ];
    }
    if (searchRegex) {
      const customerIdentityFilter = phoneSearch
        ? [{ customerUid: { $in: phoneMatchCustomerIds } }]
        : [
            { customerUid: searchRegex },
            ...(phoneMatchCustomerIds.length > 0
              ? [{ customerUid: { $in: phoneMatchCustomerIds } }]
              : []),
          ];
      const customerOrderIds = await BookingOrder.distinct('orderId', {
        orderId: { $in: pendingItemOrderIds },
        $or: customerIdentityFilter,
      });
      itemConditions.push(
        {
          $or: phoneSearch
            ? [{ orderId: { $in: customerOrderIds } }]
            : [
                { orderId: searchRegex },
                { orderId: { $in: customerOrderIds } },
                { 'skuSnapshot.name': searchRegex },
                { 'skuSnapshot.slug': searchRegex },
                { refundFollowUpError: searchRegex },
              ],
        },
      );
    }

    const orderConditions: Record<string, unknown>[] = [
      buildRefundFollowUpStatusFilter('refundFollowUpStatus', params.status),
    ];
    const orderFilter: Record<string, unknown> = {
      ...creatorFilter,
      $and: orderConditions,
      ...(pendingItemOrderIds.length > 0
        ? { orderId: { $nin: pendingItemOrderIds } }
        : {}),
    };
    if (searchRegex) {
      orderConditions.push(
        {
          $or: phoneSearch
            ? [{ customerUid: { $in: phoneMatchCustomerIds } }]
            : [
                { orderId: searchRegex },
                { customerUid: searchRegex },
                ...(phoneMatchCustomerIds.length > 0
                  ? [{ customerUid: { $in: phoneMatchCustomerIds } }]
                  : []),
                { serviceType: searchRegex },
                { refundFollowUpError: searchRegex },
              ],
        },
      );
    }

    const taskConditions: Record<string, unknown>[] = [
      buildRefundFollowUpStatusFilter('cancellationRefundStatus', params.status),
      {
        $or: [
          { bookingOrderId: { $exists: false } },
          { bookingOrderId: null },
          { bookingOrderId: '' },
        ],
      },
    ];
    if (params.postedBy === 'team_member') {
      taskConditions.push({
        $or: [
          { isTeamPosted: true },
          {
            isTeamPosted: { $exists: false },
            requesterId: { $nin: [...genericCustomerFallbackProfileIds] },
          },
        ],
      });
    } else if (params.postedBy === 'customer') {
      taskConditions.push({
        $or: [
          { isTeamPosted: false },
          {
            isTeamPosted: { $exists: false },
            requesterId: { $in: [...genericCustomerFallbackProfileIds] },
          },
        ],
      });
    }
    const taskFilter: Record<string, unknown> = {
      status: 'cancelled',
      $and: taskConditions,
    };
    if (searchRegex) {
      taskConditions.push(
        {
          $or: phoneSearch
            ? [
                { requesterUid: { $in: phoneMatchCustomerIds } },
                {
                  requesterId: {
                    $in: phoneMatchProfileObjectIds.map(
                      (id) => new mongoose.Types.ObjectId(id),
                    ),
                  },
                },
              ]
            : [
                { title: searchRegex },
                { requesterUid: searchRegex },
                ...(phoneMatchCustomerIds.length > 0
                  ? [
                      { requesterUid: { $in: phoneMatchCustomerIds } },
                      {
                        requesterId: {
                          $in: phoneMatchProfileObjectIds.map(
                            (id) => new mongoose.Types.ObjectId(id),
                          ),
                        },
                      },
                    ]
                  : []),
              ],
        },
      );
    }

    const fetchLimit = params.offset + params.limit;
    const [items, itemTotal, orders, orderTotal, genericTasks, taskTotal] = await Promise.all([
      BookingItem.find(itemFilter)
        .sort({ updatedAt: -1, _id: -1 })
        .limit(fetchLimit)
        .lean(),
      BookingItem.countDocuments(itemFilter),
      BookingOrder.find(orderFilter)
        .sort({ updatedAt: -1, _id: -1 })
        .limit(fetchLimit)
        .lean(),
      BookingOrder.countDocuments(orderFilter),
      Task.find(taskFilter)
        .sort({ updatedAt: -1, _id: -1 })
        .limit(fetchLimit)
        .lean(),
      Task.countDocuments(taskFilter),
    ]);

    const itemOrderIds = [...new Set(items.map((item) => item.orderId))];
    const taskIds = items.flatMap((item) => (item.taskId ? [item.taskId] : []));
    const [relatedOrders, itemTasks] = await Promise.all([
      BookingOrder.find({ orderId: { $in: itemOrderIds } })
        .select(
          'orderId customerUid total serviceType bookingKind operationsCreated operationsCreatedBy refundFollowUpError',
        )
        .lean(),
      Task.find({ _id: { $in: taskIds } })
        .select('_id title isTeamPosted requesterId requesterUid')
        .lean(),
    ]);
    const orderById = new Map(relatedOrders.map((order) => [order.orderId, order]));
    const taskById = new Map(itemTasks.map((task) => [String(task._id), task]));

    const rows = [
      ...items.map((item) => {
        const order = orderById.get(item.orderId);
        const taskId = item.taskId ? String(item.taskId) : undefined;
        const task = taskId ? taskById.get(taskId) : undefined;
        const occurredAt = item.cancelledAt || item.updatedAt || item.createdAt;
        const customerProfileId =
          task?.requesterUid || task?.requesterId || order?.customerUid;
        const isTeamPosted =
          typeof task?.isTeamPosted === 'boolean'
            ? task.isTeamPosted
            : Boolean(
                order?.operationsCreated ||
                  order?.operationsCreatedBy ||
                  excludedProfileIds.has(String(customerProfileId || '').trim()),
              );
        return {
          id: String(item._id),
          bookingOrderId: item.orderId,
          bookingItemId: String(item._id),
          taskId,
          taskTitle: task?.title,
          refundFollowUpStatus: normalizeRefundFollowUpStatus(item.refundFollowUpStatus),
          customerUid: order?.customerUid,
          postedBy: isTeamPosted ? 'team_member' : 'customer',
          teamMemberId: order?.operationsCreatedBy,
          serviceName: item.skuSnapshot?.name || item.skuSnapshot?.slug || 'Book Now service',
          serviceAmount: item.lineTotal,
          refundError: item.refundFollowUpError || order?.refundFollowUpError,
          occurredAt: occurredAt?.toISOString(),
          updatedAt: item.updatedAt?.toISOString(),
        };
      }),
      ...orders.map((order) => ({
        id: `order:${order.orderId}`,
        bookingOrderId: order.orderId,
        refundFollowUpStatus: normalizeRefundFollowUpStatus(order.refundFollowUpStatus),
        customerUid: order.customerUid,
        postedBy:
          order.operationsCreated ||
          order.operationsCreatedBy ||
          excludedProfileIds.has(String(order.customerUid || '').trim())
            ? 'team_member'
            : 'customer',
        teamMemberId: order.operationsCreatedBy,
        serviceName: order.serviceType || order.bookingKind || 'Booking',
        serviceAmount: order.total,
        refundError: order.refundFollowUpError,
        occurredAt: order.cancelledAt?.toISOString() || order.updatedAt?.toISOString(),
        updatedAt: order.updatedAt?.toISOString(),
      })),
      ...genericTasks.map((task) => ({
        id: `task:${String(task._id)}`,
        taskId: String(task._id),
        taskTitle: task.title,
        refundFollowUpStatus: normalizeRefundFollowUpStatus(task.cancellationRefundStatus),
        customerUid: task.requesterUid,
        postedBy:
          typeof task.isTeamPosted === 'boolean'
            ? task.isTeamPosted
              ? 'team_member'
              : 'customer'
            : excludedProfileIds.has(String(task.requesterUid || task.requesterId || '').trim())
              ? 'team_member'
              : 'customer',
        serviceName: task.title || 'Cancelled work',
        serviceAmount: task.budget?.amount,
        occurredAt: task.cancelledAt?.toISOString() || task.updatedAt?.toISOString(),
        updatedAt: task.updatedAt?.toISOString(),
      })),
    ];

    rows.sort(
      (left, right) =>
        new Date(String(right.updatedAt || right.occurredAt || 0)).getTime() -
        new Date(String(left.updatedAt || left.occurredAt || 0)).getTime(),
    );

    return {
      rows: rows.slice(params.offset, params.offset + params.limit),
      total: itemTotal + orderTotal + taskTotal,
    };
  }

  static async listCustomerPendingRefundFollowUps(
    customerUid: string,
    profileId?: string,
  ): Promise<Array<Record<string, unknown>>> {
    const customerIdentities = Array.from(
      new Set([customerUid, profileId].map((value) => String(value || '').trim()).filter(Boolean)),
    );
    const profileObjectId =
      profileId && mongoose.isValidObjectId(profileId)
        ? new mongoose.Types.ObjectId(profileId)
        : undefined;
    const orders = await BookingOrder.find({ customerUid: { $in: customerIdentities } })
      .select('orderId customerUid total serviceType bookingKind refundFollowUpStatus refundFollowUpAdminUpdatedAt refundFollowUpError cancelledAt updatedAt createdAt operationsCreated')
      .lean();
    const orderIds = orders.map((order) => order.orderId);
    const [pendingItems, pendingOrders, genericTasks] = await Promise.all([
      orderIds.length > 0
        ? BookingItem.find({
            orderId: { $in: orderIds },
            $or: [
              { refundFollowUpStatus: 'pending_admin' },
              { refundFollowUpAdminUpdatedAt: { $exists: true } },
            ],
          }).lean()
        : Promise.resolve([]),
      BookingOrder.find({
        customerUid: { $in: customerIdentities },
        $or: [
          { refundFollowUpStatus: 'pending_admin' },
          { refundFollowUpAdminUpdatedAt: { $exists: true } },
        ],
      })
        .select('orderId customerUid total serviceType bookingKind refundFollowUpStatus refundFollowUpAdminUpdatedAt refundFollowUpError cancelledAt updatedAt createdAt operationsCreated')
        .lean(),
      Task.find({
        status: 'cancelled',
        $and: [
          {
            $or: [
              { cancellationRefundStatus: 'pending_admin' },
              { refundFollowUpAdminUpdatedAt: { $exists: true } },
            ],
          },
          {
            $or: [
              { requesterUid: { $in: customerIdentities } },
              ...(profileObjectId ? [{ requesterId: profileObjectId }] : []),
            ],
          },
          {
            $or: [
              { bookingOrderId: { $exists: false } },
              { bookingOrderId: null },
              { bookingOrderId: '' },
            ],
          },
        ],
      })
        .select('_id title budget cancellationRefundStatus refundFollowUpAdminUpdatedAt cancelledAt updatedAt createdAt')
        .lean(),
    ]);

    const itemOrderIds = new Set(pendingItems.map((item) => item.orderId));
    const relatedTaskIds = pendingItems
      .map((item) => item.taskId)
      .filter((taskId) => Boolean(taskId));
    const [relatedOrders, itemTasks] = await Promise.all([
      pendingItems.length > 0
        ? BookingOrder.find({ orderId: { $in: Array.from(itemOrderIds) } })
            .select('orderId customerUid serviceType bookingKind refundFollowUpError')
            .lean()
        : Promise.resolve([]),
      relatedTaskIds.length > 0
        ? Task.find({ _id: { $in: relatedTaskIds } }).select('_id title').lean()
        : Promise.resolve([]),
    ]);
    const orderById = new Map(relatedOrders.map((order) => [order.orderId, order]));
    const taskTitleById = new Map(itemTasks.map((task) => [String(task._id), task.title]));

    const rows = [
      ...pendingItems.map((item) => {
        const order = orderById.get(item.orderId);
        const taskId = item.taskId ? String(item.taskId) : undefined;
        return {
          id: String(item._id),
          bookingOrderId: item.orderId,
          bookingItemId: String(item._id),
          taskId,
          taskTitle: taskId ? taskTitleById.get(taskId) : undefined,
          serviceName: item.skuSnapshot?.name || item.skuSnapshot?.slug || 'Book Now service',
          occurredAt: (item.cancelledAt || item.updatedAt || item.createdAt)?.toISOString(),
          statusUpdatedAt: item.refundFollowUpAdminUpdatedAt?.toISOString(),
          refundFollowUpStatus: normalizeRefundFollowUpStatus(item.refundFollowUpStatus),
          refundError: item.refundFollowUpError || order?.refundFollowUpError,
        };
      }),
      ...pendingOrders
        .filter((order) => !itemOrderIds.has(order.orderId))
        .map((order) => ({
          id: `order:${order.orderId}`,
          bookingOrderId: order.orderId,
          serviceName: order.serviceType || order.bookingKind || 'Booking',
          occurredAt: (order.cancelledAt || order.updatedAt || order.createdAt)?.toISOString(),
          statusUpdatedAt: order.refundFollowUpAdminUpdatedAt?.toISOString(),
          refundFollowUpStatus: normalizeRefundFollowUpStatus(order.refundFollowUpStatus),
          refundError: order.refundFollowUpError,
        })),
      ...genericTasks.map((task) => ({
        id: `task:${String(task._id)}`,
        taskId: String(task._id),
        taskTitle: task.title,
        serviceName: task.title || 'Cancelled work',
        occurredAt: (task.cancelledAt || task.updatedAt || task.createdAt)?.toISOString(),
        statusUpdatedAt: task.refundFollowUpAdminUpdatedAt?.toISOString(),
        refundFollowUpStatus: normalizeRefundFollowUpStatus(task.cancellationRefundStatus),
      })),
    ];

    return rows.sort(
      (left, right) =>
        new Date(String(right.statusUpdatedAt || right.occurredAt || 0)).getTime() -
        new Date(String(left.statusUpdatedAt || left.occurredAt || 0)).getTime(),
    );
  }

  static async updateRefundFollowUpStatus(
    id: string,
    status: BookingRefundFollowUpAdminStatus,
  ): Promise<{ id: string; refundFollowUpStatus: BookingRefundFollowUpAdminStatus }> {
    if (id.startsWith('order:')) {
      const orderId = id.slice('order:'.length);
      const order = await BookingOrder.findOne({ orderId });
      if (!order) throw new NotFoundError('Refund follow-up booking was not found');
      order.refundFollowUpStatus = status;
      order.refundFollowUpAdminUpdatedAt = new Date();
      await order.save();
      return { id, refundFollowUpStatus: status };
    }

    if (id.startsWith('task:')) {
      const taskId = id.slice('task:'.length);
      if (!mongoose.isValidObjectId(taskId)) {
        throw new BadRequestError('Invalid refund follow-up task id');
      }
      const task = await Task.findById(taskId);
      if (!task) throw new NotFoundError('Refund follow-up task was not found');
      task.cancellationRefundStatus = status;
      task.refundFollowUpAdminUpdatedAt = new Date();
      await task.save();
      return { id, refundFollowUpStatus: status };
    }

    if (!mongoose.isValidObjectId(id)) {
      throw new BadRequestError('Invalid refund follow-up id');
    }
    const item = await BookingItem.findById(id);
    if (!item) throw new NotFoundError('Refund follow-up booking item was not found');
    const adminUpdatedAt = new Date();
    item.refundFollowUpStatus = status;
    item.refundFollowUpAdminUpdatedAt = adminUpdatedAt;
    await item.save();

    const order = await BookingOrder.findOne({ orderId: item.orderId });
    if (order) {
      if (status === 'pending_admin') {
        order.refundFollowUpStatus = 'pending_admin';
      } else if (order.refundFollowUpStatus === 'pending_admin') {
        const relatedItems = await BookingItem.find({ orderId: item.orderId })
          .select('refundFollowUpStatus')
          .lean();
        order.refundFollowUpStatus = relatedItems.some(
          (relatedItem) => relatedItem.refundFollowUpStatus === 'pending_admin',
        )
          ? 'pending_admin'
          : relatedItems.some((relatedItem) => relatedItem.refundFollowUpStatus === 'initiated')
            ? 'initiated'
            : status;
      }
      order.refundFollowUpAdminUpdatedAt = adminUpdatedAt;
      await order.save();
    }

    if (item.taskId) {
      const task = await Task.findById(item.taskId);
      if (task) {
        task.cancellationRefundStatus = status;
        task.refundFollowUpAdminUpdatedAt = adminUpdatedAt;
        await task.save();
      }
    }

    return { id, refundFollowUpStatus: status };
  }

  static async getFirstBookingEligibleCustomerUids(uids: string[]): Promise<string[]> {
    const normalizedUids = Array.from(
      new Set(
        (uids || [])
          .map((uid) => String(uid || '').trim())
          .filter(Boolean),
      ),
    );

    if (normalizedUids.length === 0) {
      return [];
    }

    const priorPaidStatuses = ['paid', 'assigning', 'assigned', 'cancelled', 'refunded'];
    const ineligibleUids = await BookingOrder.distinct('customerUid', {
      customerUid: { $in: normalizedUids },
      status: { $in: priorPaidStatuses },
    });

    const ineligibleSet = new Set(ineligibleUids.map((uid) => String(uid)));
    return normalizedUids.filter((uid) => !ineligibleSet.has(uid));
  }

  /** Helper has effectively reached / started service — highest Book Now cancellation tier. */
  static isBookNowPartnerReached(task: {
    status?: string;
    executionPhase?: 'assigned' | 'on_the_way' | 'arrived' | string | null;
  }): boolean {
    const status = String(task.status || '').toLowerCase();
    const executionPhase = String(task.executionPhase || '').toLowerCase();
    return (
      status === 'started' ||
      status === 'in_progress' ||
      executionPhase === 'arrived'
    );
  }

  private static normalizeLineInput(line: BookingLineInput): BookingLineInput {
    const categorySlug = line.categorySlug || line.catalogId;
    const skuSlug = line.skuSlug || line.packageId;
    if (!skuSlug) {
      throw new BadRequestError('Each cart item must include skuSlug or packageId');
    }

    let variantSlug = line.variantSlug;
    if (!variantSlug && line.bathroomCount && line.bathroomCount >= 1 && line.bathroomCount <= 5) {
      variantSlug = `bathrooms-${line.bathroomCount}`;
    }

    return {
      ...line,
      categorySlug,
      skuSlug,
      variantSlug,
      quantity: line.quantity && line.quantity > 0 ? line.quantity : 1,
    };
  }

  private static hasClientCatalogLine(line: BookingLineInput): boolean {
    const name = String(line.name || '').trim();
    const hasPrice = line.lineTotal != null || line.unitPrice != null;
    return Boolean(name && hasPrice);
  }

  /**
   * Client-priced fixed lines carry the app's global price; when the booking address has a location rule
   * for the SKU, replace it (non-variant lines) or scale it by locationPrice / globalPrice (variant lines).
   */
  private static async applyLocationPricesToClientLines(
    lines: BookingLineInput[],
    address?: BookingAddress,
  ): Promise<{ lines: BookingLineInput[]; quotes: BookNowLineLocationQuote[] }> {
    const packageVisitPrice = (packagePrice: number, line: BookingLineInput) => {
      const visitCount = Number(line.packageVisitCount || 1);
      if (visitCount <= 1) return packagePrice;
      return allocatePackageVisitPrice(
        packagePrice,
        visitCount,
        Number(line.packageVisitNumber),
      );
    };
    const eligible = lines.map((line) =>
      Boolean(address)
      && this.hasClientCatalogLine(line)
      && !isHourlyCatalogLineInput(line)
      && !isConsultationOrProjectLine(line)
      && clientUnitPrice(line) != null,
    );
    const clientQuote = (line: BookingLineInput, index: number): BookNowLineLocationQuote => {
      const unit = clientUnitPrice(line);
      const quantity = line.quantity && line.quantity > 0 ? line.quantity : 1;
      return {
        index,
        unitPrice: unit,
        lineTotal: unit == null ? null : Math.round(unit * quantity * 100) / 100,
        globalUnitPrice: unit,
        pricingSource: 'client',
        locationAdjusted: false,
      };
    };
    if (!eligible.some(Boolean)) {
      return { lines, quotes: lines.map(clientQuote) };
    }

    const normalized = lines.map((line) => (line.skuSlug || line.packageId ? this.normalizeLineInput(line) : line));
    const matchedSkus = await CatalogService.matchBookNowLineSkus(
      normalized.map((line, index) => (eligible[index] ? line : {})),
    );
    const skus = matchedSkus.filter((sku): sku is NonNullable<typeof sku> => Boolean(sku));
    const prices = await LocationPricingService.priceSkusForAddress(skus, address);

    const quotes: BookNowLineLocationQuote[] = [];
    const pricedLines = lines.map((line, index) => {
      const sku = matchedSkus[index];
      const resolved = sku ? prices.get(String(sku._id)) : undefined;
      const unit = clientUnitPrice(line);
      if (!eligible[index] || !resolved || unit == null) {
        quotes.push(clientQuote(line, index));
        return line;
      }
      const quantity = line.quantity && line.quantity > 0 ? line.quantity : 1;
      if (resolved.pricingSource === 'global') {
        // Variant prices are defined in the app relative to the package price; without a location
        // rule the scale factor is 1. A plain package is charged the catalog price, never the app's.
        const catalogUnit = resolved.effectiveOfferPrice;
        if (isVariantPricedLine(line) || !(catalogUnit > 0)) {
          if (!(catalogUnit > 0)) {
            logger.warn('Book Now catalog SKU has no price; keeping app price', { skuId: sku ? String(sku._id) : undefined });
          }
          quotes.push({ ...clientQuote(line, index), pricingSource: 'global' });
          return line;
        }
        const catalogLineUnit = packageVisitPrice(catalogUnit, line);
        const catalogTotal = Math.round(catalogLineUnit * quantity * 100) / 100;
        quotes.push({
          index,
          unitPrice: catalogLineUnit,
          lineTotal: catalogTotal,
          globalUnitPrice: unit,
          pricingSource: 'global',
          locationAdjusted: catalogLineUnit !== unit,
        });
        return { ...line, unitPrice: catalogLineUnit, lineTotal: catalogTotal };
      }
      if (Number(line.packageVisitCount || 1) > 1) {
        const locationLineUnit = packageVisitPrice(resolved.effectiveOfferPrice, line);
        const lineTotal = Math.round(locationLineUnit * quantity * 100) / 100;
        quotes.push({
          index,
          unitPrice: locationLineUnit,
          lineTotal,
          globalUnitPrice: unit,
          pricingSource: resolved.pricingSource,
          locationAdjusted: resolved.effectiveOfferPrice !== resolved.globalOfferPrice,
        });
        return { ...line, unitPrice: locationLineUnit, lineTotal };
      }
      const locationUnit = locationAdjustedUnitPrice({
        clientUnitPrice: unit,
        locationPrice: resolved.effectiveOfferPrice,
        globalPrice: resolved.globalOfferPrice,
        isVariantLine: isVariantPricedLine(line),
      });
      const lineTotal = Math.round(locationUnit * quantity * 100) / 100;
      quotes.push({
        index,
        unitPrice: locationUnit,
        lineTotal,
        globalUnitPrice: unit,
        pricingSource: resolved.pricingSource,
        locationAdjusted: locationUnit !== unit,
      });
      return { ...line, unitPrice: locationUnit, lineTotal };
    });
    return { lines: pricedLines, quotes };
  }

  /** Same pricing the booking will charge, for showing cart/checkout totals before payment. */
  static async quoteBookNowLinePrices(items: BookingLineInput[], address: BookingAddress) {
    const { quotes } = await this.applyLocationPricesToClientLines(items, address);
    const hourlyQuotes = await Promise.all(items.map(async (line, index) => {
      if (!isHourlyCatalogLineInput(line)) return null;
      try {
        const resolved = await this.resolveLineFromCatalog(line, address);
        return {
          index,
          unitPrice: Math.round((resolved.lineTotal / (resolved.quantity || 1)) * 100) / 100,
          lineTotal: resolved.lineTotal,
          globalUnitPrice: clientUnitPrice(line),
          pricingSource: 'catalog' as const,
          locationAdjusted: true,
        };
      } catch (error) {
        logger.warn('Hourly line quote failed; keeping client price', {
          index,
          skuSlug: line.skuSlug || line.packageId,
          error: error instanceof Error ? error.message : String(error),
        });
        return null;
      }
    }));
    const lines = quotes.map((quote, index) => hourlyQuotes[index] ?? quote);
    const total = lines.reduce((sum, line) => sum + (line.lineTotal ?? 0), 0);
    return { items: lines, total: Math.round(total * 100) / 100 };
  }

  /** Use package name + price from the mobile app (source of truth). */
  private static async resolveLineFromClient(line: BookingLineInput): Promise<ResolvedLine> {
    const normalized = this.normalizeLineInput(line);
    const lineFlowConfig = resolveBookNowServiceFlowConfig({
      categorySlug: normalized.categorySlug,
      catalogId: normalized.catalogId,
      skuSlug: normalized.skuSlug,
      packageId: normalized.packageId,
      serviceFlowType: normalized.serviceFlowType,
      bookingKind: normalized.bookingKind,
      serviceType: normalized.serviceType,
    });
    const enriched = applyBookingFlowDefaults(normalized, {
      serviceFlowType: normalized.serviceFlowType || lineFlowConfig.serviceFlowType,
      bookingKind: normalized.bookingKind || lineFlowConfig.bookingKind,
      serviceType: normalized.serviceType || lineFlowConfig.serviceType,
      consultationMeta: normalized.consultationMeta,
    });
    const catalogId = enriched.categorySlug!;
    const packageId = enriched.skuSlug!;
    const name = String(line.name || '').trim();
    const quantity = normalized.quantity || 1;
    const maintenancePackage =
      Number(normalized.packageVisitCount || 1) > 1
        ? await CatalogService.getSkuDetail(packageId, catalogId)
        : null;
    if (
      maintenancePackage &&
      line.catalogSkuId &&
      String(maintenancePackage.sku._id) !== String(line.catalogSkuId)
    ) {
      throw new BadRequestError('The selected maintenance package service is no longer available');
    }

    let lineTotal: number;
    if (line.lineTotal != null && Number.isFinite(line.lineTotal)) {
      lineTotal = Math.round(line.lineTotal * 100) / 100;
    } else if (line.unitPrice != null && Number.isFinite(line.unitPrice)) {
      lineTotal = Math.round(line.unitPrice * quantity * 100) / 100;
    } else {
      throw new BadRequestError(`Price is required for ${name || packageId}`);
    }

    if (lineTotal <= 0) {
      throw new BadRequestError(`Invalid price for ${name}`);
    }

    const durationMinutes = maintenancePackage
      ? resolveBookNowLineDurationMinutes(
          Number(maintenancePackage.sku.durationMinutes || 60),
        )
      : resolveBookNowLineDurationMinutes(60, line.durationMinutes);

    return {
      skuId: maintenancePackage?.sku._id,
      packageSlug: packageId,
      categorySlug: catalogId,
      categoryLabel: maintenancePackage?.category?.name || resolveBookNowCategoryLabel(catalogId),
      taskCategory: normalizeBookNowTaskCategory(
        maintenancePackage?.sku.taskCategory || resolveBookNowTaskCategory(catalogId),
      ),
      partnerCategoryId: maintenancePackage?.sku.partnerCategoryId || undefined,
      pricingUnit: maintenancePackage?.sku.pricingUnit || 'fixed',
      quantity,
      lineTotal,
      durationMinutes,
      title: name,
      snapshotName: name,
      taskDescription: normalized.taskDescription,
      images: Array.isArray(normalized.images) ? normalized.images.filter(Boolean) : undefined,
      addonIds: [],
      serviceFlowType: enriched.serviceFlowType,
      bookingKind: enriched.bookingKind,
      serviceType: enriched.serviceType,
      consultationMeta: enriched.consultationMeta,
      packageGroupId: normalized.packageGroupId,
      packageVisitNumber: normalized.packageVisitNumber,
      packageVisitCount: normalized.packageVisitCount,
      packageAllowedWeekdays: normalized.packageAllowedWeekdays,
      packageSchedulingPlanId: normalized.packageSchedulingPlanId,
      packageTermsAcceptance: normalized.packageTermsAcceptance,
    };
  }

  /** Legacy path: resolve from MongoDB catalog (e.g. API-only checkout). */
  private static async resolveLineFromCatalog(line: BookingLineInput, address?: BookingAddress): Promise<ResolvedLine> {
    const normalized = this.normalizeLineInput(line);
    return this.resolveLineFromCatalogOnce(normalized, address);
  }

  private static async resolveLineFromCatalogOnce(normalized: BookingLineInput, address?: BookingAddress): Promise<ResolvedLine> {
    const { sku, variants, addons, category } = await CatalogService.getSkuDetail(
      normalized.skuSlug!,
      normalized.categorySlug,
    );

    let variant = variants.find((v) => v.isDefault) || variants[0] || null;
    if (normalized.variantSlug) {
      const picked = variants.find((v) => v.slug === normalized.variantSlug);
      if (!picked) throw new BadRequestError(`Invalid variant for ${sku.name}`);
      variant = picked;
    }

    const addonSlugs = normalized.addonSlugs || [];
    const selectedAddons = addons.filter((a) => addonSlugs.includes(a.slug));
    if (selectedAddons.length !== addonSlugs.length) {
      throw new BadRequestError('One or more add-ons are invalid');
    }

    const quantity = normalized.quantity || 1;
    const resolvedLocationPrice = address && sku._id
      ? await LocationPricingService.resolveHourlyPriceForAddress({ skuId: sku._id, address })
      : null;
    const authoritativePrice = resolvedLocationPrice?.effectiveOfferPrice ?? sku.pricing.offerPrice;
    const lineTotal = computeLinePrice(
      authoritativePrice,
      variant?.priceDelta || 0,
      selectedAddons.map((a) => a.price),
      quantity,
    );

    const catalogDurationMinutes = sku.durationMinutes + (variant?.durationDeltaMinutes || 0);
    const durationMinutes = resolveBookNowLineDurationMinutes(
      catalogDurationMinutes,
      isHourlyResolvedLine({
        pricingUnit: sku.pricingUnit,
        categorySlug: category?.slug,
      })
        ? undefined
        : normalized.durationMinutes,
    );
    const categorySlug = category?.slug || normalized.categorySlug!;
    const skuDisplayName =
      categorySlug.toLowerCase() === HOURLY_HELPER_CATEGORY_SLUG
        ? getHourlyHelperSkuDisplayName(sku.durationMinutes)
        : sku.name;
    const title = `${skuDisplayName}${variant && !variant.isDefault ? ` — ${variant.name}` : ''}`;

    return {
      skuId: sku._id,
      variantId: variant?._id,
      addonIds: selectedAddons.map((a) => a._id),
      packageSlug: sku.slug,
      categorySlug,
      categoryLabel: category?.name || resolveBookNowCategoryLabel(normalized.categorySlug!),
      taskCategory: normalizeBookNowTaskCategory(
        sku.taskCategory || resolveBookNowTaskCategory(category?.slug || normalized.categorySlug || ''),
      ),
      partnerCategoryId: sku.partnerCategoryId || undefined,
      pricingUnit: (sku.pricingUnit as 'fixed' | 'hourly') || 'fixed',
      quantity,
      lineTotal,
      durationMinutes,
      title,
      snapshotName: skuDisplayName,
      taskDescription: normalized.taskDescription,
      images: Array.isArray(normalized.images) ? normalized.images.filter(Boolean) : undefined,
      serviceFlowType: normalized.serviceFlowType,
      bookingKind: normalized.bookingKind,
      serviceType: normalized.serviceType,
      consultationMeta: normalized.consultationMeta,
      packageTermsAcceptance: normalized.packageTermsAcceptance,
    };
  }

  private static async resolveLine(line: BookingLineInput, address?: BookingAddress): Promise<ResolvedLine> {
    // Hourly: always Mongo catalog price authority (never client name+price path).
    if (isHourlyCatalogLineInput(line)) {
      return this.resolveLineFromCatalog(line, address);
    }
    if (this.hasClientCatalogLine(line)) {
      return this.resolveLineFromClient(line);
    }
    return this.resolveLineFromCatalog(line, address);
  }

  static async createBooking(params: {
    customerUid: string;
    customerProfileId: mongoose.Types.ObjectId;
    checkoutAttemptId?: string;
    skuSlug?: string;
    categorySlug?: string;
    variantSlug?: string;
    addonSlugs?: string[];
    quantity?: number;
    items?: BookingLineInput[];
    address: BookingAddress;
    scheduledDate?: string;
    scheduledTimeStart?: string;
    scheduledTimeEnd?: string;
    timeSlot?: 'morning' | 'midday' | 'afternoon' | 'evening';
    notes?: string;
    name?: string;
    unitPrice?: number;
    lineTotal?: number;
    useExtraCoins?: boolean;
    requestedCoinDiscountRupees?: number;
    fulfillmentType?: BookingFulfillmentType | string;
    couponCode?: string;
    serviceFlowType?: ServiceFlowType;
    bookingKind?: BookingKind;
    serviceType?: string;
    consultationMeta?: ConsultationBookingMeta;
    gstExempt?: boolean;
    preferredHelperGender?: 'any' | 'male' | 'female' | string;
    serviceRecipient?: BookingServiceRecipient | unknown;
    preferredPartnerUid?: string;
    operationsCreated?: boolean;
    operationsCreatedBy?: string;
    capturedPayment?: {
      razorpayPaymentId: string;
      expectedCustomerEmail?: string;
      expectedCustomerPhone?: string;
      createdByAdminId?: string;
    };
  }) {
    const {
      customerUid,
      customerProfileId,
      address,
      scheduledDate,
      scheduledTimeStart,
      scheduledTimeEnd,
      timeSlot,
      notes,
      name,
      unitPrice,
      lineTotal,
      useExtraCoins,
      requestedCoinDiscountRupees,
      couponCode,
      consultationMeta,
    } = params;
    const checkoutAttemptId = String(params.checkoutAttemptId || '').trim();
    if (checkoutAttemptId && !/^[a-zA-Z0-9_-]{8,128}$/.test(checkoutAttemptId)) {
      throw new BadRequestError('Invalid checkout attempt identifier');
    }
    const checkoutRequestFingerprint = checkoutAttemptId
      ? crypto
          .createHash('sha256')
          .update(JSON.stringify({ ...params, customerProfileId: String(customerProfileId) }))
          .digest('hex')
      : undefined;
    const existingAttemptOrderPromise = checkoutAttemptId
      ? BookingOrder.findOne({ customerUid, checkoutAttemptId }).exec()
      : Promise.resolve(null);

    const preferredPartnerUid = String(params.preferredPartnerUid || '').trim() || undefined;

    const fulfillmentType = parseBookingFulfillmentType(params.fulfillmentType);
    const preferredHelperGender = normalizePreferredHelperGender(
      params.preferredHelperGender,
    );
    const serviceRecipient = await resolveServiceRecipient(
      params.serviceRecipient,
      customerProfileId,
    );
    const {
      serviceFlowType,
      bookingKind,
      serviceType,
      gstExempt,
    } = resolveBookingFlowDefaults({
      serviceFlowType: params.serviceFlowType,
      bookingKind: params.bookingKind,
      serviceType: params.serviceType,
      consultationMeta,
      gstExempt: params.gstExempt,
    });

    const rawLines: BookingLineInput[] =
      params.items && params.items.length > 0
        ? params.items
        : [
            {
              skuSlug: params.skuSlug,
              categorySlug: params.categorySlug,
              variantSlug: params.variantSlug,
              addonSlugs: params.addonSlugs,
              quantity: params.quantity,
              name,
              unitPrice,
              lineTotal,
              serviceFlowType,
              bookingKind,
              serviceType,
              consultationMeta,
            },
          ];
    const normalizedRawLines = rawLines.map((line) => {
      const lineFlowConfig = resolveBookNowServiceFlowConfig({
        categorySlug: line.categorySlug,
        skuSlug: line.skuSlug,
        catalogId: line.catalogId,
        packageId: line.packageId,
      });

      return applyBookingFlowDefaults(line, {
        serviceFlowType:
          line.serviceFlowType || serviceFlowType || lineFlowConfig.serviceFlowType,
        bookingKind: line.bookingKind || bookingKind || lineFlowConfig.bookingKind,
        serviceType: line.serviceType || serviceType || lineFlowConfig.serviceType,
        consultationMeta: line.consultationMeta || consultationMeta,
      });
    });

    const normalizedOrderBookingKind =
      bookingKind === 'standard' && normalizedRawLines.length === 1
        ? normalizedRawLines[0]?.bookingKind || bookingKind
        : bookingKind;
    const normalizedOrderServiceFlowType =
      serviceFlowType === 'standard' && normalizedRawLines.length === 1
        ? normalizedRawLines[0]?.serviceFlowType || serviceFlowType
        : serviceFlowType;
    const normalizedOrderServiceType =
      serviceType ||
      (normalizedRawLines.length === 1 ? normalizedRawLines[0]?.serviceType : undefined);
    const normalizedOrderGstExempt =
      gstExempt ||
      normalizedOrderBookingKind === 'consultation' ||
      (normalizedRawLines.length === 1 &&
        resolveBookNowServiceFlowConfig({
          categorySlug: normalizedRawLines[0]?.categorySlug,
          skuSlug: normalizedRawLines[0]?.skuSlug,
          catalogId: normalizedRawLines[0]?.catalogId,
          packageId: normalizedRawLines[0]?.packageId,
        }).gstExempt);

    if (isConsultationBookingKind(normalizedOrderBookingKind) && normalizedRawLines.length !== 1) {
      throw new BadRequestError('Consultation checkout currently supports exactly one service');
    }

    if (!normalizedRawLines[0]?.skuSlug && !normalizedRawLines[0]?.packageId) {
      throw new BadRequestError('At least one service item is required');
    }

    const legacySchedule: BookNowScheduleInput = {
      scheduledDate,
      scheduledTimeStart,
      scheduledTimeEnd,
      timeSlot,
    };

    const looksHourlyInput = normalizedRawLines.some((line) => isHourlyCatalogLineInput(line));
    const isInstantHourly = looksHourlyInput && fulfillmentType === 'instant';

    if (isInstantHourly) {
      assertHourlyInstantOperatingHours({
        startHour: config.HOURLY_INSTANT_START_HOUR,
        endHour: config.HOURLY_INSTANT_END_HOUR,
      });
    }

    const perItemScheduling =
      !isInstantHourly && usesPerItemBookNowScheduling(normalizedRawLines, normalizedRawLines.length);

    if (perItemScheduling) {
      normalizedRawLines.forEach((line, index) => {
        try {
          assertPerItemScheduleFieldsComplete(line, index);
        } catch (error) {
          if (error instanceof Error && error.message.startsWith('INCOMPLETE_LINE_SCHEDULE:')) {
            const message = error.message.split(':').slice(2).join(':');
            throw new BadRequestError(message);
          }
          if (error instanceof Error && error.message.startsWith('INVALID_LINE_SCHEDULE_DATE:')) {
            const message = error.message.split(':').slice(2).join(':');
            throw new BadRequestError(message);
          }
          throw error;
        }
      });
    }

    // Scheduled Hourly: require a complete schedule (order-level or on the single line).
    if (looksHourlyInput && fulfillmentType === 'scheduled') {
      const line0 = normalizedRawLines[0];
      const hasLineSchedule = Boolean(
        line0?.scheduledDate && (line0.scheduledTimeStart || line0.timeSlot),
      );
      const hasOrderSchedule = Boolean(scheduledDate && (scheduledTimeStart || timeSlot));
      if (!hasLineSchedule && !hasOrderSchedule) {
        throw new BadRequestError(
          'Scheduled Hourly Helper requires a date and start time or time slot',
        );
      }
    }

    const { lines: locationPricedLines } = await this.applyLocationPricesToClientLines(normalizedRawLines, address);
    const resolvedLines = await Promise.all(locationPricedLines.map((line) => this.resolveLine(line, address)));
    if (params.operationsCreated) {
      resolvedLines.forEach((line, index) => {
        const sourceLine = normalizedRawLines[index];
        line.serviceIncludes = sourceLine.serviceIncludes?.map((item) => item.trim()).filter(Boolean);
        line.serviceNotIncludes = sourceLine.serviceNotIncludes?.map((item) => item.trim()).filter(Boolean);
      });
    } else {
      await Promise.all(
        resolvedLines.map(async (line) => {
          if (
            !line.categorySlug ||
            line.categorySlug.toLowerCase() === 'daily-labour' ||
            line.categorySlug.toLowerCase() === HOURLY_HELPER_CATEGORY_SLUG ||
            isConsultationOrProjectLine(line)
          ) {
            return;
          }

          let catalogContent;
          try {
            catalogContent = await CatalogService.getSkuContent(
              line.packageSlug,
              line.categorySlug,
              customerUid,
            );
          } catch (error) {
            if (error instanceof NotFoundError) return;
            throw error;
          }

          const includes = (catalogContent.includes || []).map((item) => item.trim()).filter(Boolean);
          const excludes = (catalogContent.excludes || []).map((item) => item.trim()).filter(Boolean);
          if (includes.length > 0 || excludes.length > 0) {
            line.serviceIncludes = includes;
            line.serviceNotIncludes = excludes;
          }

          line.taskDescription = buildBookNowCatalogTaskDescription({
            longDescription: catalogContent.longDescription,
            shortDescription: catalogContent.shortDescription,
            includes,
            excludes,
            quantity: line.quantity,
            serviceName: line.title,
            fallbackDescription: line.taskDescription,
          });
        }),
      );
    }

    assertHourlySingleVisitCheckout({
      lines: resolvedLines,
      fulfillmentType: looksHourlyInput || resolvedLines.some(isHourlyResolvedLine)
        ? fulfillmentType
        : undefined,
    });

    const distinctCategorySlugs = Array.from(
      new Set(resolvedLines.map((l) => resolveParentCategory(l.categorySlug || '').slug).filter(Boolean)),
    ) as string[];
    const allQuerySlugs = Array.from(
      new Set([
        ...distinctCategorySlugs,
        ...resolvedLines.map((l) => l.categorySlug).filter(Boolean),
      ]),
    ) as string[];
    const [categoryDocs, hubDocs] = await Promise.all([
      allQuerySlugs.length > 0
        ? ServiceCategory.find({ slug: { $in: allQuerySlugs } }).lean()
        : [],
      allQuerySlugs.length > 0
        ? BookNowHubSection.find({ slug: { $in: allQuerySlugs } }).lean()
        : [],
    ]);
    const categoryConfigs = new Map<string, CategoryMinimumConfig>((categoryDocs as any[]).map((doc: any) => [
      doc.slug,
      {
        categoryId: String(doc._id),
        categorySlug: doc.slug,
        categoryName: doc.name,
        minOrderValue: doc.minOrderValue,
        hasExplicitConfig: typeof doc.minOrderValue === "number",
      },
    ]));
    for (const hub of hubDocs as any[]) {
      if (typeof hub.minOrderValue === 'number') {
        const existing = categoryConfigs.get(hub.slug);
        if (existing) {
          existing.minOrderValue = hub.minOrderValue;
          existing.hasExplicitConfig = true;
        } else {
          categoryConfigs.set(hub.slug, {
            categoryId: String(hub._id),
            categorySlug: hub.slug,
            categoryName: hub.title || resolveParentCategory(hub.slug).label,
            minOrderValue: hub.minOrderValue,
            hasExplicitConfig: true,
          });
        }
      }
    }
    for (const parentSlug of distinctCategorySlugs) {
      if (!categoryConfigs.has(parentSlug)) {
        const subDoc = (categoryDocs as any[]).find(
          (doc: any) => resolveParentCategory(doc.slug).slug === parentSlug && typeof doc.minOrderValue === 'number',
        );
        if (subDoc) {
          categoryConfigs.set(parentSlug, {
            categoryId: String(subDoc._id),
            categorySlug: parentSlug,
            categoryName: resolveParentCategory(parentSlug).label,
            minOrderValue: subDoc.minOrderValue,
            hasExplicitConfig: typeof subDoc.minOrderValue === 'number',
          });
        }
      }
    }
    assertBookNowFixedPriceMinimumCheckout(resolvedLines, categoryConfigs);

    const isHourlyOrder = resolvedLines.some(isHourlyResolvedLine);
    const hasBookNowServices = resolvedLines.some((line) => !isHourlyResolvedLine(line));

    const hourlySlotSettings =
      looksHourlyInput || isHourlyOrder
        ? await HourlyHelperLocationAvailabilityService.getSlotSettingsForAddress({
            areaName: resolveHourlyBookingAreaForCapacity(address),
            cityName: address.city,
            stateName: address.state,
            address: address.line1,
          })
        : undefined;
    const hourlyEligiblePartnerUids =
      looksHourlyInput || isHourlyOrder
        ? await assertHourlyHelperAvailableForAddress(
            address,
            fulfillmentType === 'scheduled' && hourlySlotSettings?.mode === 'managed_schedule',
          )
        : undefined;

    // After resolve: Instant Hourly still skips slot lead-time checks.
    const skipSlotChecks = isHourlyOrder && fulfillmentType === 'instant';

    const resolvedLinesWithSchedule = resolvedLines.map((line, index) => {
      if (skipSlotChecks) {
        return {
          ...line,
          schedule: undefined,
        };
      }

      const schedule = resolveBookNowLineSchedule({
        lineSchedule: isHourlyOrder
          ? { ...normalizedRawLines[index], durationMinutes: undefined }
          : normalizedRawLines[index],
        legacySchedule: isHourlyOrder
          ? { ...legacySchedule, durationMinutes: undefined }
          : legacySchedule,
        catalogDurationMinutes: line.durationMinutes,
      });

      if (perItemScheduling && !isCompleteResolvedBookNowSchedule(schedule)) {
        throw new BadRequestError(
          `Each service must include a complete schedule (date and start time or time slot)`,
        );
      }

      const dailyLabourOption =
        line.categorySlug === DAILY_LABOUR_CATEGORY.slug
          ? DAILY_LABOUR_OPTIONS.find((option) => option.slug === line.packageSlug)
          : undefined;
      const durationMinutes =
        dailyLabourOption?.durationMinutes ??
        schedule?.durationMinutes ??
        line.durationMinutes;
      const scheduledTimeStart = schedule?.scheduledTimeStart;
      const startMinutes = scheduledTimeStart
        ? parseSlotMinutes(scheduledTimeStart)
        : null;
      const scheduledTimeEnd =
        dailyLabourOption && startMinutes !== null
          ? minutesToSlot(startMinutes + dailyLabourOption.durationMinutes)
          : schedule?.scheduledTimeEnd;
      const normalizedSchedule = schedule
        ? {
            ...schedule,
            durationMinutes,
            scheduledTimeEnd: scheduledTimeEnd ?? schedule.scheduledTimeEnd,
          }
        : undefined;

      return {
        ...line,
        durationMinutes,
        schedule: normalizedSchedule,
      };
    });

    const packageCategories = Array.from(
      new Set(resolvedLinesWithSchedule.map((line) => line.categorySlug)),
    );
    const packageContents = (
      await Promise.all(
        packageCategories.map((categorySlug) =>
          CatalogService.listSkuContent({ categorySlug }),
        ),
      )
    ).flat();
    const packageContentByKey = new Map(
      packageContents.map((content) => [
        `${resolveParentCategory(content.categorySlug).slug}::${String(content.skuSlug).trim().toLowerCase()}`,
        content,
      ]),
    );
    const packageGroups = new Map<
      string,
      {
        categorySlug: string;
        packageSlug: string;
        visitCount: number;
        minimumGapDays: number;
        allowedWeekdays: number[];
        planId?: 'weekdays_only' | 'all_days';
        planPrice?: number;
        termsAcceptanceFingerprint: string;
        visitNumbers: number[];
        dates: Set<string>;
        lines: ResolvedLine[];
      }
    >();
    const today = formatScheduleDateKey(new Date());
    for (const line of resolvedLinesWithSchedule) {
      const content = packageContentByKey.get(
        `${resolveParentCategory(line.categorySlug).slug}::${line.packageSlug.trim().toLowerCase()}`,
      );
      const configuredVisitCount = Number(content?.packageConfig?.visitCount || 1);
      const configuredPlans = content?.packageConfig?.schedulingPlans || [];
      const selectedPlan = configuredPlans.find(
        (plan) => plan.planId === line.packageSchedulingPlanId,
      );
      const expectedWeekdays = selectedPlan?.allowedWeekdays;
      const configuredMinimumGapDays = Number(content?.packageConfig?.minimumGapDays || 0);
      const configuredRescheduleCutoffHours = Number(
        content?.packageConfig?.reschedulingCutoffHours ?? 24,
      );
      const configuredValidityDays = Number(content?.packageConfig?.validityDays || 30);
      const configuredSamePartnerPreference =
        content?.packageConfig?.samePartnerPreference === true;
      const hasPackageMetadata = Boolean(
        line.packageGroupId ||
          line.packageVisitNumber != null ||
          line.packageVisitCount != null ||
          line.packageAllowedWeekdays ||
          line.packageSchedulingPlanId,
      );
      if (configuredVisitCount <= 1) {
        if (hasPackageMetadata) {
          throw new BadRequestError('Package visit metadata does not match the configured package');
        }
        continue;
      }
      const acceptance = line.packageTermsAcceptance;
      const expectedTerms = getExpectedMaintenancePackageTerms(
        content?.packageConfig || {},
        acceptance?.version || '',
      );
      if (
        !acceptance ||
        acceptance.accepted !== true ||
        !['maintenance-package-terms-v1', 'maintenance-package-terms-v2'].includes(
          acceptance.version,
        ) ||
        !Number.isFinite(Date.parse(acceptance.acceptedAt)) ||
        JSON.stringify(acceptance.terms) !== JSON.stringify(expectedTerms)
      ) {
        throw new BadRequestError('Accept the current maintenance package terms before booking');
      }
      const termsAcceptanceFingerprint = JSON.stringify({
        version: acceptance.version,
        acceptedAt: acceptance.acceptedAt,
        terms: acceptance.terms,
      });
      if (
        !line.packageGroupId ||
        line.packageVisitCount !== configuredVisitCount ||
        !Number.isInteger(line.packageVisitNumber) ||
        !Array.isArray(line.packageAllowedWeekdays) ||
        line.packageAllowedWeekdays.length === 0 ||
        line.packageAllowedWeekdays.some((day) => !Number.isInteger(day) || day < 0 || day > 6) ||
        (configuredPlans.length > 0 && !selectedPlan) ||
        (expectedWeekdays &&
          JSON.stringify([...line.packageAllowedWeekdays].sort((a, b) => a - b)) !==
            JSON.stringify([...expectedWeekdays].sort((a, b) => a - b)))
      ) {
        throw new BadRequestError('Select a valid scheduling plan for every package visit');
      }
      const visitDate = formatScheduleDateKey(line.schedule?.scheduledDateValue);
      if ((!visitDate && line.packageVisitNumber === 1) || !today) {
        throw new BadRequestError('A valid first visit date is required for package purchase');
      }
      const toUtcDay = (dateKey: string) => {
        const [year, month, day] = dateKey.split('-').map(Number);
        return Date.UTC(year, month - 1, day);
      };
      const purchaseDay = toUtcDay(today);
      const visitDay = visitDate ? toUtcDay(visitDate) : null;
      const lastValidDay =
        purchaseDay + (configuredValidityDays - 1) * 86400000;
      if (visitDay !== null) {
        const weekday = new Date(visitDay).getUTCDay();
        if (
          visitDay < purchaseDay ||
          visitDay > lastValidDay ||
          !line.packageAllowedWeekdays.includes(weekday)
        ) {
          throw new BadRequestError('Package visits must follow the selected plan and package validity');
        }
      }
      const expiryDay = new Date(lastValidDay);
      line.packageScheduleStatus = visitDate ? 'scheduled' : 'pending';
      line.packageMinimumGapDays = configuredMinimumGapDays;
      line.packageAdvanceBookingWindowDays = configuredValidityDays;
      line.packageReschedulingCutoffHours = configuredRescheduleCutoffHours;
      line.packageExpiresAt = expiryDay;
      line.packageSamePartnerPreference = configuredSamePartnerPreference;
      const group = packageGroups.get(line.packageGroupId) || {
        categorySlug: line.categorySlug,
        packageSlug: line.packageSlug,
        visitCount: configuredVisitCount,
        minimumGapDays: configuredMinimumGapDays,
        allowedWeekdays: [...line.packageAllowedWeekdays].sort((a, b) => a - b),
        planId: line.packageSchedulingPlanId,
        planPrice: selectedPlan?.price,
        termsAcceptanceFingerprint,
        visitNumbers: [],
        dates: new Set<string>(),
        lines: [],
      };
      const normalizedWeekdays = [...line.packageAllowedWeekdays].sort((a, b) => a - b);
      if (
        group.categorySlug !== line.categorySlug ||
        group.packageSlug !== line.packageSlug ||
        group.visitCount !== configuredVisitCount ||
        group.minimumGapDays !== configuredMinimumGapDays ||
        group.planId !== line.packageSchedulingPlanId ||
        group.termsAcceptanceFingerprint !== termsAcceptanceFingerprint ||
        JSON.stringify(group.allowedWeekdays) !== JSON.stringify(normalizedWeekdays) ||
        group.visitNumbers.includes(line.packageVisitNumber!) ||
        (visitDate != null && group.dates.has(visitDate))
      ) {
        throw new BadRequestError('Package visit schedule is inconsistent');
      }
      group.visitNumbers.push(line.packageVisitNumber!);
      if (visitDate) group.dates.add(visitDate);
      group.lines.push(line);
      packageGroups.set(line.packageGroupId, group);
    }
    for (const group of packageGroups.values()) {
      const orderedDates = [...group.dates].sort();
      if (
        group.visitNumbers.length !== group.visitCount ||
        group.visitNumbers.some((visitNumber) => visitNumber < 1 || visitNumber > group.visitCount) ||
        !group.lines.some((line) => line.packageVisitNumber === 1 && line.schedule) ||
        orderedDates.some((date, index) => {
          if (index === 0) return false;
          const [year, month, day] = date.split('-').map(Number);
          const [previousYear, previousMonth, previousDay] = orderedDates[index - 1].split('-').map(Number);
          const currentDay = Date.UTC(year, month - 1, day);
          const previousDayTimestamp = Date.UTC(previousYear, previousMonth - 1, previousDay);
          return currentDay - previousDayTimestamp < group.minimumGapDays * 86400000;
        })
      ) {
        throw new BadRequestError('Package visits must all be scheduled with the configured minimum gap');
      }
      if (group.planPrice != null) {
        const perVisitPrice = Math.round((group.planPrice / group.visitCount) * 100) / 100;
        group.lines.forEach((line, index) => {
          line.quantity = 1;
          line.lineTotal =
            index === group.lines.length - 1
              ? Math.round((group.planPrice! - perVisitPrice * (group.visitCount - 1)) * 100) / 100
              : perVisitPrice;
        });
      }
    }

    const dailyLabourLines = resolvedLinesWithSchedule.filter(
      (line) => line.categorySlug === DAILY_LABOUR_CATEGORY.slug,
    );
    if (dailyLabourLines.length > 0) {
      if (!DAILY_LABOUR_ACTIVE) {
        throw new BadRequestError('Daily Labour is currently unavailable for booking.');
      }
      if (dailyLabourLines.length !== resolvedLinesWithSchedule.length) {
        throw new BadRequestError('Daily Labour must be booked as a separate booking.');
      }
      const sharedDailyLabourDate = dailyLabourLines[0].schedule?.scheduledDate;
      const sharedDailyLabourStart = dailyLabourLines[0].schedule?.scheduledTimeStart;
      if (
        dailyLabourLines.some(
          (line) =>
            line.schedule?.scheduledDate !== sharedDailyLabourDate ||
            line.schedule?.scheduledTimeStart !== sharedDailyLabourStart,
        )
      ) {
        throw new BadRequestError(
          'All Daily Labour shifts in a booking must share the same date and start time.',
        );
      }
      for (const dailyLine of dailyLabourLines) {
        const schedule = dailyLine.schedule;
        const startMinutes = schedule
          ? parseSlotMinutes(schedule.scheduledTimeStart || '')
          : null;
        const endMinutes = schedule
          ? parseSlotMinutes(schedule.scheduledTimeEnd || '')
          : null;
        const option = DAILY_LABOUR_OPTIONS.find((item) => item.slug === dailyLine.packageSlug);
        const computedDuration =
          startMinutes !== null && endMinutes !== null
            ? (endMinutes - startMinutes + 1440) % 1440
            : null;
        if (
          !schedule ||
          startMinutes === null ||
          endMinutes === null ||
          !option ||
          schedule.durationMinutes !== option.durationMinutes ||
          computedDuration !== option.durationMinutes
        ) {
          throw new BadRequestError('Daily Labour booking duration is invalid.');
        }
      }
    }
    const serviceCount =
      dailyLabourLines.length > 0 ? 1 : resolvedLinesWithSchedule.length;

    const locationAvailabilityPromise = hasBookNowServices
      ? assertBookNowLocationAvailable(
          address,
          resolvedLinesWithSchedule
            .filter((line) => !isHourlyResolvedLine(line))
            .map((line) => line.categorySlug),
        )
      : Promise.resolve();
    const slotAvailabilityPromise = (async () => {
      const existingAttemptOrder = await existingAttemptOrderPromise;
      if (skipSlotChecks) return;

      if (isHourlyOrder) {
        await Promise.all(
          resolvedLinesWithSchedule.map(async (line) => {
            if (!isHourlyResolvedLine(line) || !line.schedule) return;

            assertHourlyScheduledSlotWithinOperatingHours({
              scheduledTimeStart: line.schedule.scheduledTimeStart,
              durationMinutes: line.schedule.durationMinutes,
            });
            if (
              hourlySlotSettings?.mode === 'managed_schedule' &&
              !isHourlySlotAllowedBySettings({
                date: String(line.schedule.scheduledDate || '').slice(0, 10),
                slot: String(line.schedule.scheduledTimeStart || ''),
                durationMinutes: line.schedule.durationMinutes,
                settings: hourlySlotSettings,
              })
            ) {
              throw new BadRequestError(
                'This Hourly Helper slot is outside the configured booking range or block period. Please choose another slot.',
              );
            }
            if (hourlySlotSettings?.mode === 'managed_schedule') return;

            try {
              await assertBookNowSlotAvailable({
                date: line.schedule.scheduledDate,
                city: address.city,
                scheduledTimeStart: line.schedule.scheduledTimeStart,
                durationMinutes: line.schedule.durationMinutes,
                availabilityMode: 'hourly',
                reserveCheckoutSlot: true,
                excludeOrderId: existingAttemptOrder?.orderId,
                area: resolveHourlyBookingAreaForCapacity(address),
                lat: Array.isArray(address.coordinates) ? address.coordinates[1] : undefined,
                lng: Array.isArray(address.coordinates) ? address.coordinates[0] : undefined,
                preferredHelperGender,
                allowedPartnerUids: hourlyEligiblePartnerUids,
              });
            } catch (error) {
              if (error instanceof Error && error.message === 'SLOT_UNAVAILABLE') {
                throw new BadRequestError(
                  'No eligible Hourly Helper is free for this full time window. Please choose another slot.',
                );
              }
              if (error instanceof Error && error.message === 'SLOT_TOO_SOON') {
                throw new BadRequestError(
                  'That time has already passed. Please choose a later time slot.',
                );
              }
              throw error;
            }
          }),
        );
        return;
      }

      const slotChecks = collectCategoryBookNowSlotChecks(resolvedLinesWithSchedule);
      await Promise.all(
        slotChecks.map(async (slotCheck) => {
          try {
            await assertBookNowSlotAvailable({
              date: slotCheck.date,
              city: address.city,
              scheduledTimeStart: slotCheck.scheduledTimeStart,
              timeSlot: slotCheck.timeSlot,
              durationMinutes: slotCheck.durationMinutes,
              availabilityMode: 'standard',
              reserveCheckoutSlot: true,
              excludeOrderId: existingAttemptOrder?.orderId,
              area: resolveBookingAreaForCapacity(address),
              lat: Array.isArray(address.coordinates) ? address.coordinates[1] : undefined,
              lng: Array.isArray(address.coordinates) ? address.coordinates[0] : undefined,
              requiredPartnerCategory: slotCheck.requiredPartnerCategory,
            });
          } catch (error) {
            if (error instanceof Error && error.message === 'SLOT_UNAVAILABLE') {
              throw new BadRequestError(
                'No helper is free for this full time window. Please choose another slot.',
              );
            }
            if (error instanceof Error && error.message === 'SLOT_TOO_SOON') {
              throw new BadRequestError(
                'That time has already passed. Please choose a later time slot.',
              );
            }
            throw error;
          }
        }),
      );
    })();
    const pricingPromise = normalizedOrderGstExempt
      ? Promise.resolve({
          ...computeBookingTotals(
            resolvedLinesWithSchedule.reduce((sum, line) => sum + line.lineTotal, 0),
          ),
          categories: resolvedLinesWithSchedule.map((line) => ({
            categoryKey: line.categorySlug,
            subtotal: line.lineTotal,
            gstPercentage: 0,
            gstAmount: 0,
          })),
        })
      : (async () => {
          const pricingResult = await PaymentClient.calculateBookNowOrderTotals(
            resolvedLinesWithSchedule.map((line) => ({
              categorySlug: line.categorySlug,
              lineTotal: line.lineTotal,
            })),
          );

          if (!pricingResult.success || !pricingResult.totals) {
            throw new BadRequestError(
              pricingResult.error || 'Failed to calculate Book Now payment totals',
            );
          }

          return pricingResult.totals;
        })();
    await Promise.all([
      locationAvailabilityPromise,
      slotAvailabilityPromise,
      pricingPromise,
      existingAttemptOrderPromise,
    ]);

    const pricing = await pricingPromise;
    const addonsTotal = pricing.addonsTotal ?? 0;

    const existingAttemptOrder = await existingAttemptOrderPromise;
    if (
      existingAttemptOrder?.checkoutRequestFingerprint &&
      existingAttemptOrder.checkoutRequestFingerprint !== checkoutRequestFingerprint
    ) {
      throw new ConflictError('Checkout attempt was already used for a different booking');
    }
    const candidateOrderId = existingAttemptOrder?.orderId || crypto.randomUUID();
    if (params.capturedPayment) {
      const paymentVerification = await PaymentClient.verifyCapturedBookingPayment({
        bookingOrderId: candidateOrderId,
        posterUid: customerUid,
        amount: pricing.total,
        razorpayPaymentId: params.capturedPayment.razorpayPaymentId,
        expectedCustomerEmail: params.capturedPayment.expectedCustomerEmail,
        expectedCustomerPhone: params.capturedPayment.expectedCustomerPhone,
      });
      if (!paymentVerification.success) {
        throw new BadRequestError(
          paymentVerification.error || 'Captured payment could not be verified',
        );
      }
    }
    const primaryScheduleLine = resolvedLinesWithSchedule[0];
    const orderSchedule = orderScheduleFromLine(primaryScheduleLine);

    let order = existingAttemptOrder;
    if (!order) {
      try {
        order = await BookingOrder.create({
          orderId: candidateOrderId,
          customerUid,
          customerProfileId,
          operationsCreated: Boolean(params.operationsCreated || params.capturedPayment),
          ...(params.operationsCreatedBy || params.capturedPayment?.createdByAdminId
            ? {
                operationsCreatedBy:
                  params.operationsCreatedBy || params.capturedPayment?.createdByAdminId,
              }
            : {}),
          ...(checkoutAttemptId ? { checkoutAttemptId, checkoutRequestFingerprint } : {}),
          ...(!params.operationsCreated && !params.capturedPayment
            ? {
                checkoutReservationExpiresAt: new Date(
                  Date.now() + BOOK_NOW_CHECKOUT_RESERVATION_MS,
                ),
              }
            : {}),
          status: 'awaiting_payment',
          address,
          ...(fulfillmentType ? { fulfillmentType } : {}),
          ...orderSchedule,
          subtotal: pricing.subtotal,
          addonsTotal,
          platformFee: pricing.platformFee,
          gst: pricing.gst,
          total: pricing.total,
          pendingLines: resolvedLinesWithSchedule.map(serializePendingLine),
          bookingNotes: notes?.trim() || undefined,
          ...(preferredHelperGender ? { preferredHelperGender } : {}),
          ...(serviceRecipient ? { serviceRecipient } : {}),
          serviceFlowType: normalizedOrderServiceFlowType,
          bookingKind: normalizedOrderBookingKind,
          serviceType: normalizedOrderServiceType,
          pricingProfile: normalizedOrderGstExempt ? { gstExempt: true } : undefined,
          consultationMeta: consultationMeta || resolvedLinesWithSchedule[0]?.consultationMeta,
          ...(preferredPartnerUid ? { preferredPartnerUid } : {}),
        });
      } catch (error) {
        const duplicateAttempt =
          checkoutAttemptId &&
          typeof error === 'object' &&
          error !== null &&
          'code' in error &&
          (error as { code?: unknown }).code === 11000;
        if (!duplicateAttempt) throw error;
        order = await BookingOrder.findOne({ customerUid, checkoutAttemptId });
        if (!order) throw error;
        if (
          order.checkoutRequestFingerprint &&
          order.checkoutRequestFingerprint !== checkoutRequestFingerprint
        ) {
          throw new ConflictError('Checkout attempt was already used for a different booking');
        }
      }
    }
    if (!order) {
      throw new Error('Booking order could not be created or recovered');
    }
    const orderId = order.orderId;

    try {
      const createdItems = await Promise.all(
        resolvedLinesWithSchedule.map(async (line, index) => {
          try {
            return await BookingItem.create({
              orderId,
              checkoutLineIndex: index,
              ...(line.skuId ? { skuId: line.skuId } : {}),
              ...(line.variantId ? { variantId: line.variantId } : {}),
              addonIds: line.addonIds,
              quantity: line.quantity,
              unitPrice: line.lineTotal / line.quantity,
              lineTotal: line.lineTotal,
              durationMinutes: line.durationMinutes,
              packageGroupId: line.packageGroupId,
              packageVisitNumber: line.packageVisitNumber,
              packageVisitCount: line.packageVisitCount,
              packageAllowedWeekdays: line.packageAllowedWeekdays,
              packageSchedulingPlanId: line.packageSchedulingPlanId,
              ...(line.packageTermsAcceptance
                ? {
                    packageTermsAcceptance: {
                      ...line.packageTermsAcceptance,
                      acceptedAt: new Date(line.packageTermsAcceptance.acceptedAt),
                    },
                  }
                : {}),
              packageScheduleStatus: line.packageScheduleStatus,
              packageMinimumGapDays: line.packageMinimumGapDays,
              packageAdvanceBookingWindowDays: line.packageAdvanceBookingWindowDays,
              packageReschedulingCutoffHours: line.packageReschedulingCutoffHours,
              packageExpiresAt: line.packageExpiresAt,
              packageSamePartnerPreference: line.packageSamePartnerPreference,
              skuSnapshot: {
                name: line.snapshotName,
                slug: line.packageSlug,
                categorySlug: line.categorySlug,
              },
              serviceFlowType: line.serviceFlowType || normalizedOrderServiceFlowType,
              bookingKind: line.bookingKind || normalizedOrderBookingKind,
              serviceType: line.serviceType || normalizedOrderServiceType,
              consultationMeta: line.consultationMeta || consultationMeta,
              ...bookingItemScheduleFields(line),
            });
          } catch (error) {
            const duplicateLine =
              typeof error === 'object' &&
              error !== null &&
              'code' in error &&
              (error as { code?: unknown }).code === 11000;
            if (!duplicateLine) throw error;
            const existingItem = await BookingItem.findOne({ orderId, checkoutLineIndex: index });
            if (!existingItem) throw error;
            return existingItem;
          }
        }),
      );

      const primaryLine = resolvedLinesWithSchedule[0];
      const combinedTitle =
        resolvedLinesWithSchedule.length === 1
          ? primaryLine.title
          : dailyLabourLines.length > 0
            ? 'Daily Labour'
            : `Book Now (${serviceCount} services)`;
      const placeholderTaskId = pendingBookNowTaskId(orderId);
      const applyCoins = useExtraCoins === true;
      const coinDiscountRequest = applyCoins
        ? Math.max(0, Math.floor(Number(requestedCoinDiscountRupees) || 0))
        : 0;
      const normalizedCouponCode = String(couponCode || '').trim().toUpperCase() || undefined;

      const bookingEscrowParams = {
        taskId: placeholderTaskId,
        bookingOrderId: orderId,
        posterUid: customerUid,
        amount: pricing.total,
        taskAmount: pricing.subtotal,
        taskCategory: primaryLine.taskCategory,
        taskTitle: combinedTitle,
        metadata: {
          bookingOrderId: orderId,
          bookingMode: 'book_now',
          ...(params.operationsCreatedBy || params.capturedPayment?.createdByAdminId
            ? {
                operationsCreatedBy:
                  params.operationsCreatedBy || params.capturedPayment?.createdByAdminId,
              }
            : {}),
          ...(fulfillmentType ? { fulfillmentType } : {}),
          ...(isHourlyOrder ? { hourlyHelper: true } : {}),
          serviceFlowType: normalizedOrderServiceFlowType,
          bookingKind: normalizedOrderBookingKind,
          ...(normalizedOrderServiceType ? { serviceType: normalizedOrderServiceType } : {}),
          ...(normalizedOrderGstExempt ? { gstExempt: true } : {}),
          itemCount: serviceCount,
          skuSlugs: resolvedLinesWithSchedule.map((l) => l.packageSlug),
          couponServiceIds: Array.from(
            new Set(
              resolvedLinesWithSchedule.flatMap((l) => [l.categorySlug, l.packageSlug].filter(Boolean) as string[])
            )
          ),
          couponLineItems: (() => {
            const byKey = new Map<string, { serviceId: string; amount: number; skuSlug?: string; categorySlug?: string; lineKey?: string }>();
            for (const line of resolvedLinesWithSchedule) {
              const serviceId = String(line.categorySlug || line.packageSlug || '').trim();
              if (!serviceId) continue;
              const skuSlug = line.packageSlug ? String(line.packageSlug).trim() : undefined;
              const categorySlug = line.categorySlug ? String(line.categorySlug).trim() : undefined;
              const lineKey = categorySlug && skuSlug ? `${categorySlug}::${skuSlug}` : serviceId;
              const key = lineKey;
              const existing = byKey.get(key);
              const amount = Number(line.lineTotal) || 0;
              if (existing) {
                existing.amount += amount;
              } else {
                byKey.set(key, {
                  serviceId,
                  amount,
                  ...(skuSlug ? { skuSlug } : {}),
                  ...(categorySlug ? { categorySlug } : {}),
                  lineKey,
                });
              }
            }
            return [...byKey.values()].map((row) => ({
              ...row,
              amount: Math.round(row.amount * 100) / 100,
            }));
          })(),
          gstByCategory: pricing.categories,
          useExtraCoins: applyCoins && coinDiscountRequest > 0,
          requestedCoinDiscountRupees: coinDiscountRequest,
          ...(normalizedCouponCode ? { couponCode: normalizedCouponCode } : {}),
          amountBreakdown: {
            taskAmount: pricing.subtotal,
            gst: pricing.gst,
            platformFee: 0,
            extraCoinsDiscount: coinDiscountRequest,
            totalPaid: Math.max(0, pricing.total - coinDiscountRequest),
          },
          bookNowLineItems: resolvedLinesWithSchedule.map((line, checkoutLineIndex) => ({
            checkoutLineIndex,
            taskId: line.packageGroupId && line.packageVisitNumber
              ? `${placeholderTaskId}:maintenance:${encodeURIComponent(line.packageGroupId)}:visit-${line.packageVisitNumber}`
              : `${placeholderTaskId}:${line.packageSlug}`,
            taskTitle: line.title,
            lineAmountRupees: line.lineTotal,
            catalogId: line.categorySlug,
            categorySlug: line.categorySlug,
            pricingUnit: line.pricingUnit,
            scheduledDate: line.schedule?.scheduledDate,
            scheduledTimeStart: line.schedule?.scheduledTimeStart,
            scheduledTimeEnd: line.schedule?.scheduledTimeEnd,
            timeSlot: line.schedule?.timeSlot,
            durationMinutes: line.schedule?.durationMinutes ?? line.durationMinutes,
          })),
        },
      };
      const isUnpaidOperationsBooking = Boolean(
        params.operationsCreated && !params.capturedPayment,
      );
      const escrowResult = isUnpaidOperationsBooking
        ? null
        : params.capturedPayment
          ? await PaymentClient.createBookingEscrowFromCapturedPayment({
              ...bookingEscrowParams,
              razorpayPaymentId: params.capturedPayment.razorpayPaymentId,
              expectedCustomerEmail: params.capturedPayment.expectedCustomerEmail,
              expectedCustomerPhone: params.capturedPayment.expectedCustomerPhone,
            })
          : await PaymentClient.createBookingEscrow({
              ...bookingEscrowParams,
              idempotencyKey: `booknow_${orderId}`,
            });

      if (escrowResult && (!escrowResult.success || !escrowResult.order?.id)) {
        throw new BadRequestError(escrowResult.error || 'Failed to create payment');
      }

      if (escrowResult && !escrowResult.escrow?.escrowId) {
        throw new BadRequestError(
          'Payment escrow was not saved. Please retry — ensure the payment service is connected to Postgres.',
        );
      }

      if (escrowResult?.escrow?.escrowId) {
        order.paymentEscrowId = escrowResult.escrow.escrowId;
        order.razorpayOrderId =
          escrowResult.order?.id || escrowResult.escrow.razorpayOrderId;
        order.razorpayPaymentId = escrowResult.escrow.razorpayPaymentId || undefined;
        order.paymentStatus = escrowResult.escrow.paymentStatus || 'pending';
        order.escrowStatus = escrowResult.escrow.status || 'pending';
      }

      const escrowMeta =
        escrowResult?.escrow?.metadata && typeof escrowResult.escrow.metadata === 'object'
          ? (escrowResult.escrow.metadata as Record<string, unknown>)
          : {};
      if (escrowMeta.couponCode) {
        order.couponCode = String(escrowMeta.couponCode);
        order.couponId = escrowMeta.couponId ? String(escrowMeta.couponId) : null;
        order.couponDiscount =
          escrowMeta.couponDiscount != null ? Number(escrowMeta.couponDiscount) : null;
        order.totalBeforeCoupon =
          escrowMeta.totalBeforeCoupon != null
            ? Number(escrowMeta.totalBeforeCoupon)
            : pricing.total;
        order.totalAfterCoupon =
          escrowMeta.totalAfterCoupon != null
            ? Number(escrowMeta.totalAfterCoupon)
            : null;
      }

      // Keep order.total in sync with what Razorpay will charge (after coupon/coins).
      const breakdown =
        escrowMeta.amountBreakdown && typeof escrowMeta.amountBreakdown === 'object'
          ? (escrowMeta.amountBreakdown as Record<string, unknown>)
          : null;
      const finalPayableRaw =
        breakdown?.finalPayableAmount != null
          ? Number(breakdown.finalPayableAmount)
          : escrowMeta.totalAfterCoupon != null
            ? Number(escrowMeta.totalAfterCoupon)
            : null;
      if (finalPayableRaw != null && Number.isFinite(finalPayableRaw) && finalPayableRaw >= 0) {
        order.total = finalPayableRaw;
        if (breakdown?.gst != null && Number.isFinite(Number(breakdown.gst))) {
          order.gst = Number(breakdown.gst);
        }
        if (breakdown?.taskAmount != null && Number.isFinite(Number(breakdown.taskAmount))) {
          order.subtotal = Number(breakdown.taskAmount);
        }
      }

      if (!params.operationsCreated && !params.capturedPayment && order.status === 'awaiting_payment') {
        order.checkoutReservationExpiresAt = new Date(
          Date.now() + BOOK_NOW_CHECKOUT_RESERVATION_MS,
        );
      }
      await order.save();

      const isFreeBooking = order.total === 0 || (finalPayableRaw != null && finalPayableRaw === 0);
      const isCapturedOperationsBooking = Boolean(params.capturedPayment);
      let materializedTasks: InstanceType<typeof Task>[] = [];

      if (isFreeBooking || isCapturedOperationsBooking || isUnpaidOperationsBooking) {
        if (isCapturedOperationsBooking) {
          order.status = 'payment_processing';
          await order.save();
        }
        if (!isUnpaidOperationsBooking) {
          order.paidAt = new Date();
        }
        materializedTasks = await this.materializeBookingTasks(order);
        const autoAssigned =
          materializedTasks.length > 0 &&
          materializedTasks.every((task) => Boolean(task.assigneeUid));
        order.status = autoAssigned ? 'assigned' : 'assigning';
        await order.save();

        const primaryTaskId = materializedTasks[0] ? String(materializedTasks[0]._id) : undefined;
        if (escrowResult?.escrow?.escrowId && primaryTaskId) {
          try {
            const lineItems = await BookingItem.find({ orderId }).select('taskId skuSnapshot').lean();
            await PaymentClient.linkTaskToBookingEscrow({
              escrowId: escrowResult.escrow.escrowId,
              taskId: primaryTaskId,
              bookingOrderId: orderId,
              lineItemTaskIds: lineItems
                .filter((li) => li.taskId)
                .map((li) => ({
                  packageSlug: li.skuSnapshot?.slug,
                  taskId: String(li.taskId),
                })),
            });
          } catch (linkErr: any) {
            logger.warn('Failed to link real taskId to free booking escrow', {
              orderId,
              escrowId: escrowResult.escrow.escrowId,
              error: linkErr.message,
            });
          }
        }

        if (autoAssigned && escrowResult?.escrow?.escrowId && materializedTasks[0]?.assigneeUid) {
          try {
            await PaymentClient.attachPerformerToEscrow({
              escrowId: escrowResult.escrow.escrowId,
              performerUid: materializedTasks[0].assigneeUid,
            });
          } catch (err: any) {
            logger.warn('Failed to attach performer to free booking escrow', {
              orderId,
              escrowId: escrowResult.escrow.escrowId,
              error: err.message,
            });
          }
        }

        logger.info(
          isCapturedOperationsBooking
            ? 'Operations Book Now booking paid and tasks materialized'
            : isUnpaidOperationsBooking
              ? 'Operations Book Now booking created unpaid and tasks materialized'
              : 'Book Now 100% free booking directly confirmed and placed',
          {
          orderId,
          customerUid,
          total: order.total,
          couponCode: order.couponCode || undefined,
          itemCount: resolvedLinesWithSchedule.length,
          serviceCount,
          taskCount: materializedTasks.length,
            status: order.status,
          },
        );
      } else {
        logger.info('Book Now booking checkout created (tasks deferred until payment)', {
          orderId,
          customerUid,
          total: order.total,
          totalBeforeCoupon: order.totalBeforeCoupon ?? pricing.total,
          couponCode: order.couponCode || undefined,
          itemCount: resolvedLinesWithSchedule.length,
          serviceCount,
        });
      }

      const rawOrder =
        escrowResult?.order && typeof escrowResult.order === 'object'
          ? (escrowResult.order as Record<string, unknown>)
          : null;
      const razorpayOrder = rawOrder
        ? {
            ...rawOrder,
            id: rawOrder.id,
            amount: rawOrder.amount,
            currency: rawOrder.currency || 'INR',
            ...(typeof rawOrder.keyId === 'string' ? { keyId: rawOrder.keyId } : {}),
            ...(rawOrder.paymentEnvironment === 'test' || rawOrder.paymentEnvironment === 'live'
              ? { paymentEnvironment: rawOrder.paymentEnvironment }
              : {}),
          }
        : escrowResult?.order;

      if (
        !isFreeBooking &&
        !isCapturedOperationsBooking &&
        !isUnpaidOperationsBooking &&
        (!razorpayOrder || typeof (razorpayOrder as { keyId?: string }).keyId !== 'string')
      ) {
        logger.warn('Book Now razorpayOrder missing keyId — client may use divergent checkout key', {
          orderId,
          razorpayOrderId: (razorpayOrder as { id?: string } | null)?.id,
        });
      }

      return {
        order,
        item: createdItems[0],
        items: createdItems,
        task: materializedTasks[0] || null,
        tasks: materializedTasks,
        escrow: escrowResult?.escrow,
        razorpayOrder:
          isCapturedOperationsBooking || isUnpaidOperationsBooking ? null : razorpayOrder,
        isFree: isFreeBooking,
        isPaymentPending: isUnpaidOperationsBooking,
      };
    } catch (error) {
      logger.error('Book Now checkout remains persisted for idempotent recovery', {
        orderId,
        checkoutAttemptId: checkoutAttemptId || undefined,
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  }

  static async createConsultationProjectOrderFromQuotation(params: {
    consultationTask: InstanceType<typeof Task>;
    quotation: InstanceType<typeof ServiceQuotation>;
    projectTitle?: string;
    projectStartDate?: string | Date;
  }) {
    const { consultationTask, quotation } = params;

    const customerUid =
      String(consultationTask.requesterUid || '').trim() ||
      (consultationTask.requesterId
        ? String(await ProfileUtils.getUidByProfileId(consultationTask.requesterId) || '').trim()
        : '');

    if (!customerUid) {
      throw new BadRequestError('Unable to resolve consultation customer for project payment');
    }

    if (!consultationTask.requesterUid) {
      consultationTask.requesterUid = customerUid;
      await consultationTask.save();
    }

    if (quotation.projectBookingOrderId) {
      const existingOrder = await BookingOrder.findOne({
        orderId: quotation.projectBookingOrderId,
      });
      if (existingOrder) {
        const items = await BookingItem.find({ orderId: existingOrder.orderId }).sort({ createdAt: 1 });
        const taskIds = items.map((item) => item.taskId).filter(Boolean);
        const tasks = taskIds.length
          ? await Task.find({ _id: { $in: taskIds } }).sort({ createdAt: 1 })
          : [];
        const escrow = existingOrder.paymentEscrowId
          ? await PaymentClient.getEscrowByEscrowId(existingOrder.paymentEscrowId)
          : null;

        return {
          order: existingOrder,
          item: items[0] || null,
          items,
          task: tasks[0] || null,
          tasks,
          escrow: escrow || undefined,
          razorpayOrder: existingOrder.razorpayOrderId
            ? {
                id: existingOrder.razorpayOrderId,
                amount: Math.round(Number(existingOrder.total || 0) * 100),
                currency: 'INR',
              }
            : undefined,
        };
      }
    }

    const plan = buildConsultationProjectPlan({
      task: consultationTask,
      quotation,
      projectTitle: params.projectTitle,
      projectStartDate: params.projectStartDate,
    });
    const paymentTotals = resolveConsultationProjectPaymentTotals(quotation);
    const orderId = crypto.randomUUID();
    const categorySlug =
      String(consultationTask.categorySlug || '').trim() ||
      (String(consultationTask.serviceType || '').trim().toLowerCase() === 'painting'
        ? 'painting'
        : '') ||
      String(consultationTask.category || '').trim();
    const categoryLabel =
      String(consultationTask.categoryLabel || '').trim() ||
      resolveBookNowCategoryLabel(categorySlug);
    const pendingLine: ResolvedLine = {
      addonIds: [],
      packageSlug: `consultation-project-${quotation._id}`,
      categorySlug,
      categoryLabel,
      taskCategory:
        String(consultationTask.category || '').trim() ||
        resolveBookNowTaskCategory(categorySlug),
      pricingUnit: 'fixed',
      quantity: 1,
      lineTotal: paymentTotals.total,
      durationMinutes: Math.max(30, Number(plan.estimatedDuration || 0)),
      title: plan.projectTitle,
      snapshotName: plan.projectTitle,
      schedule: resolveBookNowLineSchedule({
        lineSchedule: {
          scheduledDate: plan.scheduledDate,
          scheduledTimeStart: plan.scheduledTimeStart,
          scheduledTimeEnd: plan.scheduledTimeEnd,
          timeSlot: plan.timeSlot,
          durationMinutes: Math.max(30, Number(plan.estimatedDuration || 0)),
        },
        catalogDurationMinutes: Math.max(30, Number(plan.estimatedDuration || 0)),
      }) ?? undefined,
      serviceFlowType: 'consultation_project',
      bookingKind: 'project',
      serviceType: consultationTask.serviceType || 'painting',
      consultationMeta: {
        samePartnerPreferred: consultationTask.consultationState?.samePartnerPreferred,
        consultationFee: consultationTask.consultationState?.consultationFee,
        customerRequirements: consultationTask.consultationState?.customerRequirements,
        estimateSnapshot: consultationTask.consultationState?.estimateSnapshot,
        sourceTaskId: String(consultationTask._id),
        sourceQuotationId: String(quotation._id),
        projectTitle: plan.projectTitle,
      },
    };

    const orderSchedule = orderScheduleFromLine(pendingLine);
    const address = {
      label: undefined,
      line1: String(consultationTask.location?.address || 'Consultation address').trim(),
      line2: undefined,
      city: String(consultationTask.location?.city || '').trim() || 'Unknown',
      state: String(consultationTask.location?.state || '').trim() || undefined,
      pinCode: String(consultationTask.location?.pinCode || '').trim() || '000000',
      coordinates:
        Array.isArray(consultationTask.location?.coordinates) &&
        consultationTask.location.coordinates.length === 2
          ? (consultationTask.location.coordinates as [number, number])
          : undefined,
    };

    await assertBookNowLocationAvailable(
      address,
      [String(consultationTask.categorySlug || '').trim()].filter(Boolean),
    );
    const order = await BookingOrder.create({
      orderId,
      customerUid,
      customerProfileId: consultationTask.requesterId,
      status: 'awaiting_payment',
      address,
      scheduledDate: orderSchedule.scheduledDate,
      scheduledTimeStart: orderSchedule.scheduledTimeStart,
      scheduledTimeEnd: orderSchedule.scheduledTimeEnd,
      timeSlot: orderSchedule.timeSlot,
      subtotal: paymentTotals.subtotal,
      addonsTotal: 0,
      platformFee: 0,
      gst: paymentTotals.gst,
      total: paymentTotals.total,
      pendingLines: [serializePendingLine(pendingLine)],
      bookingNotes: quotation.scopeSummary || quotation.notes || consultationTask.description,
      serviceFlowType: 'consultation_project',
      bookingKind: 'project',
      serviceType: consultationTask.serviceType || 'painting',
      pricingProfile: { gstExempt: false },
      consultationMeta: pendingLine.consultationMeta,
    });

    const item = await BookingItem.create({
      orderId,
      addonIds: [],
      quantity: 1,
      unitPrice: paymentTotals.total,
      lineTotal: paymentTotals.total,
      skuSnapshot: {
        name: plan.projectTitle,
        slug: pendingLine.packageSlug,
        categorySlug,
      },
      serviceFlowType: 'consultation_project',
      bookingKind: 'project',
      serviceType: consultationTask.serviceType || 'painting',
      consultationMeta: pendingLine.consultationMeta,
      ...bookingItemScheduleFields(pendingLine),
    });

    try {
      const placeholderTaskId = pendingBookNowTaskId(orderId);
      const escrowResult = await PaymentClient.createBookingEscrow({
        taskId: placeholderTaskId,
        bookingOrderId: orderId,
        idempotencyKey: `consultation_project_${orderId}`,
        posterUid: customerUid,
        amount: paymentTotals.total,
        taskAmount: paymentTotals.subtotal,
        taskCategory: pendingLine.taskCategory,
        taskTitle: plan.projectTitle,
        metadata: {
          bookingOrderId: orderId,
          bookingMode: 'consultation_project',
          serviceFlowType: 'consultation_project',
          bookingKind: 'project',
          serviceType: consultationTask.serviceType || 'painting',
          sourceTaskId: String(consultationTask._id),
          sourceQuotationId: String(quotation._id),
          projectTitle: plan.projectTitle,
	          amountBreakdown: {
	            taskAmount: paymentTotals.subtotal,
	            gst: paymentTotals.gst,
	            platformFee: 0,
	            totalPaid: paymentTotals.total,
	          },
          bookNowLineItems: [
            {
	              checkoutLineIndex: 0,
	              taskId: `${placeholderTaskId}:${pendingLine.packageSlug}`,
	              taskTitle: plan.projectTitle,
	              lineAmountRupees: paymentTotals.total,
              catalogId: categorySlug,
              categorySlug,
              pricingUnit: 'fixed',
              scheduledDate: pendingLine.schedule?.scheduledDate,
              scheduledTimeStart: pendingLine.schedule?.scheduledTimeStart,
              scheduledTimeEnd: pendingLine.schedule?.scheduledTimeEnd,
              timeSlot: pendingLine.schedule?.timeSlot,
              durationMinutes: pendingLine.schedule?.durationMinutes ?? pendingLine.durationMinutes,
            },
          ],
        },
      });

      if (!escrowResult.success || !escrowResult.order?.id || !escrowResult.escrow?.escrowId) {
        throw new BadRequestError(escrowResult.error || 'Failed to create project payment order');
      }

      order.paymentEscrowId = escrowResult.escrow.escrowId;
      order.razorpayOrderId = escrowResult.order.id || escrowResult.escrow?.razorpayOrderId;
      await order.save();

      quotation.status = 'accepted';
      quotation.acceptedAt = quotation.acceptedAt || new Date();
      quotation.projectBookingOrderId = order.orderId;
      quotation.projectPaymentStatus = 'awaiting_payment';
      await quotation.save();

      await Task.findByIdAndUpdate(consultationTask._id, {
        $set: {
          'consultationState.currentStage': 'quotation_accepted',
          'consultationState.currentQuotationId': quotation._id,
          'consultationState.projectBookingOrderId': order.orderId,
          'consultationState.lastUpdatedAt': new Date(),
        },
      });

      const rawOrder =
        escrowResult.order && typeof escrowResult.order === 'object'
          ? (escrowResult.order as Record<string, unknown>)
          : null;
      const razorpayOrder = rawOrder
        ? {
            ...rawOrder,
            id: rawOrder.id,
            amount: rawOrder.amount,
            currency: rawOrder.currency || 'INR',
            ...(typeof rawOrder.keyId === 'string' ? { keyId: rawOrder.keyId } : {}),
            ...(rawOrder.paymentEnvironment === 'test' || rawOrder.paymentEnvironment === 'live'
              ? { paymentEnvironment: rawOrder.paymentEnvironment }
              : {}),
          }
        : escrowResult.order;

      return {
        order,
        item,
        items: [item],
        task: null,
        tasks: [],
        escrow: escrowResult.escrow,
        razorpayOrder,
      };
    } catch (error) {
      await BookingItem.findByIdAndDelete(item._id);
      await BookingOrder.findByIdAndDelete(order._id);
      throw error;
    }
  }

  private static mergeTaskForAutoAssign(
    task: InstanceType<typeof Task>,
    line: ResolvedLine,
    order: InstanceType<typeof BookingOrder>,
  ): InstanceType<typeof Task> {
    const hydrated = {
      ...(task.toObject() as ITask),
    } as ITask;
    const paintingFlow =
      line.serviceFlowType === 'consultation_project' ||
      order.serviceFlowType === 'consultation_project';

    if (!hydrated.categorySlug && line.categorySlug) {
      hydrated.categorySlug = line.categorySlug;
    }
    if (
      !hydrated.categorySlug &&
      (String(line.serviceType || order.serviceType || '')
        .trim()
        .toLowerCase() === 'painting' ||
        paintingFlow)
    ) {
      hydrated.categorySlug = 'painting';
    }
    if (!hydrated.serviceType) {
      hydrated.serviceType =
        line.serviceType || order.serviceType || (paintingFlow ? 'painting' : undefined);
    }
    if (!hydrated.serviceFlowType) {
      hydrated.serviceFlowType = line.serviceFlowType || order.serviceFlowType;
    }
    if (!hydrated.bookingKind) {
      hydrated.bookingKind = line.bookingKind || order.bookingKind;
    }
    if (!hydrated.subcategory && line.packageSlug) {
      hydrated.subcategory = line.packageSlug;
    }
    if (!hydrated.preferredHelperGender && order.preferredHelperGender) {
      hydrated.preferredHelperGender = order.preferredHelperGender;
    }

    return hydrated as unknown as InstanceType<typeof Task>;
  }

  private static scheduleBookNowAutoAssign(
    task: InstanceType<typeof Task>,
    line: ResolvedLine,
    order: InstanceType<typeof BookingOrder>,
    options?: { preferredPartnerUid?: string },
  ): void {
    const taskId = String(task._id);
    const orderId = order.orderId;
    const escrowId = String(order.paymentEscrowId || '').trim();

    setImmediate(() => {
      void (async () => {
        try {
          const freshTask = await Task.findById(taskId);
          if (!freshTask || freshTask.assigneeUid) return;

          const taskForAssign = BookingService.mergeTaskForAutoAssign(freshTask, line, order);
          const result = await BookNowAutoAssignService.dispatchBookNowOffers(
            taskForAssign as any,
            options?.preferredPartnerUid ||
              String((order as { preferredPartnerUid?: string }).preferredPartnerUid || '').trim() ||
              undefined,
          );

          const postedArea =
            freshTask.location?.taskArea ||
            (freshTask.location as { locality?: string })?.locality ||
            freshTask.location?.city ||
            'N/A';
          const timeInfo = freshTask.scheduledTimeStart || freshTask.timeSlot || 'Flexible';
          const catInfo = line.categoryLabel || freshTask.category || 'N/A';

          logger.info(`================================================================================`);
          logger.info(`📢 [BookNowWorkPosted] NEW BOOK NOW WORK POSTED!`);
          logger.info(`   Task ID           : ${taskId}`);
          logger.info(`   Task Title        : "${freshTask.title}"`);
          logger.info(`   Category          : ${catInfo}`);
          logger.info(`   Work Posted Area  : ${postedArea}`);
          logger.info(`   Work Scheduled    : ${timeInfo}`);
          logger.info(`--------------------------------------------------------------------------------`);
          if (result.assigned && result.partner) {
            const distStr =
              result.partner.distKm != null
                ? `${result.partner.distKm.toFixed(2)} km`
                : 'Location Not Set';
            logger.info(`✅ AUTO-ASSIGNMENT STATUS: SUCCESS`);
            logger.info(`   Partner Name      : ${result.partner.name}`);
            logger.info(`   Partner UID       : ${result.partner.uid}`);
            logger.info(`   Partner Profile ID: ${result.partner.profileId}`);
            logger.info(
              `   Assigned Work Area: "${result.partner.workArea}" (${result.partner.workAreaDistKm.toFixed(2)} km from task)`,
            );
            logger.info(`   Partner Distance  : ${distStr}`);

            const items = await BookingItem.find({ orderId }).select('taskId').lean();
            const linkedTaskIds = items.map((item) => item.taskId).filter(Boolean);
            const linkedTasks = linkedTaskIds.length
              ? await Task.find({ _id: { $in: linkedTaskIds } }).select('assigneeUid').lean()
              : [];
            const allAssigned =
              linkedTasks.length > 0 && linkedTasks.every((row) => Boolean(row.assigneeUid));
            if (allAssigned) {
              await BookingOrder.updateOne(
                { orderId, status: { $in: ['assigning', 'paid'] } },
                { $set: { status: 'assigned' } },
              );
            }

            if (escrowId && result.partner.uid) {
              try {
                await PaymentClient.attachPerformerToEscrow({
                  escrowId,
                  performerUid: result.partner.uid,
                });
              } catch (attachErr) {
                logger.warn('[BookNowAutoAssign] Deferred escrow attach failed', {
                  orderId,
                  escrowId,
                  taskId,
                  error: attachErr instanceof Error ? attachErr.message : String(attachErr),
                });
              }
            }
          } else if (result.offered) {
            logger.info('⏳ PARTNER OFFER STATUS: WAITING FOR ACCEPTANCE', {
              taskId,
              reason: result.reason,
            });
          } else {
            logger.info(`⚠️ AUTO-ASSIGNMENT STATUS: UNASSIGNED`);
            logger.info(
              `   Reason            : ${result.reason ?? 'No matching approved partner found within 5km'}`,
            );
            logger.info(`   Action Required   : Operations team manual assignment`);
          }
          logger.info(`================================================================================`);
        } catch (autoAssignErr) {
          logger.error('[BookNowAutoAssign] ❌ Deferred auto-assignment error', {
            taskId,
            orderId,
            error: autoAssignErr instanceof Error ? autoAssignErr.message : String(autoAssignErr),
          });
        }
      })();
    });
  }

  private static async selfHealUnassignedBookNowTasks(
    order: InstanceType<typeof BookingOrder>,
    items: InstanceType<typeof BookingItem>[],
    tasks: InstanceType<typeof Task>[],
  ): Promise<void> {
    for (const task of tasks) {
      if (task.assigneeUid || task.bookingSource !== 'book_now') continue;
      const item = items.find((row) => String(row.taskId) === String(task._id));
      if (!item) continue;

      const pseudoLine: ResolvedLine = {
        addonIds: [],
        packageSlug: String(item.skuSnapshot?.slug || ''),
        categorySlug: String(item.skuSnapshot?.categorySlug || ''),
        categoryLabel: String(item.skuSnapshot?.name || ''),
        taskCategory: 'other',
        pricingUnit: 'fixed',
        quantity: 1,
        lineTotal: Number(item.lineTotal || 0),
        durationMinutes: Number(item.durationMinutes || 60),
        title: String(item.skuSnapshot?.name || task.title || 'Book Now'),
        snapshotName: String(item.skuSnapshot?.name || ''),
        serviceFlowType: item.serviceFlowType || order.serviceFlowType,
        bookingKind: item.bookingKind || order.bookingKind,
        serviceType: item.serviceType || order.serviceType,
      };

      try {
        await BookNowAutoAssignService.dispatchBookNowOffers(
          BookingService.mergeTaskForAutoAssign(task, pseudoLine, order) as any,
        );
      } catch (err) {
        logger.error('[BookNowAutoAssign] Self-heal auto-assign failed', {
          taskId: task._id,
          orderId: order.orderId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  private static async materializeBookingTasks(
    order: InstanceType<typeof BookingOrder>,
  ): Promise<InstanceType<typeof Task>[]> {
    const rawPending = (order.pendingLines || []) as PendingBookingLine[];
    let items = await BookingItem.find({ orderId: order.orderId }).sort({
      checkoutLineIndex: 1,
      createdAt: 1,
    });

    const assignedLineIndexes = new Set(
      items
        .map((item) => item.checkoutLineIndex)
        .filter((index): index is number => Number.isInteger(index)),
    );
    for (const item of items) {
      if (Number.isInteger(item.checkoutLineIndex)) continue;
      const missingIndex = rawPending.findIndex((_, index) => !assignedLineIndexes.has(index));
      if (missingIndex < 0) continue;
      item.checkoutLineIndex = missingIndex;
      assignedLineIndexes.add(missingIndex);
      await item.save();
    }

    for (let index = 0; index < rawPending.length; index += 1) {
      if (assignedLineIndexes.has(index)) continue;
      const line = deserializePendingLine(rawPending[index]);
      try {
        const ensuredItem = await BookingItem.findOneAndUpdate(
          { orderId: order.orderId, checkoutLineIndex: index },
          {
            $setOnInsert: {
              orderId: order.orderId,
              checkoutLineIndex: index,
              ...(line.skuId ? { skuId: line.skuId } : {}),
              ...(line.variantId ? { variantId: line.variantId } : {}),
              addonIds: line.addonIds,
              quantity: line.quantity,
              unitPrice: line.lineTotal / line.quantity,
              lineTotal: line.lineTotal,
              status: 'active',
              packageGroupId: line.packageGroupId,
              packageVisitNumber: line.packageVisitNumber,
              packageVisitCount: line.packageVisitCount,
              packageAllowedWeekdays: line.packageAllowedWeekdays,
              packageSchedulingPlanId: line.packageSchedulingPlanId,
              ...(line.packageTermsAcceptance
                ? {
                    packageTermsAcceptance: {
                      ...line.packageTermsAcceptance,
                      acceptedAt: new Date(line.packageTermsAcceptance.acceptedAt),
                    },
                  }
                : {}),
              packageScheduleStatus: line.packageScheduleStatus,
              packageMinimumGapDays: line.packageMinimumGapDays,
              packageAdvanceBookingWindowDays: line.packageAdvanceBookingWindowDays,
              packageReschedulingCutoffHours: line.packageReschedulingCutoffHours,
              packageExpiresAt: line.packageExpiresAt,
              packageSamePartnerPreference: line.packageSamePartnerPreference,
              skuSnapshot: {
                name: line.snapshotName,
                slug: line.packageSlug,
                categorySlug: line.categorySlug,
              },
              serviceFlowType: line.serviceFlowType || order.serviceFlowType || 'standard',
              bookingKind: line.bookingKind || order.bookingKind || 'standard',
              serviceType: line.serviceType || order.serviceType,
              consultationMeta: line.consultationMeta || order.consultationMeta,
              ...bookingItemScheduleFields(line),
            },
          },
          { new: true, upsert: true, setDefaultsOnInsert: true },
        );
        if (!ensuredItem) {
          throw new ConflictError('Booking line could not be restored');
        }
      } catch (error) {
        const duplicateLine =
          typeof error === 'object' &&
          error !== null &&
          'code' in error &&
          (error as { code?: unknown }).code === 11000;
        if (!duplicateLine) throw error;
        const existingItem = await BookingItem.findOne({
          orderId: order.orderId,
          checkoutLineIndex: index,
        });
        if (!existingItem) throw error;
      }
      assignedLineIndexes.add(index);
    }

    items = await BookingItem.find({ orderId: order.orderId }).sort({
      checkoutLineIndex: 1,
      createdAt: 1,
    });
    for (const item of items) {
      if (item.taskId || !item._id) continue;
      const linkedTask = await Task.findOne({ bookingItemId: String(item._id) })
        .select('_id')
        .lean();
      if (linkedTask?._id) {
        item.taskId = linkedTask._id as mongoose.Types.ObjectId;
        await item.save();
      }
    }
    const existingTaskIds = items.map((item) => item.taskId).filter(Boolean);

    const consultationSourceTaskId = String(order.consultationMeta?.sourceTaskId || '').trim();
    const consultationSourceQuotationId = String(order.consultationMeta?.sourceQuotationId || '').trim();
    const isConsultationProjectOrder =
      order.serviceFlowType === 'consultation_project' &&
      order.bookingKind === 'project' &&
      consultationSourceTaskId.length > 0 &&
      consultationSourceQuotationId.length > 0;
    const sourceConsultationTask = isConsultationProjectOrder
      ? await Task.findById(consultationSourceTaskId)
      : null;
    const sourceQuotation = isConsultationProjectOrder
      ? await ServiceQuotation.findById(consultationSourceQuotationId)
      : null;
    if (isConsultationProjectOrder && (!sourceConsultationTask || !sourceQuotation)) {
      throw new BadRequestError('Consultation project order is missing its source quotation data');
    }

    if (existingTaskIds.length > 0) {
      const existingTasks = await Task.find({ _id: { $in: existingTaskIds } }).sort({ createdAt: 1 });
      if (existingTasks.length < rawPending.length) {
        // Continue below to recreate missing tasks from the retained booking snapshot.
      } else {
        if (
          isConsultationProjectOrder &&
          sourceConsultationTask &&
          sourceQuotation &&
          existingTasks.some((task) => String(task._id) === String(sourceConsultationTask._id))
        ) {
          const transitionPatch = buildConsultationTaskProjectTransitionPatch({
            task: sourceConsultationTask as any,
            quotation: sourceQuotation as any,
            projectTitle: order.consultationMeta?.projectTitle,
            projectStartDate: order.scheduledDate,
            projectBookingOrderId: order.orderId,
            bookingItemId: items[0]?._id ? String(items[0]._id) : undefined,
            requesterUid: order.customerUid,
          });

          await Task.updateOne(
            { _id: sourceConsultationTask._id },
            {
              $set: transitionPatch,
              $unset: {
                startOtp: '',
                journeyStarted: '',
                onTheWayAt: '',
                arrivedAt: '',
                startedAt: '',
                completedAt: '',
                completionSubmittedAt: '',
                completionApprovedAt: '',
                completionProof: '',
                completionNotes: '',
                completionStatus: '',
                cancelledAt: '',
                cancelledById: '',
                cancellationReason: '',
                reviewAt: '',
                firstCompletedAt: '',
              },
            },
          );
          await ServiceQuotation.updateOne(
            { _id: sourceQuotation._id },
            {
              $set: {
                projectTaskId: sourceConsultationTask._id,
                projectPaymentStatus: order.status === 'awaiting_payment' ? 'awaiting_payment' : 'paid',
                updatedAt: new Date(),
              },
            },
          );
          const refreshedTasks = await Task.find({ _id: { $in: existingTaskIds } }).sort({ createdAt: 1 });
          await BookingService.selfHealUnassignedBookNowTasks(order, items, refreshedTasks);
          return Task.find({ _id: { $in: existingTaskIds } }).sort({ createdAt: 1 });
        }
        await BookingService.selfHealUnassignedBookNowTasks(order, items, existingTasks);
        return existingTasks;
      }
    }

    const lines = rawPending.map((line) => deserializePendingLine(line));
    if (!lines.length) {
      throw new BadRequestError('Booking has no services to post after payment');
    }

    const address = order.address;
    const createdTasks: InstanceType<typeof Task>[] = [];

    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index];
      const item = items[index];
      if (item?.packageScheduleStatus === 'pending' && !line.schedule) continue;
      if (item?.taskId) {
        const linkedTask = await Task.findById(item.taskId);
        if (linkedTask) {
          createdTasks.push(linkedTask);
          continue;
        }
      }
      const bookingNotes = order.bookingNotes?.trim();
      const customerNotes =
        bookingNotes &&
        bookingNotes !== line.taskDescription?.trim() &&
        !isBookNowScopeDescription(bookingNotes)
          ? `Customer notes:\n${bookingNotes}`
          : null;
      const description = [line.taskDescription?.trim(), customerNotes]
        .filter(Boolean)
        .join('\n\n') ||
        `Book Now: ${line.title}. Address: ${address.line1}, ${address.city}${address.pinCode ? ` ${address.pinCode}` : ''}.`;
      const partnerCategoryId = line.partnerCategoryId || resolvePartnerCategoryId(
        line.categorySlug ||
        (String(line.serviceType || order.serviceType || '').trim().toLowerCase() === 'painting'
          ? 'painting'
          : ''),
      );
      const taskPayload =
        isConsultationProjectOrder && sourceConsultationTask && sourceQuotation
          ? null
          : {
              title: line.title,
              description,
              ...(line.serviceIncludes?.length
                ? { serviceIncludes: line.serviceIncludes }
                : {}),
              ...(line.serviceNotIncludes?.length
                ? { serviceNotIncludes: line.serviceNotIncludes }
                : {}),
              category: partnerCategoryId || normalizeBookNowTaskCategory(line.taskCategory),
              categorySlug:
                line.categorySlug ||
                (String(line.serviceType || order.serviceType || '')
                  .trim()
                  .toLowerCase() === 'painting'
                  ? 'painting'
                  : undefined),
              categoryLabel: line.categoryLabel,
              partnerCategoryId: partnerCategoryId || undefined,
              subcategory: line.packageSlug,
              budget: { amount: line.lineTotal, currency: 'INR', type: line.pricingUnit },
              isNegotiable: false,
              location: applyTaskAreaToLocation(
                {
                  type: 'Point',
                  coordinates: address.coordinates,
                  address: [address.line1, address.line2].filter(Boolean).join(', '),
                  city: address.city,
                  state: address.state,
                  pinCode: address.pinCode,
                  country: 'IN',
                },
                { taskArea: address.line2 },
              ),
              urgency: 'medium' as const,
              priority: 'normal' as const,
              status: 'open' as const,
              requesterId: order.customerProfileId,
              scheduledDate: line.schedule?.scheduledDateValue ?? order.scheduledDate,
              scheduledTimeStart: line.schedule?.scheduledTimeStart ?? order.scheduledTimeStart,
              scheduledTimeEnd: line.schedule?.scheduledTimeEnd ?? order.scheduledTimeEnd,
              timeSlot: line.schedule?.timeSlot ?? order.timeSlot,
              flexibility: 'strict' as const,
              estimatedDuration: line.schedule?.durationMinutes ?? line.durationMinutes,
              images: Array.isArray(line.images) ? line.images.filter(Boolean) : undefined,
              views: 0,
              isFeatured: false,
              currentRevisionRound: 0,
              negotiationStatus: 'closed' as const,
              recurring: { enabled: false },
              bookingSource: 'book_now' as const,
              ...(order.operationsCreated
                ? {
                    operationsCreated: true,
                    operationsPaymentStatus:
                      order.paymentEscrowId || order.paidAt ? ('paid' as const) : ('pending' as const),
                    isTeamPosted: false,
                  }
                : {}),
              bookingOrderId: order.orderId,
              ...(item?._id ? { bookingItemId: String(item._id) } : {}),
              bookingQuantity: Math.max(1, Math.floor(line.quantity || 1)),
              assignmentStatus: 'pending' as const,
              ...(order.preferredHelperGender
                ? { preferredHelperGender: order.preferredHelperGender }
                : {}),
              ...(order.serviceRecipient
                ? { serviceRecipient: order.serviceRecipient }
                : {}),
              serviceFlowType: line.serviceFlowType || order.serviceFlowType || 'standard',
              bookingKind: line.bookingKind || order.bookingKind || 'standard',
              serviceType:
                line.serviceType ||
                order.serviceType ||
                (line.serviceFlowType === 'consultation_project' ||
                order.serviceFlowType === 'consultation_project'
                  ? 'painting'
                  : undefined),
              consultationState:
                isConsultationBookingKind(line.bookingKind || order.bookingKind)
                  ? buildConsultationTaskState({
                      lineTotal: line.lineTotal,
                      lineConsultationMeta: line.consultationMeta,
                      orderConsultationMeta: order.consultationMeta,
                    })
                  : undefined,
            };

      if (isConsultationProjectOrder && sourceConsultationTask && sourceQuotation) {
        if (item) {
          item.taskId = sourceConsultationTask._id;
          await item.save();
        }

        const transitionPatch = buildConsultationTaskProjectTransitionPatch({
          task: sourceConsultationTask as any,
          quotation: sourceQuotation as any,
          projectTitle: order.consultationMeta?.projectTitle,
          projectStartDate: line.schedule?.scheduledDateValue ?? order.scheduledDate,
          projectBookingOrderId: order.orderId,
          bookingItemId: item ? String(item._id) : undefined,
          requesterUid: order.customerUid,
        });

        const transitionedTask = await Task.findByIdAndUpdate(
          sourceConsultationTask._id,
          {
            $set: transitionPatch,
            $unset: {
              startOtp: '',
              journeyStarted: '',
              onTheWayAt: '',
              arrivedAt: '',
              startedAt: '',
              completedAt: '',
              completionSubmittedAt: '',
              completionApprovedAt: '',
              completionProof: '',
              completionNotes: '',
              completionStatus: '',
              cancelledAt: '',
              cancelledById: '',
              cancellationReason: '',
              reviewAt: '',
              firstCompletedAt: '',
            },
          },
          { new: true, runValidators: true },
        );

        if (!transitionedTask) {
          throw new BadRequestError('Failed to transition consultation task into project execution');
        }

        createdTasks.push(transitionedTask);

        try {
          const preferredPartnerUid =
            String(
              sourceConsultationTask.assigneeUid || sourceConsultationTask.partnerUid || '',
            ).trim() || undefined;
          BookingService.scheduleBookNowAutoAssign(transitionedTask, line, order, {
            preferredPartnerUid,
          });
        } catch (autoAssignErr) {
          logger.error(
            '[BookNowAutoAssign] ❌ Failed to schedule auto-assignment (consultation project):',
            autoAssignErr,
          );
        }

        await ServiceQuotation.updateOne(
          { _id: sourceQuotation._id },
          {
            $set: {
              projectTaskId: sourceConsultationTask._id,
              projectPaymentStatus: 'paid',
              updatedAt: new Date(),
            },
          },
        );
        continue;
      }

      let task: InstanceType<typeof Task>;
      try {
        task = await Task.create(taskPayload);
      } catch (error) {
        const duplicateBookingItem =
          item?._id &&
          typeof error === 'object' &&
          error !== null &&
          'code' in error &&
          (error as { code?: unknown }).code === 11000;
        if (!duplicateBookingItem) throw error;
        const existingTask = await Task.findOne({ bookingItemId: String(item._id) });
        if (!existingTask) throw error;
        task = existingTask;
      }
      createdTasks.push(task);

      if (item) {
        if (!item.taskId || !item.taskId.equals(task._id)) {
          item.taskId = task._id;
          await item.save();
        }
        if (task.bookingItemId !== String(item._id)) {
          await Task.findByIdAndUpdate(task._id, { bookingItemId: String(item._id) });
        }
      } else {
        throw new ConflictError('Booking line could not be materialized');
      }

      // Auto-assign off the payment HTTP path — payment callback must return quickly.
      BookingService.scheduleBookNowAutoAssign(task, line, order);

      try {
        schedulePostCreateNotifications(task, {
          uid: order.customerUid,
          mappedCategory: line.categoryLabel,
          categorySlug: line.categorySlug,
          frontendCategory: line.categoryLabel,
        });
      } catch (err: any) {
        logger.error('Failed to trigger post-create notifications for Book Now task', {
          taskId: task._id,
          error: err.message,
        });
      }
    }

    if (!items.some((item) => item.packageScheduleStatus === 'pending')) {
      order.pendingLines = undefined;
    }
    await order.save();

    logger.info('Book Now tasks posted after payment', {
      orderId: order.orderId,
      taskIds: createdTasks.map((task) => task._id),
    });

    return createdTasks;
  }

  static async abandonUnpaidBooking(orderId: string, customerUid: string) {
    return abandonUnpaidBookingOrder(orderId, customerUid);
  }

  static async getOperationsBookingPaymentLinks(params: {
    orderId: string;
    paymentReference: string;
  }) {
    const orderId = String(params.orderId || '').trim();
    const paymentReference = String(params.paymentReference || '').trim();
    if (!orderId || !paymentReference) {
      throw new BadRequestError('Booking order and payment reference are required');
    }
    if (!paymentReference.startsWith('pay_') && !paymentReference.startsWith('escrow_')) {
      throw new BadRequestError('Enter a Razorpay payment ID (pay_...) or Payins escrow ID (escrow_...)');
    }

    const order = await BookingOrder.findOne({ orderId }).exec();
    if (!order) throw new NotFoundError('Booking order not found');
    if (!order.operationsCreated) {
      throw new BadRequestError('Payment can only be linked to operations-created bookings');
    }

    const existingEscrow = paymentReference.startsWith('pay_')
      ? await PaymentClient.getEscrowByRazorpayPaymentId(paymentReference, order.customerUid)
      : await PaymentClient.getEscrowByEscrowId(paymentReference, order.customerUid);
    if (!existingEscrow) return { linkedTasks: [] };

    const metadata =
      existingEscrow.metadata && typeof existingEscrow.metadata === 'object'
        ? existingEscrow.metadata
        : {};
    const linkedTaskIds = [
      String(existingEscrow.taskId || ''),
      ...(Array.isArray(metadata.bookNowLineItems)
        ? metadata.bookNowLineItems.map((item: unknown) =>
            item && typeof item === 'object'
              ? String((item as Record<string, unknown>).taskId || '')
              : '',
          )
        : []),
    ].filter((id, index, ids) => id && ids.indexOf(id) === index);
    const destinationTasks = await Task.find({ bookingOrderId: order.orderId })
      .select('_id')
      .lean();
    const destinationTaskIds = new Set(destinationTasks.map((task) => String(task._id)));
    const sourceFilters: Record<string, unknown>[] = [];
    if (existingEscrow.bookingOrderId && existingEscrow.bookingOrderId !== order.orderId) {
      sourceFilters.push({ bookingOrderId: existingEscrow.bookingOrderId });
    }
    const validLinkedTaskIds = linkedTaskIds.filter(
      (id) => mongoose.isValidObjectId(id) && !destinationTaskIds.has(id),
    );
    if (validLinkedTaskIds.length > 0) {
      sourceFilters.push({ _id: { $in: validLinkedTaskIds } });
    }
    if (sourceFilters.length === 0) return { linkedTasks: [] };

    const linkedTasks = await Task.find({ $or: sourceFilters })
      .select('_id title bookingOrderId')
      .lean();
    return {
      linkedTasks: linkedTasks
        .filter((task) => !destinationTaskIds.has(String(task._id)))
        .map((task) => ({
          taskId: String(task._id),
          title: String(task.title || 'Untitled task'),
          bookingOrderId: String(task.bookingOrderId || ''),
        })),
    };
  }

  static async linkOperationsBookingPayment(params: {
    orderId: string;
    paymentReference: string;
    couponApplied?: boolean;
    reassignExistingTask?: boolean;
    linkedByAdminId: string;
  }) {
    const orderId = String(params.orderId || '').trim();
    const paymentReference = String(params.paymentReference || '').trim();
    if (!orderId || !paymentReference) {
      throw new BadRequestError('Booking order and payment reference are required');
    }
    if (!paymentReference.startsWith('pay_') && !paymentReference.startsWith('escrow_')) {
      throw new BadRequestError('Enter a Razorpay payment ID (pay_...) or Payins escrow ID (escrow_...)');
    }

    const order = await BookingOrder.findOne({ orderId }).exec();
    if (!order) throw new NotFoundError('Booking order not found');
    if (!order.operationsCreated) {
      throw new BadRequestError('Payment can only be linked to operations-created bookings');
    }
    if (order.status === 'cancelled' || order.status === 'refunded') {
      throw new BadRequestError('Payment cannot be linked to a cancelled or refunded booking');
    }

    const tasks = await Task.find({ bookingOrderId: order.orderId }).sort({ createdAt: 1 }).exec();
    if (!tasks.length) {
      throw new BadRequestError('No service tasks were found for this booking');
    }
    const bookingItems = await BookingItem.find({ orderId: order.orderId })
      .select('taskId skuSnapshot')
      .lean();
    const lineItemTaskIds = bookingItems
      .filter((item) => item.taskId)
      .map((item) => ({
        packageSlug: item.skuSnapshot?.slug,
        taskId: String(item.taskId),
      }));
    const existingEscrow = paymentReference.startsWith('pay_')
      ? await PaymentClient.getEscrowByRazorpayPaymentId(
          paymentReference,
          order.customerUid,
        )
      : await PaymentClient.getEscrowByEscrowId(
          paymentReference,
          order.customerUid,
        );
    if (paymentReference.startsWith('escrow_') && !existingEscrow) {
      throw new BadRequestError('Could not load the escrow to verify its current booking');
    }
    if (params.couponApplied === true && !existingEscrow) {
      throw new BadRequestError(
        'Coupon application cannot be verified without the source escrow and redemption',
      );
    }
    const destinationTaskIds = tasks.map((task) => String(task._id));
    const existingEscrowMetadata =
      existingEscrow?.metadata &&
      typeof existingEscrow.metadata === 'object'
        ? existingEscrow.metadata
        : {};
    const existingEscrowTaskIds = [
      String(existingEscrow?.taskId || ''),
      ...(Array.isArray(existingEscrowMetadata.bookNowLineItems)
        ? existingEscrowMetadata.bookNowLineItems.map((item: unknown) =>
            item && typeof item === 'object'
              ? String((item as Record<string, unknown>).taskId || '')
              : '',
          )
        : []),
    ].filter(Boolean);
    const existingEscrowBelongsToDestination = Boolean(
      existingEscrow &&
        (existingEscrow.bookingOrderId === order.orderId ||
          existingEscrowTaskIds.some((id) => destinationTaskIds.includes(id))),
    );
    const paymentReferenceMatchesDestination =
      paymentReference.startsWith('pay_') &&
      order.razorpayPaymentId === paymentReference;
    const destinationHasUnreferencedPaymentState = Boolean(
      !order.paidAt &&
        !order.paymentEscrowId &&
        !order.razorpayOrderId &&
        !order.razorpayPaymentId,
    );
    const destinationHasPaymentConflict = Boolean(
      order.paidAt ||
        ['paid', 'assigning', 'assigned'].includes(order.status) ||
        (order.paymentEscrowId &&
          order.paymentEscrowId !== existingEscrow?.escrowId) ||
        (order.razorpayOrderId &&
          order.razorpayOrderId !== existingEscrow?.razorpayOrderId),
    );
    let destinationEscrow: Record<string, any> | null = null;
    let replaceDestinationEscrowId: string | undefined;
    if (destinationHasPaymentConflict) {
      destinationEscrow = order.paymentEscrowId
        ? await PaymentClient.getEscrowByEscrowId(
            order.paymentEscrowId,
            order.customerUid,
          )
        : await PaymentClient.getEscrowByBookingOrderId(
            order.orderId,
            order.customerUid,
          );
      if (
          Boolean(
            destinationEscrow &&
              existingEscrow &&
              destinationEscrow.escrowId === existingEscrow.escrowId,
          ) ||
          (!destinationEscrow &&
            (existingEscrowBelongsToDestination ||
              paymentReferenceMatchesDestination ||
              (paymentReference.startsWith('pay_') &&
                destinationHasUnreferencedPaymentState)))
      ) {
          destinationEscrow = null;
      } else if (!destinationEscrow) {
          throw new ConflictError(
            'Destination booking payment could not be verified as pending for this customer and task',
          );
      } else {
        const destinationMetadata =
          destinationEscrow.metadata &&
          typeof destinationEscrow.metadata === 'object'
            ? destinationEscrow.metadata
            : {};
        const linkedTaskIds = [
          String(destinationEscrow.taskId || ''),
          ...(Array.isArray(destinationMetadata.bookNowLineItems)
            ? destinationMetadata.bookNowLineItems.map((item: unknown) =>
                item && typeof item === 'object'
                  ? String((item as Record<string, unknown>).taskId || '')
                  : '',
              )
            : []),
        ].filter(Boolean);
        const paymentData =
          destinationEscrow.razorpayPaymentData &&
          typeof destinationEscrow.razorpayPaymentData === 'object'
            ? destinationEscrow.razorpayPaymentData
            : {};
        if (
          destinationEscrow.posterUid !== order.customerUid ||
          destinationEscrow.status !== 'pending' ||
          destinationEscrow.paymentStatus !== 'pending' ||
          destinationEscrow.refundedAt ||
          Number(paymentData.amount_refunded || 0) > 0 ||
          destinationEscrow.currency?.toUpperCase() !== 'INR' ||
          Math.round(Number(destinationEscrow.amountInRupees) * 100) !==
            Math.round(Number(order.total) * 100) ||
          !linkedTaskIds.some((id) => destinationTaskIds.includes(id)) ||
          (destinationEscrow.bookingOrderId &&
            destinationEscrow.bookingOrderId !== order.orderId)
        ) {
          throw new ConflictError(
            'Destination booking payment is not pending for this customer and task',
          );
        }
        replaceDestinationEscrowId = String(destinationEscrow.escrowId);
      }
    }
    let sourceOrder: typeof order | null = null;
    let sourceTasksForReassignment: Array<{ _id: unknown }> = [];
    let allowVerifiedSourceAssociation = false;
    let allowOrphanedCapturedPayment = false;
    const sourceEscrowIsPending =
      existingEscrow?.status === 'pending' &&
      existingEscrow?.paymentStatus === 'pending';
    const sourceEscrowIsCaptured =
      existingEscrow?.status === 'held' &&
      existingEscrow?.paymentStatus === 'captured';
    if (
      existingEscrow &&
      (sourceEscrowIsPending || sourceEscrowIsCaptured) &&
      existingEscrow.bookingOrderId !== order.orderId &&
      !destinationTaskIds.includes(String(existingEscrow.taskId || ''))
    ) {
      if (
        ['cancelled', 'refunded'].includes(order.status) ||
        (destinationHasPaymentConflict && !destinationEscrow &&
          order.paymentEscrowId &&
          order.paymentEscrowId !== existingEscrow.escrowId)
      ) {
        throw new ConflictError('Destination booking already has a payment or is not eligible');
      }

      const sourceOrderFilters: Record<string, unknown>[] = [
        { paymentEscrowId: existingEscrow.escrowId },
      ];
      const sourceMetadata =
        existingEscrow.metadata &&
        typeof existingEscrow.metadata === 'object'
          ? existingEscrow.metadata
          : {};
      const sourceLineItemTaskIds = Array.isArray(sourceMetadata.bookNowLineItems)
        ? sourceMetadata.bookNowLineItems
            .map((item: unknown) =>
              item && typeof item === 'object'
                ? String((item as Record<string, unknown>).taskId || '').trim()
                : '',
            )
            .filter(Boolean)
        : [];
      const sourceTaskIds = [
        String(existingEscrow.taskId || '').trim(),
        ...sourceLineItemTaskIds,
      ]
        .filter(
          (taskId, index, all) =>
            taskId &&
            !destinationTaskIds.includes(taskId) &&
            !taskId.startsWith('booknow-pending-') &&
            all.indexOf(taskId) === index,
        );
      const sourcePendingOrderId = String(existingEscrow.taskId || '').startsWith(
        'booknow-pending-',
      )
        ? String(existingEscrow.taskId).slice('booknow-pending-'.length)
        : '';
      const sourceBookingOrderIds = [
        existingEscrow.bookingOrderId,
        sourcePendingOrderId,
      ].filter(
        (id): id is string => Boolean(id) && id !== order.orderId,
      );
      if (
        existingEscrow.bookingOrderId &&
        existingEscrow.bookingOrderId !== order.orderId
      ) {
        sourceOrderFilters.push({ orderId: existingEscrow.bookingOrderId });
      }
      if (sourcePendingOrderId && sourcePendingOrderId !== order.orderId) {
        sourceOrderFilters.push({ orderId: sourcePendingOrderId });
      }
      const sourceOrders = await BookingOrder.find({
        orderId: { $ne: order.orderId },
        $or: sourceOrderFilters,
      })
        .limit(2)
        .exec();
      if (sourceOrders.length > 1) {
        throw new ConflictError('Pending payment is referenced by multiple bookings');
      }
      sourceOrder = sourceOrders[0] || null;
      const validSourceTaskIds = sourceTaskIds.filter((id) =>
        mongoose.isValidObjectId(id),
      );
      if (validSourceTaskIds.length !== sourceTaskIds.length) {
        throw new ConflictError(
          'Original payment task could not be verified for reassignment',
        );
      }
      const sourceTaskFilters: Record<string, unknown>[] = [];
      if (sourceBookingOrderIds.length > 0) {
        sourceTaskFilters.push({
          bookingOrderId: { $in: sourceBookingOrderIds },
        });
      }
      if (validSourceTaskIds.length > 0) {
        sourceTaskFilters.push({
          _id: {
            $in: validSourceTaskIds.map(
              (id) => new mongoose.Types.ObjectId(id),
            ),
          },
        });
      }
      if (sourceTaskFilters.length > 0) {
        sourceTasksForReassignment = await Task.find({ $or: sourceTaskFilters })
          .select('_id')
          .lean();
        if (sourceTasksForReassignment.length > 0 && !params.reassignExistingTask) {
          throw new ConflictError(
            'Original payment is still linked to an existing service task and cannot be reassigned',
          );
        }
      }
      if (sourceOrder) {
        if (sourceEscrowIsCaptured && !params.reassignExistingTask) {
          throw new ConflictError(
            'Captured payment is still linked to an existing booking and cannot be moved',
          );
        }
        if (
          sourceOrder.customerUid !== order.customerUid ||
          ['cancelled', 'refunded'].includes(sourceOrder.status) ||
          (sourceEscrowIsCaptured &&
            Math.round(Number(sourceOrder.total) * 100) !==
              Math.round(Number(existingEscrow.amountInRupees) * 100)) ||
          (!(sourceEscrowIsCaptured && params.reassignExistingTask) &&
            (sourceOrder.paidAt ||
              ['paid', 'assigning', 'assigned'].includes(sourceOrder.status))) ||
          (sourceOrder.paymentEscrowId &&
            sourceOrder.paymentEscrowId !== existingEscrow.escrowId)
        ) {
          throw new ConflictError(
            'Payment can only be moved from a matching booking for the same customer',
          );
        }
        allowVerifiedSourceAssociation = true;
        allowOrphanedCapturedPayment =
          sourceEscrowIsCaptured &&
          params.reassignExistingTask === true &&
          sourceTasksForReassignment.length > 0;
      } else {
        const hasMissingSourceBooking =
          Boolean(
            existingEscrow.bookingOrderId &&
              existingEscrow.bookingOrderId !== order.orderId,
          ) || Boolean(sourcePendingOrderId && sourcePendingOrderId !== order.orderId);
        const hasMissingSourceTask = sourceTaskIds.length > 0;
        if (!hasMissingSourceBooking && !hasMissingSourceTask) {
          throw new ConflictError(
            'Payment has no verifiable source booking or orphaned task association',
          );
        }
        allowVerifiedSourceAssociation = sourceEscrowIsPending;
        allowOrphanedCapturedPayment = true;
      }
    }

    let escrowResult: {
      success: boolean;
      escrow?: Record<string, any>;
      order?: { id?: string };
      error?: string;
    };

    if (paymentReference.startsWith('escrow_') || existingEscrow) {
      const linkedEscrow = await PaymentClient.linkExistingOperationsBookingEscrow({
        escrowId: paymentReference.startsWith('pay_')
          ? paymentReference
          : existingEscrow?.escrowId || paymentReference,
        taskId: String(tasks[0]._id),
        bookingOrderId: order.orderId,
        posterUid: order.customerUid,
        linkedByAdminId: params.linkedByAdminId,
        expectedAmountInPaise: Math.round(Number(order.total) * 100),
        couponApplied: params.couponApplied,
        allowVerifiedSourceAssociation,
        allowOrphanedCapturedPayment,
        replaceDestinationEscrowId,
        destinationTaskIds,
        expectedCurrentBookingOrderId: existingEscrow?.bookingOrderId ?? null,
        expectedCurrentTaskId: existingEscrow?.taskId,
        lineItemTaskIds,
      });
      if (!linkedEscrow.success || !linkedEscrow.escrow?.escrowId) {
        throw new BadRequestError(
          linkedEscrow.error || 'Failed to link payment to this booking',
        );
      }
      if (sourceOrder && existingEscrow) {
        const detachResult = await BookingOrder.updateOne(
          {
            _id: sourceOrder._id,
            customerUid: order.customerUid,
            ...(sourceEscrowIsCaptured
              ? {
                  paymentEscrowId: existingEscrow.escrowId,
                  status: { $nin: ['cancelled', 'refunded'] },
                }
              : {
                  total: sourceOrder.total,
                  status: { $nin: ['paid', 'assigning', 'assigned', 'cancelled', 'refunded'] },
                }),
            $and: [
              ...(sourceEscrowIsCaptured
                ? []
                : [{ $or: [{ paidAt: { $exists: false } }, { paidAt: null }] }]),
              {
                $or: [
                  { paymentEscrowId: existingEscrow.escrowId },
                  { paymentEscrowId: { $exists: false } },
                  { paymentEscrowId: null },
                ],
              },
            ],
          },
          {
            $unset: {
              paymentEscrowId: 1,
              razorpayOrderId: 1,
              razorpayPaymentId: 1,
              paymentStatus: 1,
              escrowStatus: 1,
              ...(sourceEscrowIsCaptured ? { paidAt: 1 } : {}),
            },
            ...(sourceEscrowIsCaptured || sourceOrder.status === 'payment_processing'
              ? { $set: { status: 'awaiting_payment' } }
              : {}),
          },
        );
        if (detachResult.matchedCount !== 1) {
          throw new ConflictError(
            'Original booking changed during reassignment; refresh before retrying',
          );
        }
      }
      if (sourceEscrowIsCaptured && params.reassignExistingTask) {
        const sourceTaskIds = sourceTasksForReassignment
          .map((task) => String(task._id))
          .filter((taskId) => !destinationTaskIds.includes(taskId));
        if (sourceTaskIds.length > 0) {
          await Task.updateMany(
            { _id: { $in: sourceTaskIds }, operationsCreated: true },
            { $set: { operationsPaymentStatus: 'pending' } },
          );
        }
      }
      escrowResult = {
        success: linkedEscrow.success,
        escrow: linkedEscrow.escrow,
        order: { id: linkedEscrow.escrow?.razorpayOrderId },
        error: linkedEscrow.error,
      };
    } else {
      const profile = await ProfileUtils.getByProfileId(order.customerProfileId, 'email phone');
      if (!profile) {
        throw new BadRequestError('Could not load the customer profile to verify payment');
      }

      const verification = await PaymentClient.verifyCapturedBookingPayment({
        bookingOrderId: order.orderId,
        posterUid: order.customerUid,
        amount: Number(order.total),
        razorpayPaymentId: paymentReference,
        allowedTaskIds: tasks.map((task) => String(task._id)),
        expectedCustomerEmail: profile.email ? String(profile.email) : undefined,
        expectedCustomerPhone: profile.phone ? String(profile.phone) : undefined,
      });
      if (!verification.success) {
        throw new BadRequestError(
          verification.error || 'Captured payment could not be verified',
        );
      }

      escrowResult = await PaymentClient.createBookingEscrowFromCapturedPayment({
        taskId: String(tasks[0]._id),
        bookingOrderId: order.orderId,
        posterUid: order.customerUid,
        amount: Number(order.total),
        allowedTaskIds: tasks.map((task) => String(task._id)),
        taskAmount: Number(order.subtotal),
        taskCategory: String(tasks[0].category || ''),
        metadata: {
          bookingOrderId: order.orderId,
          bookingMode: 'book_now',
          taskTitle:
            tasks.length === 1 ? tasks[0].title : `Book Now (${tasks.length} services)`,
          operationsCreated: true,
          operationsCreatedBy: order.operationsCreatedBy || params.linkedByAdminId,
          operationsPaymentLinkedBy: params.linkedByAdminId,
          itemCount: tasks.length,
          skuSlugs: bookingItems
            .map((item) => item.skuSnapshot?.slug)
            .filter((slug): slug is string => Boolean(slug)),
        },
        razorpayPaymentId: paymentReference,
        expectedCustomerEmail: profile.email ? String(profile.email) : undefined,
        expectedCustomerPhone: profile.phone ? String(profile.phone) : undefined,
      });
    }
    if (!escrowResult.success || !escrowResult.escrow?.escrowId) {
      throw new BadRequestError(
        escrowResult.error || 'Failed to link captured payment to this booking',
      );
    }

    const primaryTask = tasks[0];
    if (paymentReference.startsWith('pay_')) {
      const linkResult = await PaymentClient.linkTaskToBookingEscrow({
        escrowId: escrowResult.escrow.escrowId,
        taskId: String(primaryTask._id),
        bookingOrderId: order.orderId,
        lineItemTaskIds,
      });
      if (!linkResult.success) {
        throw new BadRequestError(
          linkResult.error || 'Payment was captured but could not be linked to the booking tasks',
        );
      }
    }

    const paymentIsCaptured =
      escrowResult.escrow.paymentStatus === 'captured' &&
      ['held', 'released'].includes(String(escrowResult.escrow.status));
    order.paymentEscrowId = escrowResult.escrow.escrowId;
    order.razorpayOrderId =
      escrowResult.order?.id || escrowResult.escrow.razorpayOrderId;
    order.razorpayPaymentId =
      escrowResult.escrow.razorpayPaymentId ||
      (paymentReference.startsWith('pay_') ? paymentReference : undefined);
    order.paymentStatus = String(escrowResult.escrow.paymentStatus || 'pending');
    order.escrowStatus = String(escrowResult.escrow.status || 'pending');
    const sourceMetadata =
      existingEscrow?.metadata &&
      typeof existingEscrow.metadata === 'object'
        ? existingEscrow.metadata
        : {};
    if (sourceMetadata.couponCode) {
      order.couponCode = String(sourceMetadata.couponCode);
      order.couponId = sourceMetadata.couponId
        ? String(sourceMetadata.couponId)
        : null;
      order.couponDiscount =
        sourceMetadata.couponDiscount != null
          ? Number(sourceMetadata.couponDiscount)
          : null;
      order.totalBeforeCoupon =
        sourceMetadata.totalBeforeCoupon != null
          ? Number(sourceMetadata.totalBeforeCoupon)
          : Number(order.total);
      order.totalAfterCoupon =
        sourceMetadata.totalAfterCoupon != null
          ? Number(sourceMetadata.totalAfterCoupon)
          : null;
      const breakdown =
        sourceMetadata.amountBreakdown &&
        typeof sourceMetadata.amountBreakdown === 'object'
          ? (sourceMetadata.amountBreakdown as Record<string, unknown>)
          : {};
      const finalPayable =
        breakdown.finalPayableAmount != null
          ? Number(breakdown.finalPayableAmount)
          : Number(sourceMetadata.totalAfterCoupon);
      if (Number.isFinite(finalPayable)) {
        order.total = finalPayable;
      }
      if (Number.isFinite(Number(breakdown.gst))) {
        order.gst = Number(breakdown.gst);
      }
      if (Number.isFinite(Number(breakdown.taskAmount))) {
        order.subtotal = Number(breakdown.taskAmount);
      }
    }
    if (paymentIsCaptured) {
      order.paidAt = order.paidAt || new Date();
      if (['awaiting_payment', 'draft', 'payment_processing'].includes(order.status)) {
        order.status = tasks.every((task) => Boolean(task.assigneeUid))
          ? 'assigned'
          : 'assigning';
      }
    } else {
      order.paidAt = undefined;
      order.status = 'awaiting_payment';
    }
    await order.save();

    await Task.updateMany(
      { bookingOrderId: order.orderId, operationsCreated: true },
      {
        $set: {
          operationsPaymentStatus: paymentIsCaptured ? 'paid' : 'pending',
        },
      },
    );

    if (primaryTask.assigneeUid) {
      const attachResult = await PaymentClient.attachPerformerToEscrow({
        escrowId: escrowResult.escrow.escrowId,
        performerUid: primaryTask.assigneeUid,
      });
      if (!attachResult.success) {
        logger.warn('Operations booking payment linked but assigned performer could not be attached', {
          orderId: order.orderId,
          escrowId: escrowResult.escrow.escrowId,
          error: attachResult.error,
        });
      }
    }

    return {
      order,
      escrow: escrowResult.escrow,
      tasks: await Task.find({ bookingOrderId: order.orderId }).exec(),
    };
  }

  static async getSlotAvailability(
    date: string,
    city: string,
    opts?: {
      durationMinutes?: number;
      availabilityMode?: 'hourly' | 'standard';
      area?: string;
      /** Hourly: the booked address's own area / formatted address (no snapping). */
      serviceArea?: string;
      serviceAddress?: string;
      state?: string;
      lat?: number;
      lng?: number;
      preferredHelperGender?: 'any' | 'male' | 'female';
      requiredPartnerCategory?: string;
      categorySlug?: string;
      skuSlug?: string;
    },
  ) {
    const durationMinutes =
      Number.isFinite(Number(opts?.durationMinutes)) && Number(opts?.durationMinutes) > 0
        ? Math.round(Number(opts?.durationMinutes))
        : 30;
    const lat = Number(opts?.lat);
    const lng = Number(opts?.lng);
    let requiredPartnerCategory = opts?.requiredPartnerCategory;
    if (opts?.skuSlug) {
      if (!opts.categorySlug) {
        throw new BadRequestError('categorySlug is required for package availability');
      }
      const { sku, content } = await CatalogService.getSkuDetail(
        opts.skuSlug,
        opts.categorySlug,
      );
      if (Number(content?.packageConfig?.visitCount || 1) <= 1) {
        throw new BadRequestError('This service is not configured as a maintenance package');
      }
      requiredPartnerCategory =
        String(sku.partnerCategoryId || sku.taskCategory || '').trim().toLowerCase() ||
        undefined;
      if (!requiredPartnerCategory) {
        throw new BadRequestError(
          'This maintenance package is not linked to an operational service category',
        );
      }
    }
    const hourlySlotSettings =
      opts?.availabilityMode === 'hourly'
        ? await HourlyHelperLocationAvailabilityService.getSlotSettingsForAddress({
            areaName: opts.serviceArea || opts.area,
            cityName: city,
            stateName: opts.state,
            address: opts.serviceAddress,
          })
        : undefined;
    if (hourlySlotSettings?.mode === 'managed_schedule') {
      const occupied = await getOccupiedBookNowSlots(date, city, undefined, {
        lat: Number.isFinite(lat) ? lat : undefined,
        lng: Number.isFinite(lng) ? lng : undefined,
      });
      return {
        date: String(date || '').trim(),
        city: String(city || '').trim(),
        ...occupied,
        partnerCapacityBySlot: buildHourlyScheduleCapacity({
          date: String(date || '').trim(),
          durationMinutes,
          settings: hourlySlotSettings,
        }),
      };
    }
    const shouldCalculatePartnerCapacity =
      opts?.availabilityMode === 'hourly' ||
      Boolean(requiredPartnerCategory);
    const hourlyEligibleHelpersPromise =
      shouldCalculatePartnerCapacity &&
      opts?.availabilityMode === 'hourly' &&
      (opts.serviceAddress || opts.serviceArea)
        ? HourlyHelperAvailabilityService.findEligibleHelpers(
            buildHourlyServiceAreaCandidates({
              area: opts.serviceArea,
              city,
              address: opts.serviceAddress,
            }),
          )
        : undefined;
    const occupiedPromise = getOccupiedBookNowSlots(date, city, undefined, {
      lat: Number.isFinite(lat) ? lat : undefined,
      lng: Number.isFinite(lng) ? lng : undefined,
    });
    const partnerCapacityPromise = shouldCalculatePartnerCapacity
      ? (async () => {
          const eligibleHourlyHelpers = await hourlyEligibleHelpersPromise;
          return getPartnerCapacityForSlots(date, city, durationMinutes, {
            area: opts?.area,
            lat: Number.isFinite(lat) ? lat : undefined,
            lng: Number.isFinite(lng) ? lng : undefined,
            hourlyHelper: opts?.availabilityMode === 'hourly',
            preferredHelperGender: opts?.preferredHelperGender,
            requiredPartnerCategory,
            eligibleHourlyHelpers,
          });
        })()
      : Promise.resolve({});
    const [occupied, partnerCapacityBySlot] = await Promise.all([
      occupiedPromise,
      partnerCapacityPromise,
    ]);
    return {
      date: String(date || '').trim(),
      city: String(city || '').trim(),
      ...occupied,
      partnerCapacityBySlot,
    };
  }

  static async getRescheduleEligibility(orderId: string, customerUid: string) {
    const order = await BookingOrder.findOne({ orderId }).select(
      'orderId customerUid status address scheduledDate scheduledTimeStart scheduledTimeEnd timeSlot rescheduleCount bookingKind serviceType consultationMeta fulfillmentType total',
    );
    if (!order) throw new NotFoundError('Booking not found');
    if (order.customerUid !== customerUid) throw new ForbiddenError('Not your booking');

    const items = await BookingItem.find({ orderId, status: { $ne: 'cancelled' } })
      .select('taskId skuSnapshot serviceFlowType bookingKind serviceType consultationMeta lineTotal durationMinutes')
      .lean();
    const taskIds = items.map((item) => item.taskId).filter(Boolean);
    const tasks = taskIds.length
      ? await Task.find({ _id: { $in: taskIds } })
              .select('status assigneeId assigneeUid executionPhase startedAt arrivedAt estimatedDuration')
          .lean()
      : [];
    const hourlyItems = items.filter(isHourlyBookingItem);
            const durationMinutes = resolveStoredBookingDuration(items, tasks);
    const rescheduleCount = Number(order.rescheduleCount || 0);
    const remainingReschedules = Math.max(0, MAX_ONE_TIME_RESCHEDULES - rescheduleCount);
    const scheduledAt = resolveScheduledAt({
      scheduledDate: order.scheduledDate,
      scheduledTimeStart: order.scheduledTimeStart,
    });

    if (!['paid', 'assigning', 'assigned'].includes(String(order.status || '').toLowerCase())) {
      return {
        allowed: false,
        chargeRequired: false,
        reasonCode: 'STATUS_BLOCKED',
        partnerState: 'unassigned',
        message: `Cannot reschedule booking in status ${order.status}`,
        rescheduleCount,
        rescheduleLimit: MAX_ONE_TIME_RESCHEDULES,
        remainingReschedules,
        maxReschedules: MAX_ONE_TIME_RESCHEDULES,
      };
    }
    if (rescheduleCount >= MAX_ONE_TIME_RESCHEDULES) {
      return {
        allowed: false,
        chargeRequired: false,
        reasonCode: 'RESCHEDULE_LIMIT_REACHED',
        partnerState: 'unassigned',
        message: 'This booking has already been rescheduled twice. Please contact support.',
        rescheduleCount,
        rescheduleLimit: MAX_ONE_TIME_RESCHEDULES,
        remainingReschedules,
        maxReschedules: MAX_ONE_TIME_RESCHEDULES,
      };
    }
    if (hourlyItems.length > 1) {
      return {
        allowed: false,
        chargeRequired: false,
        reasonCode: 'MULTI_DAY_HOURLY_UNSUPPORTED',
        partnerState: 'unassigned',
        message: 'Multi-day Hourly bookings cannot be rescheduled yet. Please contact support.',
        rescheduleCount,
        rescheduleLimit: MAX_ONE_TIME_RESCHEDULES,
        remainingReschedules,
        maxReschedules: MAX_ONE_TIME_RESCHEDULES,
        durationMinutes,
      };
    }
    const tasksById = new Map(tasks.map((task) => [String(task._id), task]));
    const evaluatedLines = items.length
      ? items.map((item) => {
          const linkedTask = item.taskId ? tasksById.get(String(item.taskId)) : null;
          const partnerState = resolveReschedulePartnerState({
            assigneeId: linkedTask?.assigneeId,
            assigneeUid: linkedTask?.assigneeUid,
            executionPhase: linkedTask?.executionPhase,
            startedAt: linkedTask?.startedAt,
            arrivedAt: linkedTask?.arrivedAt,
            status: linkedTask?.status,
          });
          const isHourlyLine = Boolean(
            item.durationMinutes && Number(item.durationMinutes) > 0 &&
            String(item.skuSnapshot?.categorySlug || '').trim().toLowerCase() === 'hourly-helper',
          );
          return evaluateBookingLineReschedulePolicy({
            kind:
              String(item.bookingKind || order.bookingKind || '').trim().toLowerCase() === 'consultation'
                ? 'consultation'
                : isHourlyLine || String(order.fulfillmentType || '').trim().toLowerCase() === 'instant'
                  ? 'hourly'
                  : 'standard',
            partnerState,
            scheduledAt,
            categorySlug: item.skuSnapshot?.categorySlug,
            serviceType: item.serviceType || order.serviceType,
            bookingKind: item.bookingKind || order.bookingKind,
            consultationFee:
              item.consultationMeta?.consultationFee ??
              order.consultationMeta?.consultationFee ??
              null,
            lineTotal: Number(item.lineTotal || 0),
          });
        })
      : [
          evaluateBookingLineReschedulePolicy({
            kind:
              String(order.bookingKind || '').trim().toLowerCase() === 'consultation'
                ? 'consultation'
                : String(order.fulfillmentType || '').trim().toLowerCase() === 'instant'
                  ? 'hourly'
                  : 'standard',
            partnerState: resolveReschedulePartnerState({
              assigneeId: undefined,
              assigneeUid: undefined,
              executionPhase: undefined,
              startedAt: undefined,
              arrivedAt: undefined,
              status: order.status,
            }),
            scheduledAt,
            serviceType: order.serviceType,
            bookingKind: order.bookingKind,
            consultationFee: order.consultationMeta?.consultationFee ?? null,
            lineTotal: Number(order.total || 0),
          }),
        ];

    const blockedDecision = evaluatedLines.find((decision) => !decision.allowed);
    const mostSeverePartnerState = evaluatedLines.reduce<ReschedulePartnerState>(
      (current, decision) =>
        partnerStateSeverity(decision.partnerState) > partnerStateSeverity(current)
          ? decision.partnerState
          : current,
      'unassigned',
    );
    const totalChargeAmount = evaluatedLines.reduce(
      (sum, decision) => sum + Number(decision.chargeAmount || 0),
      0,
    );
    const leadDecision =
      blockedDecision ||
      evaluatedLines.find((decision) => decision.partnerState === 'on_the_way') ||
      evaluatedLines.find((decision) => decision.chargeRequired) ||
      evaluatedLines[0];

    return {
      allowed: !blockedDecision,
      chargeRequired: !blockedDecision && totalChargeAmount > 0,
      chargeAmount: !blockedDecision && totalChargeAmount > 0 ? totalChargeAmount : undefined,
      reasonCode: leadDecision.reasonCode,
      partnerState: mostSeverePartnerState,
      policyWindowLabel: leadDecision.policyWindowLabel,
      message: blockedDecision
        ? blockedDecision.message
        : totalChargeAmount > 0
          ? `Existing cancellation charge applies: ₹${totalChargeAmount.toLocaleString('en-IN')}.`
          : leadDecision.message,
      rescheduleCount,
      rescheduleLimit: MAX_ONE_TIME_RESCHEDULES,
      remainingReschedules,
      maxReschedules: MAX_ONE_TIME_RESCHEDULES,
      durationMinutes,
      currentScheduledDate: formatScheduleDateKey(order.scheduledDate),
      currentScheduledTimeStart: order.scheduledTimeStart,
      currentScheduledTimeEnd: order.scheduledTimeEnd,
    };
  }

  static async getRescheduleSlots(orderId: string, customerUid: string, date: string) {
    const eligibility = await BookingService.getRescheduleEligibility(orderId, customerUid);
    if (!eligibility.allowed) {
      throw new BadRequestError(eligibility.message || 'This booking cannot be rescheduled');
    }
    const order = await BookingOrder.findOne({
      orderId,
    }).select('customerUid address scheduledDate scheduledTimeStart').lean();
    if (!order) throw new NotFoundError('Booking not found');
    if (order.customerUid !== customerUid) throw new ForbiddenError('Not your booking');

    const dateKey = String(date || '').trim();
    parseCalendarDate(dateKey);
    const items = await BookingItem.find({ orderId, status: { $ne: 'cancelled' } })
      .select('taskId skuSnapshot durationMinutes')
      .lean();
    const taskIds = items.map((item) => item.taskId).filter(Boolean);
    const assignedTasks = taskIds.length
      ? await Task.find({ _id: { $in: taskIds } }).select('assigneeUid estimatedDuration').lean()
      : [];
    const requiredPartnerUid = Array.from(
      new Set(assignedTasks.map((task) => String(task.assigneeUid || '').trim()).filter(Boolean)),
    );
    if (requiredPartnerUid.length > 1) {
      throw new BadRequestError('Multi-day Hourly bookings cannot be rescheduled yet. Please contact support.');
    }
    const hourly = items.some(isHourlyBookingItem);
    const durationMinutes = resolveStoredBookingDuration(items, assignedTasks);
    const currentBookingDateKey = formatScheduleDateKey(order.scheduledDate);
    const normalizedCurrentBookingSlot = normalizeBookNowSlotLabel(String(order.scheduledTimeStart || ''));
    const slotStarts = hourly ? HOURLY_RESCHEDULE_SLOT_STARTS : RESCHEDULE_SLOT_STARTS;
    const now = new Date();
    const hourlySlotSettings = hourly
      ? await HourlyHelperLocationAvailabilityService.getSlotSettingsForAddress({
          areaName: resolveHourlyBookingAreaForCapacity(order.address),
          cityName: order.address.city,
          stateName: order.address.state,
          address: order.address.line1,
        })
      : undefined;

    // No partner capacity check for rescheduling — show all time slots so
    // the customer can pick any time. Partner assignment happens separately.
    const slots = slotStarts.map((start) => {
      const normalized = normalizeBookNowSlotLabel(start);
      // Only block: (1) already-past slots today, (2) the exact current booking slot
      const isSameDateAndSlot =
        dateKey === currentBookingDateKey &&
        normalizedCurrentBookingSlot !== '' &&
        normalized === normalizedCurrentBookingSlot;
      const managedScheduleUnavailable =
        hourlySlotSettings?.mode === 'managed_schedule' &&
        !isHourlySlotAllowedBySettings({
          date: dateKey,
          slot: normalized,
          durationMinutes,
          settings: hourlySlotSettings,
        });
      const timeUnavailable = !isRescheduleSlotTimeAllowed({
        date: dateKey,
        scheduledTimeStart: normalized,
        hourly,
        now,
      });
      const unavailable =
        timeUnavailable ||
        isSameDateAndSlot ||
        managedScheduleUnavailable ||
        (hourly && (() => {
          try {
            assertHourlyScheduledSlotWithinOperatingHours({
              scheduledTimeStart: normalized,
              durationMinutes,
            });
            return false;
          } catch {
            return true;
          }
        })());
      return {
        id: normalized,
        label: normalized,
        startTime: normalized,
        endTime: hourly
          ? resolveRescheduleEndTime(normalized, durationMinutes) || ''
          : defaultSlotEnd(normalized),
        available: !unavailable,
      };
    });

    return { date: dateKey, slots };
  }

  static async rescheduleOrder(
    orderId: string,
    customerUid: string,
    params: {
      scheduledDate?: string;
      scheduledTimeStart?: string;
      scheduledTimeEnd?: string;
      reason?: string;
    },
  ) {
    const eligibility = await BookingService.getRescheduleEligibility(orderId, customerUid);
    if (!eligibility.allowed) {
      throw new BadRequestError(eligibility.message || 'This booking cannot be rescheduled');
    }

    const dateKey = String(params.scheduledDate || '').trim();
    const scheduledDate = parseCalendarDate(dateKey);
    const scheduledTimeStart = normalizeBookNowSlotLabel(String(params.scheduledTimeStart || '').trim());
    if (!scheduledTimeStart) throw new BadRequestError('scheduledTimeStart is required');
    const initialOrder = await BookingOrder.findOne({ orderId });
    if (!initialOrder) throw new NotFoundError('Booking not found');
    if (initialOrder.customerUid !== customerUid) throw new ForbiddenError('Not your booking');

    const initialItems = await BookingItem.find({ orderId, status: { $ne: 'cancelled' } })
      .select('taskId skuSnapshot durationMinutes packageGroupId')
      .lean();
    if (initialItems.some((item) => Boolean(item.packageGroupId))) {
      throw new BadRequestError(
        'Maintenance package visits must be rescheduled individually.',
      );
    }
    const hourly = initialItems.some(isHourlyBookingItem);
    if (hourly && initialItems.length > 1) {
      throw new BadRequestError('Multi-day Hourly bookings cannot be rescheduled yet. Please contact support.');
    }
    const initialTaskIds = initialItems.map((item) => item.taskId).filter(Boolean);
    const initialTasks = initialTaskIds.length
      ? await Task.find({ _id: { $in: initialTaskIds } }).select('assigneeUid estimatedDuration').lean()
      : [];
    const durationMinutes = resolveStoredBookingDuration(initialItems, initialTasks);
    const assignedUids = Array.from(
      new Set(initialTasks.map((task) => String(task.assigneeUid || '').trim()).filter(Boolean)),
    );
    if (assignedUids.length > 1) {
      throw new BadRequestError('Bookings with multiple assigned helpers cannot be rescheduled yet.');
    }
    const timeSlot = deriveBookNowTimeSlot(scheduledTimeStart);
    const scheduledTimeEnd = hourly
      ? resolveRescheduleEndTime(scheduledTimeStart, durationMinutes) || ''
      : String(params.scheduledTimeEnd || '').trim() || defaultSlotEnd(scheduledTimeStart);
    if (!scheduledTimeEnd) throw new BadRequestError('Could not resolve the new end time');
    const hourlySlotSettings = hourly
      ? await HourlyHelperLocationAvailabilityService.getSlotSettingsForAddress({
          areaName: resolveHourlyBookingAreaForCapacity(initialOrder.address),
          cityName: initialOrder.address.city,
          stateName: initialOrder.address.state,
          address: initialOrder.address.line1,
        })
      : undefined;
    if (hourly) {
      assertHourlyScheduledSlotWithinOperatingHours({ scheduledTimeStart, durationMinutes });
      if (
        hourlySlotSettings?.mode === 'managed_schedule' &&
        !isHourlySlotAllowedBySettings({
          date: dateKey,
          slot: scheduledTimeStart,
          durationMinutes,
          settings: hourlySlotSettings,
        })
      ) {
        throw new BadRequestError(
          'This Hourly Helper slot is outside the configured booking range or block period. Please choose another slot.',
        );
      }
    }

    const lat = Number(initialOrder.address?.coordinates?.[1]);
    const lng = Number(initialOrder.address?.coordinates?.[0]);
    if (hourlySlotSettings?.mode !== 'managed_schedule') {
      await assertRescheduleSlotAvailable({
        date: dateKey,
        city: initialOrder.address.city,
        scheduledTimeStart,
        timeSlot,
        durationMinutes,
        availabilityMode: hourly ? 'hourly' : 'standard',
        area: resolveBookingAreaForCapacity(initialOrder.address),
        lat: Number.isFinite(lat) ? lat : undefined,
        lng: Number.isFinite(lng) ? lng : undefined,
        requiredPartnerUid: assignedUids[0],
        excludeOrderId: orderId,
        excludeTaskIds: initialTaskIds.map(String),
        preferredHelperGender: initialOrder.preferredHelperGender,
      });
    }

    if (
      formatScheduleDateKey(initialOrder.scheduledDate) === dateKey &&
      normalizeBookNowSlotLabel(String(initialOrder.scheduledTimeStart || '')) === scheduledTimeStart
    ) {
      throw new BadRequestError('The new slot is the same as the current booking slot');
    }

    let updatedOrder: InstanceType<typeof BookingOrder> | null = null;
    let updatedItems: InstanceType<typeof BookingItem>[] = [];
    const session = await mongoose.startSession();
    try {
      await session.withTransaction(async (transactionSession) => {
        const order = await BookingOrder.findOne({ orderId, customerUid }).session(transactionSession);
        if (!order) throw new NotFoundError('Booking not found');
        if (!['paid', 'assigning', 'assigned'].includes(String(order.status || '').toLowerCase())) {
          throw new BadRequestError(`Cannot reschedule booking in status ${order.status}`);
        }
        const currentCount = Number(order.rescheduleCount || 0);
        if (currentCount >= MAX_ONE_TIME_RESCHEDULES) {
          throw new BadRequestError('This booking has already been rescheduled twice. Please contact support.');
        }
        if (
          formatScheduleDateKey(order.scheduledDate) === dateKey &&
          normalizeBookNowSlotLabel(String(order.scheduledTimeStart || '')) === scheduledTimeStart
        ) {
          throw new BadRequestError('The new slot is the same as the current booking slot');
        }

        const items = await BookingItem.find({ orderId, status: { $ne: 'cancelled' } })
          .session(transactionSession);
        if (hourly && items.length > 1) {
          throw new BadRequestError('Multi-day Hourly bookings cannot be rescheduled yet. Please contact support.');
        }
        const transactionTaskIds = items.map((item) => item.taskId).filter(Boolean);
        const transactionTasks = transactionTaskIds.length
          ? await Task.find({ _id: { $in: transactionTaskIds } })
              .select(
                'assigneeUid estimatedDuration status executionPhase startedAt arrivedAt scheduledDate scheduledTimeStart scheduledTimeEnd timeSlot originalScheduledDate',
              )
              .session(transactionSession)
              .lean()
          : [];
        const transactionDuration = resolveStoredBookingDuration(items, transactionTasks);
        const transactionAssignedUids = Array.from(
          new Set(transactionTasks.map((task) => String(task.assigneeUid || '').trim()).filter(Boolean)),
        );
        if (transactionAssignedUids.length > 1) {
          throw new BadRequestError('Bookings with multiple assigned helpers cannot be rescheduled yet.');
        }
        const transactionPartnerStates = transactionTasks.map((task) =>
          resolveReschedulePartnerState({
            assigneeUid: task.assigneeUid,
            executionPhase: task.executionPhase,
            startedAt: task.startedAt,
            arrivedAt: task.arrivedAt,
            status: task.status,
          }),
        );
        if (transactionPartnerStates.some((state) => state === 'started' || state === 'arrived')) {
          throw new BadRequestError('This booking can no longer be rescheduled because work has started.');
        }
        const transactionEnd = hourly
          ? resolveRescheduleEndTime(scheduledTimeStart, transactionDuration) || ''
          : scheduledTimeEnd;
        const transactionLat = Number(order.address?.coordinates?.[1]);
        const transactionLng = Number(order.address?.coordinates?.[0]);
        if (hourlySlotSettings?.mode !== 'managed_schedule') {
          await assertRescheduleSlotAvailable({
            date: dateKey,
            city: order.address.city,
            scheduledTimeStart,
            timeSlot,
            durationMinutes: transactionDuration,
            availabilityMode: hourly ? 'hourly' : 'standard',
            area: resolveBookingAreaForCapacity(order.address),
            lat: Number.isFinite(transactionLat) ? transactionLat : undefined,
            lng: Number.isFinite(transactionLng) ? transactionLng : undefined,
            requiredPartnerUid: transactionAssignedUids[0],
            excludeOrderId: orderId,
            excludeTaskIds: transactionTaskIds.map(String),
            preferredHelperGender: order.preferredHelperGender,
          });
        }
        if (hourly) {
          assertHourlyScheduledSlotWithinOperatingHours({
            scheduledTimeStart,
            durationMinutes: transactionDuration,
          });
        }

        const lastRescheduledAt = new Date();
        const nextSchedule = {
          scheduledDate,
          scheduledTimeStart,
          scheduledTimeEnd: transactionEnd,
          timeSlot,
        };
        const historyMeta = {
          rescheduledAt: lastRescheduledAt,
          rescheduledBy: customerUid,
          actorRole: 'customer' as const,
          reason: params.reason,
          chargeAmount: eligibility.chargeRequired ? eligibility.chargeAmount : undefined,
        };
        const previousOrderSchedule = {
          scheduledDate: order.scheduledDate,
          scheduledTimeStart: order.scheduledTimeStart,
          scheduledTimeEnd: order.scheduledTimeEnd,
          timeSlot: order.timeSlot,
        };
        if (!order.originalScheduledDate) {
          Object.assign(order, buildOriginalScheduleFields(previousOrderSchedule));
        }
        order.rescheduleHistory = [
          ...(order.rescheduleHistory || []),
          buildRescheduleHistoryEntry({ previous: previousOrderSchedule, next: nextSchedule, ...historyMeta }),
        ];
        order.scheduledDate = scheduledDate;
        order.scheduledTimeStart = scheduledTimeStart;
        order.scheduledTimeEnd = transactionEnd;
        order.timeSlot = timeSlot;
        order.rescheduleCount = currentCount + 1;
        order.lastRescheduledAt = lastRescheduledAt;
        await order.save({ session: transactionSession });

        for (const item of items) {
          item.scheduledDate = scheduledDate;
          item.scheduledTimeStart = scheduledTimeStart;
          item.scheduledTimeEnd = transactionEnd;
          item.timeSlot = timeSlot;
          await item.save({ session: transactionSession });
        }

        if (transactionTasks.length) {
          await Task.bulkWrite(
            transactionTasks.map((task) => {
              const previousTaskSchedule = {
                scheduledDate: task.scheduledDate,
                scheduledTimeStart: task.scheduledTimeStart,
                scheduledTimeEnd: task.scheduledTimeEnd,
                timeSlot: task.timeSlot,
              };
              return {
                updateOne: {
                  filter: { _id: task._id },
                  update: {
                    $set: {
                      scheduledDate,
                      scheduledTimeStart,
                      scheduledTimeEnd: transactionEnd,
                      timeSlot,
                      dateOption: 'on-date',
                      lastRescheduledAt,
                      executionPhase: 'assigned',
                      executionPhaseUpdatedAt: lastRescheduledAt,
                      ...(task.originalScheduledDate
                        ? {}
                        : buildOriginalScheduleFields(previousTaskSchedule)),
                    },
                    $unset: { startOtp: 1, journeyStarted: 1, onTheWayAt: 1, arrivedAt: 1 },
                    $inc: { rescheduleCount: 1 },
                    $push: {
                      rescheduleHistory: buildRescheduleHistoryEntry({
                        previous: previousTaskSchedule,
                        next: nextSchedule,
                        ...historyMeta,
                      }),
                    },
                  },
                },
              };
            }),
            { session: transactionSession },
          );
        }
        updatedOrder = order;
        updatedItems = items;
      });
    } finally {
      await session.endSession();
    }

    const taskId = String(updatedItems[0]?.taskId || '').trim();
    const helperUid = assignedUids[0];
    const scheduleLabel = `${dateKey} ${scheduledTimeStart}-${scheduledTimeEnd}`;
    const serviceName = hourly
      ? 'Hourly-Based Work'
      : String(updatedItems[0]?.skuSnapshot?.name || '').trim() || 'service';
    const customerTitle = hourly ? 'Hourly booking rescheduled' : 'Booking rescheduled';
    const customerBody = `Your ${serviceName} booking was rescheduled to ${scheduleLabel}.`;
    const helperTitle = hourly ? 'Hourly booking schedule changed' : 'Booking schedule changed';
    const helperBody = `The customer's ${serviceName} booking moved to ${scheduleLabel}.`;
    const notificationPromises: Promise<unknown>[] = [];
    if (customerUid && taskId) {
      notificationPromises.push(
        InAppNotificationClient.send({
          userId: customerUid,
          title: customerTitle,
          body: customerBody,
          type: 'success',
          category: 'taskUpdates',
          data: { taskId, action: 'rescheduled', scheduledDate: dateKey, scheduledTimeStart },
        }),
        NotificationClient.send({
          eventKey: NOTIFICATION_EVENT_KEYS.TASK_UPDATED,
          category: 'taskUpdates',
          actorId: customerUid,
          recipients: [customerUid],
          entity: { type: 'task', id: taskId },
          title: customerTitle,
          body: customerBody,
          data: { taskId, action: 'rescheduled', scheduledDate: dateKey, scheduledTimeStart },
        }),
      );
    }
    if (helperUid && taskId) {
      notificationPromises.push(
        InAppNotificationClient.send({
          userId: helperUid,
          title: helperTitle,
          body: helperBody,
          type: 'info',
          category: 'taskUpdates',
          data: { taskId, action: 'rescheduled', scheduledDate: dateKey, scheduledTimeStart },
        }),
        NotificationClient.send({
          eventKey: NOTIFICATION_EVENT_KEYS.TASK_UPDATED,
          category: 'taskUpdates',
          actorId: customerUid,
          recipients: [helperUid],
          entity: { type: 'task', id: taskId },
          title: helperTitle,
          body: helperBody,
          data: { taskId, action: 'rescheduled', scheduledDate: dateKey, scheduledTimeStart },
        }),
      );
    }
    await Promise.allSettled(notificationPromises);

    logger.info('Booking rescheduled by customer', {
      orderId,
      customerUid,
      scheduledDate: dateKey,
      scheduledTimeStart,
      reason: params.reason,
    });

    return { order: updatedOrder, items: updatedItems };
  }

  /**
   * Client fallback when payment-service → task-service callback fails after Razorpay verify.
   * Idempotent — safe to call after every successful Book Now payment.
   */
  static async confirmPaymentForCustomer(orderId: string, customerUid: string) {
    const order = await BookingOrder.findOne({ orderId });
    if (!order) throw new NotFoundError('Booking not found');
    if (order.customerUid !== customerUid) throw new ForbiddenError('Not your booking');

    if (order.status === 'payment_processing') {
      const escrow = await PaymentClient.getEscrowByBookingOrderId(orderId, customerUid);
      if (!escrow || String(escrow.paymentStatus || '').toLowerCase() !== 'captured') {
        throw new ServiceUnavailableError('Payment has not been confirmed yet.');
      }
      return this.onPaymentCaptured({
        bookingOrderId: order.orderId,
        escrowId: String(escrow.escrowId || ''),
        razorpayOrderId: String(escrow.razorpayOrderId || ''),
        razorpayPaymentId: String(escrow.razorpayPaymentId || ''),
        taskId: pendingBookNowTaskId(order.orderId),
      });
    }

    if (order.status === 'cancelled' && order.cancellationReason === 'Payment not completed') {
      if (order.paymentStatus === 'captured' || order.paidAt) {
        const existingItems = await BookingItem.find({ orderId }).select('taskId').lean();
        const taskIds = existingItems.map((item) => item.taskId).filter(Boolean);
        const tasks = taskIds.length ? await Task.find({ _id: { $in: taskIds } }).lean() : [];
        return { success: true, alreadyConfirmed: true, order, tasks };
      }

      const escrow = await PaymentClient.getEscrowByBookingOrderId(orderId, customerUid);
      if (!escrow) {
        throw new ServiceUnavailableError(
          'Payment status could not be verified. Booking details have been retained.',
        );
      }
      const escrowOrderId = String(escrow.razorpayOrderId || '').trim();
      const expectedAmountPaise = Math.round(Number(order.total) * 100);
      const escrowAmountPaise = Number(escrow.amount);
      if (
        String(escrow.bookingOrderId || '').trim() !== orderId ||
        !order.razorpayOrderId ||
        escrowOrderId !== order.razorpayOrderId ||
        String(escrow.currency || '').toUpperCase() !== 'INR' ||
        !Number.isSafeInteger(expectedAmountPaise) ||
        !Number.isSafeInteger(escrowAmountPaise) ||
        escrowAmountPaise !== expectedAmountPaise
      ) {
        throw new ConflictError('Payment details do not match this booking');
      }
      const escrowStatus = String(escrow.status || '').toLowerCase();
      const paymentStatus = String(escrow.paymentStatus || '').toLowerCase();
      if (
        paymentStatus !== 'captured' ||
        !['held', 'completed', 'released'].includes(escrowStatus)
      ) {
        throw new ServiceUnavailableError('Payment is not confirmed yet. Please try again shortly.');
      }
      const razorpayPaymentId = String(escrow.razorpayPaymentId || '').trim();
      if (!razorpayPaymentId) {
        throw new ServiceUnavailableError('Captured payment details are not available yet.');
      }
      return this.onPaymentCaptured({
        bookingOrderId: orderId,
        escrowId: String(escrow.escrowId || order.paymentEscrowId || ''),
        razorpayOrderId: escrowOrderId,
        razorpayPaymentId,
        taskId: pendingBookNowTaskId(orderId),
      });
    }

    if (order.status !== 'awaiting_payment') {
      if (order.pendingLines?.length) {
        await this.materializeBookingTasks(order);
      }
      const existingItems = await BookingItem.find({ orderId }).select('taskId skuSnapshot').lean();
      const taskIds = existingItems.map((i) => i.taskId).filter(Boolean);
      const existingTasks = taskIds.length ? await Task.find({ _id: { $in: taskIds } }).lean() : [];
      const primaryTaskId = existingTasks[0] ? String(existingTasks[0]._id) : undefined;
      const targetEscrowId = order.paymentEscrowId;
      if (targetEscrowId && primaryTaskId && !primaryTaskId.startsWith('booknow-pending-')) {
        try {
          await PaymentClient.linkTaskToBookingEscrow({
            escrowId: targetEscrowId,
            taskId: primaryTaskId,
            bookingOrderId: order.orderId,
            lineItemTaskIds: existingItems
              .filter((li) => li.taskId)
              .map((li) => ({
                packageSlug: li.skuSnapshot?.slug,
                taskId: String(li.taskId),
              })),
          });
        } catch (linkErr: any) {
          logger.warn('Failed to link real taskId in confirmPaymentForCustomer', {
            orderId,
            escrowId: targetEscrowId,
            error: linkErr.message,
          });
        }
      }
      return { success: true, alreadyConfirmed: true, order, tasks: existingTasks };
    }

    const escrowId = String(order.paymentEscrowId || '').trim();
    const razorpayOrderId = String(order.razorpayOrderId || '').trim();
    if (!escrowId || !razorpayOrderId) {
      throw new BadRequestError('Payment details are missing for this booking');
    }

    const escrow = await PaymentClient.getEscrowByEscrowId(escrowId);
    const escrowStatus = String(escrow?.status || '').toLowerCase();
    if (
      !escrow ||
      String(escrow.paymentStatus || '').toLowerCase() !== 'captured' ||
      !['held', 'completed', 'released'].includes(escrowStatus) ||
      String(escrow.bookingOrderId || '').trim() !== orderId ||
      String(escrow.razorpayOrderId || '').trim() !== razorpayOrderId
    ) {
      throw new BadRequestError('Payment has not been captured yet. Please wait a moment and try again.');
    }

    return this.onPaymentCaptured({
      bookingOrderId: orderId,
      escrowId,
      razorpayOrderId,
      razorpayPaymentId: String(escrow.razorpayPaymentId || ''),
      taskId: pendingBookNowTaskId(orderId),
    });
  }

  private static async getPaymentMaterializationSummary(
    order: Pick<InstanceType<typeof BookingOrder>, 'orderId' | 'pendingLines'>,
  ) {
    const items = await BookingItem.find({ orderId: order.orderId }).sort({
      checkoutLineIndex: 1,
      createdAt: 1,
    });
    const pendingLines = (order.pendingLines || []) as PendingBookingLine[];
    const deferredItems = items.filter((item, index) => {
      const lineIndex = Number.isInteger(item.checkoutLineIndex) ? item.checkoutLineIndex! : index;
      const line = pendingLines[lineIndex] as PendingBookingLine | undefined;
      return (
        item.packageScheduleStatus === 'pending' &&
        (!line?.scheduledDate || !line.scheduledTimeStart)
      );
    });
    const deferredItemIds = new Set(deferredItems.map((item) => String(item._id)));
    const requiredItems = items.filter((item) => !deferredItemIds.has(String(item._id)));
    const linkedIds = requiredItems.map((item) => item.taskId).filter(Boolean);
    const itemIds = requiredItems.map((item) => String(item._id));
    const tasks = linkedIds.length || itemIds.length
      ? await Task.find({
          $or: [
            ...(linkedIds.length ? [{ _id: { $in: linkedIds } }] : []),
            ...(itemIds.length ? [{ bookingItemId: { $in: itemIds } }] : []),
          ],
        }).lean()
      : [];
    const tasksById = new Map(tasks.map((task) => [String(task._id), task]));
    const tasksByBookingItemId = new Map(
      tasks.filter((task) => task.bookingItemId).map((task) => [String(task.bookingItemId), task]),
    );
    const taskByItem = new Map(
      requiredItems.map((item) => {
        const itemId = String(item._id);
        const linkedTask = item.taskId ? tasksById.get(String(item.taskId)) : undefined;
        return [itemId, linkedTask || tasksByBookingItemId.get(itemId)];
      }),
    );
    const materializedTasks = Array.from(
      new Map(
        Array.from(taskByItem.values())
          .filter((task): task is NonNullable<typeof task> => Boolean(task))
          .map((task) => [String(task._id), task]),
      ).values(),
    );
    const taskIds = materializedTasks.map((task) => String(task._id));
    const expectedBookingLines = Math.max(pendingLines.length, items.length);
    const deferredLineCount = deferredItems.length;
    const requiredTaskCount = Math.max(0, expectedBookingLines - deferredLineCount);
    const allRequiredLinesMaterialized =
      requiredItems.length === requiredTaskCount &&
      requiredItems.every((item) => Boolean(taskByItem.get(String(item._id))));
    const taskLines = requiredItems.flatMap((item, index) => {
      const task = taskByItem.get(String(item._id));
      if (!task) return [];
      return [{
        checkoutLineIndex: Number.isInteger(item.checkoutLineIndex)
          ? item.checkoutLineIndex!
          : index,
        bookingItemId: String(item._id),
        taskId: String(task._id),
      }];
    });

    return {
      bookingOrderId: order.orderId,
      paymentConfirmationStatus: 'captured' as const,
      expectedBookingLines,
      requiredTaskCount,
      deferredLineCount,
      materializedTaskCount: taskIds.length,
      taskIds,
      tasks: materializedTasks,
      taskLines,
      allRequiredLinesMaterialized,
    };
  }

  static async getOrderForCustomer(orderId: string, customerUid: string) {
    const order = await BookingOrder.findOne({ orderId }).lean();
    if (!order || order.isDeletedByCustomer === true || (order as any).isDeletedBySupport === true) {
      throw new NotFoundError('Booking not found');
    }
    if (order.customerUid !== customerUid) throw new ForbiddenError('Not your booking');

    const items = await BookingItem.find({ orderId }).lean();
    const taskIds = items.map((i) => i.taskId).filter(Boolean);
    const tasks = await Task.find({
      _id: { $in: taskIds },
      isDeletedByCustomer: { $ne: true },
      isDeletedBySupport: { $ne: true },
    }).lean();
    const materialization = await this.getPaymentMaterializationSummary(order);

    return {
      order,
      items,
      tasks,
      paymentMaterialization: {
        ...materialization,
        paymentConfirmationStatus:
          String(order.paymentStatus || '').toLowerCase() === 'captured'
            ? 'captured'
            : String(order.paymentStatus || 'pending').toLowerCase(),
      },
    };
  }

  static async findOrderIdForTask(taskId: string, customerUid: string): Promise<string | null> {
    if (!mongoose.Types.ObjectId.isValid(taskId)) return null;

    const task = await Task.findById(taskId).select('bookingOrderId requesterId isDeletedByCustomer isDeletedBySupport').lean();
    if (!task || task.isDeletedByCustomer || (task as any)?.isDeletedBySupport) return null;

    if (task?.bookingOrderId) {
      const owned = await BookingOrder.findOne({
        orderId: task.bookingOrderId,
        customerUid,
        isDeletedByCustomer: { $ne: true },
        isDeletedBySupport: { $ne: true },
      })
        .select('orderId')
        .lean();
      if (owned) return task.bookingOrderId;
    }

    const item = await BookingItem.findOne({
      taskId: new mongoose.Types.ObjectId(taskId),
    })
      .select('orderId')
      .lean();
    if (!item?.orderId) return null;

    const order = await BookingOrder.findOne({
      orderId: item.orderId,
      customerUid,
      isDeletedByCustomer: { $ne: true },
      isDeletedBySupport: { $ne: true },
    })
      .select('orderId')
      .lean();
    return order ? item.orderId : null;
  }

  static async listOrdersForCustomer(customerUid: string, limit = 20, page = 1) {
    const skip = (Math.max(page, 1) - 1) * limit;
    const query = {
      customerUid,
      isDeletedByCustomer: { $ne: true },
      isDeletedBySupport: { $ne: true },
    };
    const [orders, total] = await Promise.all([
      BookingOrder.find(query).sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
      BookingOrder.countDocuments(query),
    ]);
    return {
      orders,
      pagination: { page, limit, total, pages: Math.ceil(total / limit) },
    };
  }

  static async listMaintenancePackagesForCustomer(customerUid: string) {
    const orders = await BookingOrder.find({
      customerUid,
      status: { $in: ['paid', 'assigning', 'assigned'] },
      isDeletedByCustomer: { $ne: true },
      isDeletedBySupport: { $ne: true },
    })
      .select('orderId createdAt address status')
      .sort({ createdAt: -1 })
      .lean();
    if (!orders.length) return [];

    const orderById = new Map(orders.map((order) => [order.orderId, order]));
    const items = await BookingItem.find({
      orderId: { $in: orders.map((order) => order.orderId) },
      packageGroupId: { $type: 'string' },
      status: { $ne: 'cancelled' },
    })
      .sort({ orderId: 1, packageVisitNumber: 1 })
      .lean();
    const taskIds = items.map((item) => item.taskId).filter(Boolean);
    const tasks = taskIds.length
      ? await Task.find({ _id: { $in: taskIds } })
          .select('_id status startedAt journeyStarted onTheWayAt arrivedAt')
          .lean()
      : [];
    const taskById = new Map(tasks.map((task) => [String(task._id), task]));
    const groups = new Map<string, typeof items>();

    for (const item of items) {
      const key = `${item.orderId}::${item.packageGroupId}`;
      const group = groups.get(key) || [];
      group.push(item);
      groups.set(key, group);
    }

    return [...groups.entries()].map(([key, visits]) => {
      const first = visits[0];
      const order = orderById.get(first.orderId);
      const totalVisits = Number(first.packageVisitCount || visits.length);
      const completedVisits = visits.filter((visit) => {
        const task = visit.taskId ? taskById.get(String(visit.taskId)) : undefined;
        return visit.packageScheduleStatus === 'completed' ||
          String(task?.status || '').toLowerCase() === 'completed';
      }).length;
      const expiresAt = first.packageExpiresAt || null;
      const isExpired = Boolean(
        expiresAt &&
          (formatScheduleDateKey(expiresAt) || '') <
            (formatScheduleDateKey(new Date()) || ''),
      );
      const firstVisit = visits.find((visit) => visit.packageVisitNumber === 1);
      const firstVisitTask = firstVisit?.taskId
        ? taskById.get(String(firstVisit.taskId))
        : undefined;
      const canCancel =
        !isExpired &&
        completedVisits === 0 &&
        Boolean(firstVisitTask) &&
        (firstVisitTask?.status === 'open' || firstVisitTask?.status === 'assigned') &&
        !(
          firstVisitTask?.startedAt ||
          firstVisitTask?.journeyStarted?.at ||
          firstVisitTask?.onTheWayAt ||
          firstVisitTask?.arrivedAt
        );
      return {
        id: key,
        orderId: first.orderId,
        packageGroupId: first.packageGroupId,
        name: first.skuSnapshot?.name || 'Maintenance package',
        categorySlug: first.skuSnapshot?.categorySlug || '',
        skuSlug: first.skuSnapshot?.slug || '',
        schedulingPlanId: first.packageSchedulingPlanId || null,
        allowedWeekdays: first.packageAllowedWeekdays || [],
        minimumGapDays: Number(first.packageMinimumGapDays || 0),
        totalVisits,
        completedVisits,
        remainingVisits: Math.max(0, totalVisits - completedVisits),
        pendingSchedulingVisits: visits.filter(
          (visit) => visit.packageScheduleStatus === 'pending',
        ).length,
        expiresAt,
        isExpired,
        status:
          completedVisits >= totalVisits
            ? 'completed'
            : isExpired
              ? 'expired'
              : 'active',
        canCancel,
        purchasedAt: order?.createdAt || first.createdAt,
        location: order
          ? {
              city: order.address.city,
              area: resolveBookingAreaForCapacity(order.address),
              serviceAddress: order.address.line1,
              state: order.address.state,
              lat: Array.isArray(order.address.coordinates)
                ? order.address.coordinates[1]
                : undefined,
              lng: Array.isArray(order.address.coordinates)
                ? order.address.coordinates[0]
                : undefined,
            }
          : null,
        visits: visits.map((visit) => {
          const task = visit.taskId ? taskById.get(String(visit.taskId)) : undefined;
          const taskStatus = String(task?.status || '').toLowerCase();
          return {
            itemId: String(visit._id),
            visitNumber: visit.packageVisitNumber || 0,
            status:
              visit.packageScheduleStatus === 'completed' || taskStatus === 'completed'
                ? 'completed'
                : visit.packageScheduleStatus || (visit.scheduledDate ? 'scheduled' : 'pending'),
            scheduledDate: visit.scheduledDate || null,
            scheduledTimeStart: visit.scheduledTimeStart || null,
            scheduledTimeEnd: visit.scheduledTimeEnd || null,
            taskId: visit.taskId ? String(visit.taskId) : null,
            taskStatus: task ? taskStatus : null,
            durationMinutes: visit.durationMinutes || 0,
          };
        }),
      };
    });
  }

  static async scheduleMaintenancePackageVisit(params: {
    orderId: string;
    itemId: string;
    customerUid: string;
    scheduledDate: string;
    scheduledTimeStart: string;
    scheduledTimeEnd?: string;
    timeSlot?: BookNowTimeBucket;
  }) {
    const order = await BookingOrder.findOne({
      orderId: params.orderId,
      customerUid: params.customerUid,
      isDeletedByCustomer: { $ne: true },
      isDeletedBySupport: { $ne: true },
    });
    if (!order) throw new NotFoundError('Maintenance package not found');
    if (!['paid', 'assigning', 'assigned'].includes(order.status)) {
      throw new BadRequestError('Payment must be complete before scheduling package visits');
    }
    if (!mongoose.Types.ObjectId.isValid(params.itemId)) {
      throw new BadRequestError('Invalid package visit');
    }

    const item = await BookingItem.findOne({
      _id: params.itemId,
      orderId: order.orderId,
      packageGroupId: { $type: 'string' },
      status: { $ne: 'cancelled' },
    });
    if (!item) throw new NotFoundError('Package visit not found');
    if (item.taskId || item.packageScheduleStatus === 'scheduled' || item.packageScheduleStatus === 'completed') {
      throw new ConflictError('This package visit is already scheduled');
    }
    if (item.packageScheduleStatus !== 'pending') {
      throw new BadRequestError('This visit is not available for scheduling');
    }

    const scheduledDate = String(params.scheduledDate || '').trim();
    const scheduledTimeStart = String(params.scheduledTimeStart || '').trim();
    const schedule = resolveBookNowLineSchedule({
      lineSchedule: {
        scheduledDate,
        scheduledTimeStart,
        scheduledTimeEnd: params.scheduledTimeEnd,
        timeSlot: params.timeSlot,
        durationMinutes: item.durationMinutes,
      },
      catalogDurationMinutes: Number(item.durationMinutes || 60),
    });
    if (!schedule || !isCompleteResolvedBookNowSchedule(schedule)) {
      throw new BadRequestError('Choose a valid date and time for this visit');
    }

    const visitDayKey = schedule.scheduledDate;
    const today = formatScheduleDateKey(new Date());
    const expiresDay = item.packageExpiresAt
      ? formatScheduleDateKey(item.packageExpiresAt)
      : null;
    if (!today || visitDayKey < today || (expiresDay && visitDayKey > expiresDay)) {
      throw new BadRequestError('This visit must be scheduled before package expiry');
    }
    const dayNumber = (dateKey: string) => {
      const [year, month, day] = dateKey.split('-').map(Number);
      return Date.UTC(year, month - 1, day);
    };
    const weekday = new Date(dayNumber(visitDayKey)).getUTCDay();
    if (!item.packageAllowedWeekdays?.includes(weekday)) {
      throw new BadRequestError('This date is not allowed by the selected package plan');
    }

    const siblings = await BookingItem.find({
      orderId: order.orderId,
      packageGroupId: item.packageGroupId,
      status: { $ne: 'cancelled' },
      _id: { $ne: item._id },
      scheduledDate: { $exists: true },
    }).select('scheduledDate');
    const minimumGapDays = Number(item.packageMinimumGapDays || 0);
    if (
      siblings.some((sibling) => {
        if (!sibling.scheduledDate) return false;
        const siblingKey = formatScheduleDateKey(sibling.scheduledDate);
        return siblingKey !== null &&
          Math.abs(dayNumber(visitDayKey) - dayNumber(siblingKey)) <
            minimumGapDays * 86400000;
      })
    ) {
      throw new BadRequestError('This visit does not meet the minimum gap between visits');
    }

    const packageCategorySlug = String(item.skuSnapshot?.categorySlug || '').trim();
    const packageSkuSlug = String(item.skuSnapshot?.slug || '').trim();
    if (!packageCategorySlug || !packageSkuSlug) {
      throw new BadRequestError(
        'This package is not linked to a service, so availability cannot be checked',
      );
    }
    const packageService = await CatalogService.getSkuDetail(
      packageSkuSlug,
      packageCategorySlug,
    );
    const requiredPartnerCategory = String(
      packageService.sku.partnerCategoryId || packageService.sku.taskCategory || '',
    ).trim().toLowerCase();
    if (!requiredPartnerCategory) {
      throw new BadRequestError(
        'This package is not linked to an operational service category',
      );
    }

    try {
      await assertBookNowSlotAvailable({
        date: visitDayKey,
        city: order.address.city,
        scheduledTimeStart: schedule.scheduledTimeStart,
        durationMinutes: schedule.durationMinutes,
        availabilityMode: 'standard',
        excludeOrderId: order.orderId,
        area: resolveBookingAreaForCapacity(order.address),
        lat: Array.isArray(order.address.coordinates) ? order.address.coordinates[1] : undefined,
        lng: Array.isArray(order.address.coordinates) ? order.address.coordinates[0] : undefined,
        requiredPartnerCategory,
      });
    } catch (error) {
      if (error instanceof Error && error.message === 'SLOT_UNAVAILABLE') {
        throw new BadRequestError('No helper is available for this visit time. Choose another slot.');
      }
      if (error instanceof Error && error.message === 'SLOT_TOO_SOON') {
        throw new BadRequestError('That time has already passed. Choose a later time.');
      }
      throw error;
    }

    const lineIndex = Number(item.checkoutLineIndex);
    const pendingLines = (order.pendingLines || []) as PendingBookingLine[];
    const pendingLine = pendingLines.find((line, index) =>
      Number.isInteger(lineIndex) ? index === lineIndex : line.packageVisitNumber === item.packageVisitNumber,
    );
    if (!pendingLine) throw new ConflictError('Package visit scheduling data is unavailable');
    if (pendingLine.scheduledDate) {
      throw new ConflictError('This package visit has already been scheduled');
    }

    Object.assign(item, scheduleFieldsFromResolved(schedule));
    item.packageScheduleStatus = 'scheduled';
    await item.save();

    pendingLines.splice(pendingLines.indexOf(pendingLine), 1, {
      ...pendingLine,
      scheduledDate: schedule.scheduledDate,
      scheduledTimeStart: schedule.scheduledTimeStart,
      scheduledTimeEnd: schedule.scheduledTimeEnd,
      timeSlot: schedule.timeSlot,
    });
    order.pendingLines = pendingLines as unknown as Record<string, unknown>[];
    await order.save();

    const tasks = await this.materializeBookingTasks(order);
    const refreshed = await BookingItem.find({ orderId: order.orderId }).sort({
      packageGroupId: 1,
      packageVisitNumber: 1,
    });
    return {
      package: await this.listMaintenancePackagesForCustomer(params.customerUid),
      visits: refreshed,
      task: tasks.find((task) => String(task.bookingItemId || '') === String(item._id)) || null,
    };
  }

  static async rescheduleMaintenancePackageVisit(params: {
    orderId: string;
    itemId: string;
    customerUid: string;
    scheduledDate: string;
    scheduledTimeStart: string;
    scheduledTimeEnd?: string;
    timeSlot?: BookNowTimeBucket;
    reason?: string;
  }) {
    const order = await BookingOrder.findOne({
      orderId: params.orderId,
      customerUid: params.customerUid,
      isDeletedByCustomer: { $ne: true },
      isDeletedBySupport: { $ne: true },
    });
    if (!order) throw new NotFoundError('Maintenance package not found');
    if (!['paid', 'assigning', 'assigned'].includes(String(order.status || '').toLowerCase())) {
      throw new BadRequestError('This package visit cannot be rescheduled');
    }
    if (!mongoose.Types.ObjectId.isValid(params.itemId)) {
      throw new BadRequestError('Invalid package visit');
    }

    const item = await BookingItem.findOne({
      _id: params.itemId,
      orderId: order.orderId,
      packageGroupId: { $type: 'string' },
      status: { $ne: 'cancelled' },
    });
    if (!item) throw new NotFoundError('Package visit not found');
    if (item.packageScheduleStatus === 'completed') {
      throw new BadRequestError('Completed package visits cannot be rescheduled');
    }
    if (!item.scheduledDate || item.packageScheduleStatus !== 'scheduled') {
      throw new BadRequestError('Only scheduled package visits can be rescheduled');
    }

    const task = item.taskId
      ? await Task.findById(item.taskId).select(
          'status executionPhase startedAt arrivedAt assigneeUid assigneeId',
        )
      : null;
    if (
      task &&
      (['completed', 'cancelled'].includes(String(task.status || '').toLowerCase()) ||
        ['started', 'arrived'].includes(String(task.executionPhase || '').toLowerCase()) ||
        task.startedAt ||
        task.arrivedAt)
    ) {
      throw new BadRequestError('This visit can no longer be rescheduled');
    }

    const scheduledAt = resolveScheduledAt({
      scheduledDate: item.scheduledDate,
      scheduledTimeStart: item.scheduledTimeStart,
    });
    const cutoffHours = Number(item.packageReschedulingCutoffHours || 24);
    if (
      scheduledAt &&
      scheduledAt.getTime() - Date.now() < cutoffHours * 60 * 60 * 1000
    ) {
      throw new BadRequestError(
        `Rescheduling closes ${cutoffHours} hours before the appointment`,
      );
    }

    const scheduledDate = String(params.scheduledDate || '').trim();
    const scheduledTimeStart = String(params.scheduledTimeStart || '').trim();
    const schedule = resolveBookNowLineSchedule({
      lineSchedule: {
        scheduledDate,
        scheduledTimeStart,
        scheduledTimeEnd: params.scheduledTimeEnd,
        timeSlot: params.timeSlot,
        durationMinutes: item.durationMinutes,
      },
      catalogDurationMinutes: Number(item.durationMinutes || 60),
    });
    if (!schedule || !isCompleteResolvedBookNowSchedule(schedule)) {
      throw new BadRequestError('Choose a valid date and time for this visit');
    }

    const visitDayKey = schedule.scheduledDate;
    const today = formatScheduleDateKey(new Date());
    const expiresDay = item.packageExpiresAt
      ? formatScheduleDateKey(item.packageExpiresAt)
      : null;
    if (!today || visitDayKey < today || (expiresDay && visitDayKey > expiresDay)) {
      throw new BadRequestError('This visit must be rescheduled within package validity');
    }
    const dayNumber = (dateKey: string) => {
      const [year, month, day] = dateKey.split('-').map(Number);
      return Date.UTC(year, month - 1, day);
    };
    const weekday = new Date(dayNumber(visitDayKey)).getUTCDay();
    if (!item.packageAllowedWeekdays?.includes(weekday)) {
      throw new BadRequestError('This date is not allowed by the selected package plan');
    }

    const siblings = await BookingItem.find({
      orderId: order.orderId,
      packageGroupId: item.packageGroupId,
      status: { $ne: 'cancelled' },
      _id: { $ne: item._id },
      scheduledDate: { $exists: true },
    }).select('scheduledDate');
    const minimumGapDays = Number(item.packageMinimumGapDays || 0);
    if (
      siblings.some((sibling) => {
        if (!sibling.scheduledDate) return false;
        const siblingKey = formatScheduleDateKey(sibling.scheduledDate);
        return siblingKey !== null &&
          Math.abs(dayNumber(visitDayKey) - dayNumber(siblingKey)) <
            minimumGapDays * 86400000;
      })
    ) {
      throw new BadRequestError('This visit does not meet the minimum gap between visits');
    }

    try {
      await assertRescheduleSlotAvailable({
        date: visitDayKey,
        city: order.address.city,
        scheduledTimeStart: schedule.scheduledTimeStart,
        timeSlot: schedule.timeSlot,
        durationMinutes: schedule.durationMinutes,
        availabilityMode: 'standard',
        excludeOrderId: order.orderId,
        excludeTaskIds: item.taskId ? [String(item.taskId)] : [],
        area: resolveBookingAreaForCapacity(order.address),
        lat: Array.isArray(order.address.coordinates) ? order.address.coordinates[1] : undefined,
        lng: Array.isArray(order.address.coordinates) ? order.address.coordinates[0] : undefined,
        requiredPartnerUid: item.packageSamePartnerPreference && task?.assigneeUid
          ? String(task.assigneeUid)
          : undefined,
        preferredHelperGender: order.preferredHelperGender,
      });
    } catch (error) {
      if (error instanceof Error && error.message === 'SLOT_UNAVAILABLE') {
        throw new BadRequestError('No helper is available for this visit time');
      }
      if (error instanceof Error && error.message === 'SLOT_TOO_SOON') {
        throw new BadRequestError('That time has already passed');
      }
      throw error;
    }

    const previousSchedule = {
      scheduledDate: item.scheduledDate,
      scheduledTimeStart: item.scheduledTimeStart,
      scheduledTimeEnd: item.scheduledTimeEnd,
      timeSlot: item.timeSlot,
    };
    const nextSchedule = {
      scheduledDate: schedule.scheduledDateValue,
      scheduledTimeStart: schedule.scheduledTimeStart,
      scheduledTimeEnd: schedule.scheduledTimeEnd,
      timeSlot: schedule.timeSlot,
    };
    const lastRescheduledAt = new Date();
    Object.assign(item, scheduleFieldsFromResolved(schedule));
    item.rescheduleCount = Number(item.rescheduleCount || 0) + 1;
    item.lastRescheduledAt = lastRescheduledAt;
    item.rescheduleHistory = [
      ...(item.rescheduleHistory || []),
      buildRescheduleHistoryEntry({
        previous: previousSchedule,
        next: nextSchedule,
        rescheduledAt: lastRescheduledAt,
        rescheduledBy: params.customerUid,
        actorRole: 'customer',
        reason: params.reason,
      }),
    ];
    await item.save();

    if (item.taskId) {
      await Task.updateOne(
        { _id: item.taskId },
        {
          $set: {
            ...scheduleFieldsFromResolved(schedule),
            dateOption: 'on-date',
            lastRescheduledAt,
            executionPhase: 'assigned',
            executionPhaseUpdatedAt: lastRescheduledAt,
          },
          $unset: { startOtp: 1, journeyStarted: 1, onTheWayAt: 1, arrivedAt: 1 },
          $inc: { rescheduleCount: 1 },
        },
      );
    }

    const packageData = await this.listMaintenancePackagesForCustomer(params.customerUid);
    return {
      package: packageData,
      visit: await BookingItem.findById(item._id),
    };
  }

  static async onPaymentCaptured(params: {
    bookingOrderId: string;
    escrowId: string;
    razorpayOrderId: string;
    taskId: string;
    razorpayPaymentId?: string;
  }) {
    let order = await BookingOrder.findOne({ orderId: params.bookingOrderId });
    if (!order) {
      logger.warn('Payment captured for unknown booking', params);
      return { success: false, error: 'Booking not found' };
    }
    const escrow = await PaymentClient.getEscrowByBookingOrderId(params.bookingOrderId);
    if (!escrow) {
      throw new ServiceUnavailableError('Captured booking payment could not be verified');
    }
    const escrowPaymentId = String(escrow.razorpayPaymentId || '').trim();
    const expectedAmountPaise = Math.round(Number(order.total) * 100);
    if (
      String(escrow.bookingOrderId || '').trim() !== params.bookingOrderId ||
      String(escrow.escrowId || '').trim() !== params.escrowId ||
      String(escrow.razorpayOrderId || '').trim() !== params.razorpayOrderId ||
      String(escrow.paymentStatus || '').toLowerCase() !== 'captured' ||
      !['held', 'completed', 'released'].includes(String(escrow.status || '').toLowerCase()) ||
      !escrowPaymentId ||
      (params.razorpayPaymentId && params.razorpayPaymentId !== escrowPaymentId) ||
      String(escrow.currency || '').toUpperCase() !== 'INR' ||
      !Number.isSafeInteger(expectedAmountPaise) ||
      Number(escrow.amount) !== expectedAmountPaise
    ) {
      throw new ConflictError('Captured payment does not match the booking');
    }
    params = { ...params, razorpayPaymentId: escrowPaymentId };

    let duplicateCapture = ['payment_processing', 'paid', 'assigning', 'assigned'].includes(
      order.status,
    );

    if (order.paymentEscrowId && order.paymentEscrowId !== params.escrowId) {
      throw new ConflictError('Payment escrow does not match this booking');
    }
    if (order.razorpayOrderId && order.razorpayOrderId !== params.razorpayOrderId) {
      throw new ConflictError('Razorpay order does not match this booking');
    }
    if (
      order.razorpayPaymentId &&
      params.razorpayPaymentId &&
      order.razorpayPaymentId !== params.razorpayPaymentId
    ) {
      throw new ConflictError('Razorpay payment does not match this booking');
    }

    const capturedFields = {
      paymentEscrowId: params.escrowId,
      razorpayOrderId: params.razorpayOrderId,
      ...(params.razorpayPaymentId ? { razorpayPaymentId: params.razorpayPaymentId } : {}),
      paymentStatus: 'captured',
      escrowStatus: 'held',
      paidAt: order.paidAt || new Date(),
    };
    const recoverableUnpaidCancellation =
      order.status === 'cancelled' &&
      order.cancellationReason === 'Payment not completed' &&
      !order.paidAt &&
      order.paymentStatus !== 'captured';

    if (order.status === 'awaiting_payment' || recoverableUnpaidCancellation) {
      const captureFilter: Record<string, unknown> = {
        orderId: order.orderId,
        status: order.status,
        paidAt: { $exists: false },
        paymentStatus: { $ne: 'captured' },
      };
      if (recoverableUnpaidCancellation) {
        captureFilter.cancellationReason = 'Payment not completed';
      }

      const capturedOrder = await BookingOrder.findOneAndUpdate(
        captureFilter,
        {
          $set: { ...capturedFields, status: 'payment_processing' },
          ...(recoverableUnpaidCancellation
            ? { $unset: { cancelledAt: 1, cancellationReason: 1 } }
            : {}),
        },
        { new: true },
      );
      if (capturedOrder) {
        order = capturedOrder;
      } else {
        let latestOrder = await BookingOrder.findOne({ orderId: order.orderId });
        if (!latestOrder) {
          return { success: false, error: 'Booking not found' };
        }
        let claimedConcurrentRecovery = false;
        if (
          latestOrder.status === 'cancelled' &&
          latestOrder.cancellationReason === 'Payment not completed' &&
          !latestOrder.paidAt &&
          latestOrder.paymentStatus !== 'captured'
        ) {
          const recoveredOrder = await BookingOrder.findOneAndUpdate(
            {
              orderId: order.orderId,
              status: 'cancelled',
              cancellationReason: 'Payment not completed',
              paidAt: { $exists: false },
              paymentStatus: { $ne: 'captured' },
            },
            {
              $set: { ...capturedFields, status: 'payment_processing' },
              $unset: { cancelledAt: 1, cancellationReason: 1 },
            },
            { new: true },
          );
          if (recoveredOrder) {
            order = recoveredOrder;
            claimedConcurrentRecovery = true;
          } else {
            latestOrder = await BookingOrder.findOne({ orderId: order.orderId });
            if (!latestOrder) return { success: false, error: 'Booking not found' };
          }
        }
        if (
          latestOrder.status === 'cancelled' &&
          (latestOrder.paymentStatus === 'captured' || latestOrder.paidAt)
        ) {
          return { success: true, duplicate: true, cancelled: true, order: latestOrder, tasks: [] };
        }
        if (!claimedConcurrentRecovery) {
          if (
            !['payment_processing', 'paid', 'assigning', 'assigned'].includes(latestOrder.status)
          ) {
            throw new ConflictError('Booking state does not allow payment capture');
          }
          order = latestOrder;
          duplicateCapture = true;
        }
      }
    } else if (['payment_processing', 'paid', 'assigning', 'assigned'].includes(order.status)) {
      const capturedOrder = await BookingOrder.findOneAndUpdate(
        { orderId: order.orderId, status: order.status },
        { $set: capturedFields },
        { new: true },
      );
      if (capturedOrder) {
        order = capturedOrder;
      } else {
        const latestOrder = await BookingOrder.findOne({ orderId: order.orderId });
        if (!latestOrder) return { success: false, error: 'Booking not found' };
        if (
          latestOrder.status === 'cancelled' &&
          (latestOrder.paymentStatus === 'captured' || latestOrder.paidAt)
        ) {
          return { success: true, duplicate: true, cancelled: true, order: latestOrder, tasks: [] };
        }
        throw new ConflictError('Booking state changed while payment capture was processed');
      }
      duplicateCapture = true;
    } else if (
      order.status === 'cancelled' &&
      (order.paymentStatus === 'captured' || order.paidAt)
    ) {
      return { success: true, duplicate: true, cancelled: true, order, tasks: [] };
    } else {
      throw new ConflictError('Booking state does not allow payment capture');
    }

    if (
      order.status === 'payment_processing' ||
      order.status === 'paid' ||
      order.status === 'assigning' ||
      order.status === 'assigned'
    ) {
      // Heal capture races: status may flip before Task.create succeeds (e.g. invalid category).
      const items = await BookingItem.find({ orderId: order.orderId }).select('taskId').lean();
      const linkedTaskIds = items.map((item) => item.taskId).filter(Boolean);
      const linkedTasks = linkedTaskIds.length
        ? await Task.find({ _id: { $in: linkedTaskIds } }).select('_id').lean()
        : [];
      const existingTaskIds = new Set(linkedTasks.map((task) => String(task._id)));
      const missingTasks =
        Boolean(order.pendingLines?.length) ||
        items.some((item) => !item.taskId || !existingTaskIds.has(String(item.taskId)));
      if (missingTasks) {
        await this.materializeBookingTasks(order);
      }
      let changed = false;
      if (!order.paymentEscrowId && params.escrowId) {
        order.paymentEscrowId = params.escrowId;
        changed = true;
      }
      if (!order.razorpayOrderId && params.razorpayOrderId) {
        order.razorpayOrderId = params.razorpayOrderId;
        changed = true;
      }
      if (params.razorpayPaymentId && order.razorpayPaymentId !== params.razorpayPaymentId) {
        order.razorpayPaymentId = params.razorpayPaymentId;
        changed = true;
      }
      if (order.paymentStatus !== 'captured') {
        order.paymentStatus = 'captured';
        changed = true;
      }
      if (order.escrowStatus !== 'held') {
        order.escrowStatus = 'held';
        changed = true;
      }
      if (!order.paidAt) {
        order.paidAt = new Date();
        changed = true;
      }
      const materialization = await this.getPaymentMaterializationSummary(order);
      const existingItems = await BookingItem.find({ orderId: order.orderId })
        .select('taskId skuSnapshot')
        .lean();
      const taskIds = existingItems.map((i) => i.taskId).filter(Boolean);
      const existingTasks = taskIds.length ? await Task.find({ _id: { $in: taskIds } }).lean() : [];
      if (
        !existingItems.length ||
        !materialization.allRequiredLinesMaterialized
      ) {
        throw new ConflictError('Captured payment has incomplete booking data and cannot be confirmed');
      }
      if (
        order.status === 'payment_processing' &&
        materialization.requiredTaskCount > 0 &&
        materialization.materializedTaskCount === materialization.requiredTaskCount
      ) {
        order.status =
          existingTasks.length > 0 && existingTasks.every((task) => Boolean(task.assigneeUid))
            ? 'assigned'
            : 'assigning';
        changed = true;
      }
      if (changed) {
        await order.save();
      }
      if (order.operationsCreated && order.paidAt && order.paymentEscrowId) {
        await Task.updateMany(
          { bookingOrderId: order.orderId, operationsCreated: true },
          { $set: { operationsPaymentStatus: 'paid' } },
        );
      }
      const primaryTaskId = existingTasks[0] ? String(existingTasks[0]._id) : params.taskId;
      const targetEscrowId = params.escrowId || order.paymentEscrowId;

      if (!duplicateCapture) {
        logger.info('Book Now order marked paid', {
          orderId: order.orderId,
          status: order.status,
          taskId: primaryTaskId,
          taskCount: existingTasks.length,
        });
      }

      if (targetEscrowId && primaryTaskId && !primaryTaskId.startsWith('booknow-pending-')) {
        try {
          await PaymentClient.linkTaskToBookingEscrow({
            escrowId: targetEscrowId,
            taskId: primaryTaskId,
            bookingOrderId: order.orderId,
            lineItemTaskIds: existingItems
              .filter((li) => li.taskId)
              .map((li) => ({
                packageSlug: li.skuSnapshot?.slug,
                taskId: String(li.taskId),
              })),
          });
        } catch (linkErr: any) {
          logger.warn('Failed to link real taskId in onPaymentCaptured (duplicate branch)', {
            orderId: order.orderId,
            escrowId: targetEscrowId,
            error: linkErr.message,
          });
        }
      }

      // If already assigned, automatically link performer to escrow
      if (order.status === 'assigned') {
        const task =
          (await Task.findById(params.taskId).lean()) ||
          (existingTasks.length > 0 ? existingTasks[0] : null);
        if (task && task.assigneeUid && targetEscrowId) {
          try {
            const attach = await PaymentClient.attachPerformerToEscrow({
              escrowId: targetEscrowId,
              performerUid: task.assigneeUid,
            });
            if (attach.success) {
              logger.info('Self-healed escrow attachment on post-payment capture', {
                orderId: order.orderId,
                escrowId: targetEscrowId,
                performerUid: task.assigneeUid,
              });
            } else {
              logger.warn('Failed self-healed escrow attachment', {
                orderId: order.orderId,
                error: attach.error,
              });
            }
          } catch (err: any) {
            logger.error('Error during self-healed escrow attachment', {
              orderId: order.orderId,
              error: err.message,
            });
          }
        }
      }

      return {
        success: true,
        ...(duplicateCapture ? { duplicate: true } : {}),
        order,
        ...materialization,
      };
    }
    throw new ConflictError('Booking state does not allow payment capture');
  }

  /** Detect Hourly Helper order from items / pending lines / linked tasks. */
  static async isHourlyBookingOrder(orderId: string): Promise<boolean> {
    const order = await BookingOrder.findOne({ orderId }).select('pendingLines').lean();
    if (!order) return false;
    const items = await BookingItem.find({ orderId }).select('skuSnapshot taskId').lean();
    const taskIds = items.map((i) => i.taskId).filter(Boolean);
    const tasks = taskIds.length
      ? await Task.find({ _id: { $in: taskIds } })
          .select('categorySlug budget.type')
          .lean()
      : [];

    return isHourlyBookingFromHints([
      ...items.map((item) => ({
        categorySlug: item.skuSnapshot?.categorySlug,
        skuSlug: item.skuSnapshot?.slug,
      })),
      ...((order.pendingLines || []) as Array<Record<string, unknown>>).map((line) => ({
        categorySlug: (line.categorySlug as string) || undefined,
        skuSlug: (line.skuSlug as string) || (line.packageId as string) || undefined,
        pricingUnit: (line.pricingUnit as string) || undefined,
      })),
      ...tasks.map((task) => ({
        categorySlug: task.categorySlug,
        pricingUnit: task.budget?.type,
      })),
    ]);
  }

  /** Multi-day consultation project order (bookingKind project on order or task). */
  static async isProjectBookingOrder(orderId: string): Promise<boolean> {
    const order = await BookingOrder.findOne({ orderId }).select('bookingKind').lean();
    if (String(order?.bookingKind || '').trim().toLowerCase() === 'project') {
      return true;
    }
    const items = await BookingItem.find({ orderId }).select('taskId bookingKind').lean();
    if (items.some((i) => String(i.bookingKind || '').trim().toLowerCase() === 'project')) {
      return true;
    }
    const taskIds = items.map((i) => i.taskId).filter(Boolean);
    if (!taskIds.length) return false;
    const projectTask = await Task.findOne({
      _id: { $in: taskIds },
      $or: [
        { bookingKind: 'project' },
        { projectExecution: { $exists: true, $ne: null } },
      ],
    })
      .select('_id')
      .lean();
    return Boolean(projectTask);
  }

  /**
   * Multi-day project cancel — evaluate proration, settle via payment precomputed settlement,
   * then cancel booking/tasks. Allows cancel while in_progress (unlike standard Book Now).
   */
  static async cancelProjectBookingOrder(
    orderId: string,
    customerUid: string,
    reason?: string,
  ) {
    const order = await BookingOrder.findOne({ orderId });
    if (!order) throw new NotFoundError('Booking not found');
    if (order.customerUid !== customerUid) throw new ForbiddenError('Not your booking');
    if (['cancelled', 'refunded'].includes(order.status)) {
      throw new BadRequestError(`Cannot cancel booking in status ${order.status}`);
    }

    const items = await BookingItem.find({ orderId });
    const taskIds = items.map((i) => i.taskId).filter(Boolean);
    const tasks = taskIds.length ? await Task.find({ _id: { $in: taskIds } }) : [];
    const primaryTask =
      tasks.find((t) => String((t as { bookingKind?: string }).bookingKind || '') === 'project') ||
      tasks.find((t) => Boolean((t as { projectExecution?: unknown }).projectExecution)) ||
      tasks[0];

    if (!primaryTask) {
      throw new NotFoundError('Project task not found for this booking');
    }

    const execution = (primaryTask as {
      projectExecution?: {
        status?: string;
        totalPlannedDays?: number;
        completedDayCount?: number;
        activeDayNumber?: number | null;
        plannedStartDate?: Date;
      };
    }).projectExecution;

    const partnerAssigned = isHelperAssignedOnTask(primaryTask);
    const partnerReachedLocation =
      partnerAssigned && BookingService.isBookNowPartnerReached(primaryTask);

    const projectStartDate = new Date(
      execution?.plannedStartDate ||
        primaryTask.scheduledDate ||
        order.scheduledDate ||
        order.createdAt,
    );
    const cancelledAt = new Date();
    const paidRupees = Number(order.total || order.subtotal || 0);
    const paidAmountPaise = Math.max(0, Math.round(paidRupees * 100));

    const evaluation = evaluateProjectCancellation({
      paidAmountPaise,
      cancelledAt,
      projectStartDate,
      partnerAssigned,
      partnerReachedLocation,
      projectStatus: execution?.status || null,
      totalPlannedDays: Number(execution?.totalPlannedDays || 1),
      completedDayCount: Number(execution?.completedDayCount || 0),
      activeDayNumber:
        execution?.activeDayNumber == null ? null : Number(execution.activeDayNumber),
      taskStatus: String(primaryTask.status || ''),
    });

    if (evaluation.status === 'DENIED') {
      throw new BadRequestError(
        evaluation.reason || 'Cannot cancel this project',
        evaluation.reasonCode || 'PROJECT_CANCEL_DENIED',
      );
    }

    const cancelReason =
      reason || evaluation.reason || 'Multi-day project cancelled by customer';
    let paymentCancellationResult: unknown = null;
    let refundFollowUpStatus: BookingRefundFollowUpStatus = order.paidAt
      ? 'initiated'
      : 'not_required';
    let refundFollowUpError: string | undefined;

    if (order.paidAt) {
      const payResult = await PaymentClient.cancelHourlyWithSettlement({
        bookingOrderId: orderId,
        escrowId: order.paymentEscrowId || undefined,
        taskId: String(primaryTask._id),
        reason: cancelReason,
        userId: customerUid,
        cancelledBy: 'poster',
        taskStartDate: projectStartDate.toISOString(),
        assignedAt: primaryTask.assignedAt
          ? new Date(primaryTask.assignedAt).toISOString()
          : null,
        settlement: evaluation.settlement,
      });
      paymentCancellationResult = payResult;
      if (!payResult.success) {
        refundFollowUpStatus = 'pending_admin';
        refundFollowUpError = formatPaymentCancellationError(
          payResult.error,
          'Failed to settle project cancellation payment',
        );
        logger.error('Project cancellation proceeding with refund pending admin review', {
          orderId,
          taskId: String(primaryTask._id),
          error: refundFollowUpError,
        });
      }
    }

    for (const task of tasks) {
      if (String(task.status || '') === 'cancelled') continue;
      task.status = 'cancelled';
      task.cancelledAt = cancelledAt;
      task.cancellationReason = cancelReason;
      task.cancellationRefundStatus = resolveCancellationRefundStatus(
        paymentCancellationResult,
        order.paidAt ? evaluation.settlement.refundAmountPaise : 0,
        refundFollowUpStatus,
      );
      task.cancellationRefundId = extractCancellationRefundId(paymentCancellationResult);
      if (task.projectExecution) {
        const pe = task.projectExecution as {
          status?: string;
          activeDayNumber?: number | null;
          completedAt?: Date;
        };
        if (pe.status !== 'completed' && pe.status !== 'ended_early') {
          pe.status = 'ended_early';
          pe.activeDayNumber = null;
          pe.completedAt = cancelledAt;
          task.markModified('projectExecution');
        }
      }
      await task.save();

      if (isHelperAssignedOnTask(task)) {
        void notifyPartnerOnTaskCancelledByCustomer({
          task,
          cancellerUid: customerUid,
          reason: cancelReason,
        });
      }
    }

    for (const item of items) {
      if (item.status === 'cancelled') continue;
      item.status = 'cancelled';
      item.cancelledAt = cancelledAt;
      item.cancellationReason = cancelReason;
      item.refundFollowUpStatus = refundFollowUpStatus;
      item.refundFollowUpError = refundFollowUpError;
      await item.save();
    }

    order.status =
      order.paidAt && refundFollowUpStatus !== 'pending_admin'
        ? 'refunded'
        : 'cancelled';
    order.cancelledAt = cancelledAt;
    order.cancellationReason = cancelReason;
    order.refundFollowUpStatus = refundFollowUpStatus;
    order.refundFollowUpError = refundFollowUpError;
    await order.save();

    void BookingService.notifyCustomerOnBookingCancelled({
      customerUid,
      orderId,
      taskId: primaryTask ? String(primaryTask._id) : undefined,
      taskTitle: primaryTask?.title || 'Project Booking',
      isPaidOrRefund: Boolean(order.paidAt),
    });
    await BookingService.notifyOperationsOnBookingCancelled({
      orderId,
      taskId: String(primaryTask._id),
      taskTitle: primaryTask.title || 'Project Booking',
      customerUid,
      cancellationReason: cancelReason,
      refundFollowUpStatus,
      refundAmount:
        extractCancellationRefundAmount(paymentCancellationResult) ||
        (evaluation.settlement.refundAmountPaise / 100).toFixed(2),
      refundError: refundFollowUpError,
    });

    logger.info('Project booking cancelled', {
      orderId,
      taskId: String(primaryTask._id),
      tier: evaluation.tier,
      policyKey: evaluation.policyKey,
      refundAmountPaise: evaluation.settlement.refundAmountPaise,
      workDaysCounted: evaluation.workDaysCounted,
    });

    return {
      order,
      items,
      projectCancellation: evaluation,
      refundPending: refundFollowUpStatus === 'pending_admin',
    };
  }

  /**
   * Hourly Helper cancel — evaluate fees, execute CancellationSettlement via payment,
   * then persist snapshot and cancel booking/tasks.
   */
  static async cancelHourlyBookingOrder(
    orderId: string,
    customerUid: string,
    reason?: string,
  ): Promise<{
    order: Awaited<ReturnType<typeof BookingOrder.findOne>>;
    items: Awaited<ReturnType<typeof BookingItem.find>>;
    hourlyCancellation: HourlyCancellationOrchestratorResult;
    settlementPending: boolean;
    refundPending: boolean;
  }> {
    const hourlyCancellation = await cancelHourlyBooking({
      orderId,
      actorUid: customerUid,
      cancelledBy: 'CUSTOMER',
    });

    if (
      hourlyCancellation.outcome === 'EVALUATED' &&
      hourlyCancellation.result?.status === 'DENIED'
    ) {
      throw new BadRequestError(
        hourlyCancellation.result.reason || 'Cannot cancel this booking',
        hourlyCancellation.result.reasonCode,
      );
    }

    if (hourlyCancellation.outcome === 'UNPAID_ABANDONED') {
      const order = await BookingOrder.findOne({ orderId });
      if (!order) throw new NotFoundError('Booking not found');
      const items = await BookingItem.find({ orderId });
      return {
        order,
        items,
        hourlyCancellation,
        settlementPending: false,
        refundPending: false,
      };
    }

    if (hourlyCancellation.outcome === 'IDEMPOTENT') {
      const order = await BookingOrder.findOne({ orderId });
      if (!order) throw new NotFoundError('Booking not found');
      const items = await BookingItem.find({ orderId });
      return {
        order,
        items,
        hourlyCancellation,
        settlementPending: false,
        refundPending: false,
      };
    }

    const result = hourlyCancellation.result;
    if (!result || result.status !== 'ALLOWED') {
      throw new BadRequestError('Hourly cancellation could not be evaluated');
    }

    const order = await BookingOrder.findOne({ orderId });
    if (!order) throw new NotFoundError('Booking not found');
    const items = await BookingItem.find({ orderId });
    const taskIds = items.map((i) => i.taskId).filter(Boolean);
    const tasks = taskIds.length
      ? await Task.find({ _id: { $in: taskIds } })
      : [];
    const primaryTask = tasks[0];
    const primaryItem = items.find((i) => i.status !== 'cancelled') || items[0];

    const taskStartDate = resolveTaskStartForCancellationPolicy({
      scheduledDate: primaryTask?.scheduledDate ?? primaryItem?.scheduledDate ?? order.scheduledDate,
      scheduledTimeStart:
        primaryTask?.scheduledTimeStart ??
        primaryItem?.scheduledTimeStart ??
        order.scheduledTimeStart,
      timeSlot: primaryTask?.timeSlot ?? order.timeSlot,
      orderScheduledDate: order.scheduledDate,
      orderScheduledTimeStart: order.scheduledTimeStart ?? order.timeSlot,
      orderTimeSlot: order.timeSlot,
    }).toISOString();
    const assignedAtIso = primaryTask?.assignedAt
      ? new Date(primaryTask.assignedAt).toISOString()
      : null;

    const cancelReason =
      reason || result.reason || 'Hourly Helper cancelled by customer';
    let paymentCancellationResult: unknown = null;
    let refundFollowUpStatus: BookingRefundFollowUpStatus = order.paidAt
      ? 'initiated'
      : 'not_required';
    let refundFollowUpError: string | undefined;

    // Payment first — settlement only, no fee recalculation.
    if (order.paidAt) {
      const payResult = await PaymentClient.cancelHourlyWithSettlement({
        bookingOrderId: orderId,
        escrowId: order.paymentEscrowId || undefined,
        taskId: primaryTask ? String(primaryTask._id) : undefined,
        reason: cancelReason,
        userId: customerUid,
        cancelledBy: 'poster',
        taskStartDate,
        assignedAt: assignedAtIso,
        settlement: result.settlement,
      });
      paymentCancellationResult = payResult;
      if (!payResult.success) {
        refundFollowUpStatus = 'pending_admin';
        refundFollowUpError = formatPaymentCancellationError(
          payResult.error,
          'Failed to settle hourly cancellation payment',
        );
        logger.error('Hourly cancellation proceeding with refund pending admin review', {
          orderId,
          taskId: primaryTask ? String(primaryTask._id) : undefined,
          error: refundFollowUpError,
        });
      }
    }

    const evaluatedAt = new Date();
    order.cancellationResult = {
      ...result,
      evaluatedAt: evaluatedAt.toISOString(),
      cancelledBy: 'CUSTOMER',
    };
    order.status =
      order.paidAt && refundFollowUpStatus !== 'pending_admin'
        ? 'refunded'
        : 'cancelled';
    order.cancelledAt = evaluatedAt;
    order.cancellationReason = cancelReason;
    order.refundFollowUpStatus = refundFollowUpStatus;
    order.refundFollowUpError = refundFollowUpError;

    for (const task of tasks) {
      if (task.status === 'cancelled') continue;
      task.status = 'cancelled';
      task.cancelledAt = evaluatedAt;
      task.cancellationReason = cancelReason;
      task.cancellationRefundStatus = resolveCancellationRefundStatus(
        paymentCancellationResult,
        order.paidAt ? result.settlement.refundAmountPaise : 0,
        refundFollowUpStatus,
      );
      task.cancellationRefundId = extractCancellationRefundId(paymentCancellationResult);
      await task.save();

      if (isHelperAssignedOnTask(task)) {
        void notifyPartnerOnTaskCancelledByCustomer({
          task,
          cancellerUid: customerUid,
          reason: cancelReason,
        });
      }
    }

    for (const item of items) {
      if (item.status === 'cancelled') continue;
      item.status = 'cancelled';
      item.cancelledAt = evaluatedAt;
      item.cancellationReason = cancelReason;
      item.refundFollowUpStatus = refundFollowUpStatus;
      item.refundFollowUpError = refundFollowUpError;
      await item.save();
    }

    await order.save();

    void BookingService.notifyCustomerOnBookingCancelled({
      customerUid,
      orderId,
      taskId: tasks[0] ? String(tasks[0]._id) : undefined,
      taskTitle: tasks[0]?.title || 'Hourly Helper Booking',
      isPaidOrRefund: Boolean(order.paidAt),
    });
    await BookingService.notifyOperationsOnBookingCancelled({
      orderId,
      taskId: primaryTask ? String(primaryTask._id) : undefined,
      taskTitle: primaryTask?.title || 'Hourly Helper Booking',
      customerUid,
      cancellationReason: cancelReason,
      refundFollowUpStatus,
      refundAmount:
        extractCancellationRefundAmount(paymentCancellationResult) ||
        (result.settlement.refundAmountPaise / 100).toFixed(2),
      refundError: refundFollowUpError,
    });

    return {
      order,
      items,
      hourlyCancellation: {
        ...hourlyCancellation,
        bookingStatus: order.status,
      },
      settlementPending: refundFollowUpStatus === 'pending_admin',
      refundPending: refundFollowUpStatus === 'pending_admin',
    };
  }

  private static async getCategoryCancellationContext(
    orderItems: IBookingItem[],
    targetItem: IBookingItem,
  ) {
    const taskIds = orderItems
      .map((item) => item.taskId)
      .filter((taskId): taskId is NonNullable<typeof taskId> => Boolean(taskId));
    const tasks = await Task.find({ _id: { $in: taskIds } })
      .select({ status: 1, categorySlug: 1 })
      .lean();
    const taskById = new Map(tasks.map((task) => [String(task._id), task]));
    const getItemCategorySlug = (item: IBookingItem) =>
      item.skuSnapshot?.categorySlug ||
      (item.taskId ? taskById.get(String(item.taskId))?.categorySlug : undefined) ||
      '';
    const targetCategorySlug = getItemCategorySlug(targetItem);
    if (!targetCategorySlug) return null;

    const category = resolveParentCategory(targetCategorySlug);
    const categoryItems = orderItems.filter(
      (item) =>
        item.status !== 'cancelled' &&
        resolveParentCategory(getItemCategorySlug(item)).slug === category.slug,
    );
    if (categoryItems.length === 0) return null;

    const categorySlugs = Array.from(
      new Set([category.slug, ...categoryItems.map(getItemCategorySlug).filter(Boolean)]),
    );
    const [categoryDocs, hubDocs] = await Promise.all([
      ServiceCategory.find({ slug: { $in: categorySlugs } })
        .select({ slug: 1, name: 1, minOrderValue: 1 })
        .lean(),
      BookNowHubSection.find({ slug: { $in: categorySlugs } })
        .select({ slug: 1, title: 1, minOrderValue: 1 })
        .lean(),
    ]);

    const parentCategoryDoc = categoryDocs.find((doc) => doc.slug === category.slug);
    const parentHubDoc = hubDocs.find((doc) => doc.slug === category.slug);
    const childCategoryDoc = categoryDocs.find(
      (doc) =>
        resolveParentCategory(doc.slug).slug === category.slug &&
        typeof doc.minOrderValue === 'number',
    );
    const configuredMinimum =
      typeof parentHubDoc?.minOrderValue === 'number'
        ? parentHubDoc.minOrderValue
        : typeof parentCategoryDoc?.minOrderValue === 'number'
          ? parentCategoryDoc.minOrderValue
          : childCategoryDoc?.minOrderValue;
    const minimumConfig: CategoryMinimumConfig = {
      categoryId: parentCategoryDoc
        ? String(parentCategoryDoc._id)
        : childCategoryDoc
          ? String(childCategoryDoc._id)
          : undefined,
      categorySlug: category.slug,
      categoryName: parentHubDoc?.title || parentCategoryDoc?.name || category.label,
      minOrderValue: configuredMinimum,
      hasExplicitConfig: typeof configuredMinimum === 'number',
    };
    const isExemptCategory = categoryItems.every((item) =>
      isLineExemptFromMinimum({
        lineTotal: item.lineTotal,
        categorySlug: getItemCategorySlug(item),
      }),
    );
    const minimumBookingPrice = resolveEffectiveCategoryMinimum(
      minimumConfig,
      isExemptCategory ? 0 : undefined,
    );
    const remainingCategorySubtotal = categoryItems
      .filter((item) => String(item._id) !== String(targetItem._id))
      .reduce((total, item) => total + item.lineTotal, 0);
    const requiresConfirmation =
      !isExemptCategory &&
      remainingCategorySubtotal > 0 &&
      remainingCategorySubtotal < minimumBookingPrice;
    const cancellableItems = categoryItems.filter((item) => {
      const task = item.taskId ? taskById.get(String(item.taskId)) : undefined;
      return task?.status === 'open' || task?.status === 'assigned';
    });

    return {
      categoryName: minimumConfig.categoryName,
      minimumBookingPrice,
      remainingCategorySubtotal,
      requiresConfirmation,
      cancellableItems,
      blockedServiceCount: categoryItems.length - cancellableItems.length,
    };
  }

  static async quoteBookingItemCancellation(
    orderId: string,
    taskId: string,
    customerUid: string,
  ) {
    const order = await BookingOrder.findOne({ orderId });
    if (!order) throw new NotFoundError('Booking not found');
    if (order.customerUid !== customerUid) throw new ForbiddenError('Not your booking');
    if (['cancelled', 'refunded'].includes(order.status)) {
      throw new BadRequestError(`Cannot cancel booking in status ${order.status}`);
    }

    const items = await BookingItem.find({ orderId });
    const item =
      items.find((candidate) => String(candidate._id) === String(taskId)) ||
      items.find((candidate) => String(candidate.taskId) === String(taskId));
    if (!item) throw new NotFoundError('Service not found in this booking');
    if (item.status === 'cancelled') {
      throw new BadRequestError('This service is already cancelled');
    }
    if (item.packageGroupId) {
      throw new BadRequestError('Individual maintenance package visits cannot be cancelled');
    }
    const task = await Task.findById(item.taskId || taskId);
    if (!task) throw new NotFoundError('Task not found');
    if (task.status !== 'open' && task.status !== 'assigned') {
      throw new BadRequestError('This service can no longer be cancelled');
    }

    const categoryContext = item.packageGroupId
      ? null
      : await BookingService.getCategoryCancellationContext(items, item);
    return {
      requiresCategoryCancellationConfirmation:
        categoryContext?.requiresConfirmation ?? false,
      isWholeCategoryCancellation: categoryContext?.requiresConfirmation ?? false,
      categoryName: categoryContext?.categoryName,
      minimumBookingPrice: categoryContext?.minimumBookingPrice,
      remainingCategorySubtotal: categoryContext?.remainingCategorySubtotal,
      cancellableServiceCount: categoryContext?.cancellableItems.length,
      blockedServiceCount: categoryContext?.blockedServiceCount,
    };
  }

  static async cancelMaintenancePackage(
    orderId: string,
    packageGroupId: string,
    customerUid: string,
    reason?: string,
  ) {
    const order = await BookingOrder.findOne({ orderId });
    if (!order) throw new NotFoundError('Booking not found');
    if (order.customerUid !== customerUid) throw new ForbiddenError('Not your booking');
    if (['cancelled', 'refunded'].includes(order.status)) {
      throw new BadRequestError(`Cannot cancel booking in status ${order.status}`);
    }

    const items = await BookingItem.find({ orderId });
    const packageItems = items
      .filter((item) => item.packageGroupId === packageGroupId)
      .sort((a, b) => Number(a.packageVisitNumber || 0) - Number(b.packageVisitNumber || 0));
    if (!packageItems.length) {
      throw new NotFoundError('Maintenance package not found in this booking');
    }
    if (packageItems.some((item) => item.status === 'cancelled')) {
      throw new BadRequestError('This maintenance package is already cancelled');
    }
    const visitCount = Number(packageItems[0].packageVisitCount || 0);
    if (
      visitCount < 2 ||
      packageItems.length !== visitCount ||
      packageItems.some((item, index) => Number(item.packageVisitNumber) !== index + 1)
    ) {
      throw new BadRequestError('Maintenance package visits are incomplete and cannot be cancelled');
    }

    const taskIds = packageItems.map((item) => item.taskId).filter(Boolean);
    const tasks = taskIds.length ? await Task.find({ _id: { $in: taskIds } }) : [];
    const taskById = new Map(tasks.map((task) => [String(task._id), task]));
    const completedOrStarted = packageItems.some((item) => {
      const task = item.taskId ? taskById.get(String(item.taskId)) : undefined;
      const taskStatus = String(task?.status || '').toLowerCase();
      return (
        item.packageScheduleStatus === 'completed' ||
        (task &&
          (['completed', 'in_progress', 'started', 'review', 'completed_pending_review'].includes(
            taskStatus,
          ) ||
            Boolean(task.startedAt || task.journeyStarted?.at || task.onTheWayAt || task.arrivedAt)))
      );
    });
    if (completedOrStarted) {
      throw new BadRequestError('A maintenance package can only be cancelled before Visit 1 begins');
    }

    const firstVisit = packageItems.find((item) => item.packageVisitNumber === 1);
    const firstTask = firstVisit?.taskId
      ? taskById.get(String(firstVisit.taskId))
      : undefined;
    if (!firstVisit?.scheduledDate || !firstTask) {
      throw new BadRequestError('The first package visit must be booked before cancellation');
    }
    for (const task of tasks) {
      if (task.status !== 'open' && task.status !== 'assigned') {
        throw new BadRequestError('A maintenance package can only be cancelled before Visit 1 begins');
      }
    }

    const remainingOutsidePackage = items.filter(
      (item) => item.status !== 'cancelled' && item.packageGroupId !== packageGroupId,
    );
    const firstTaskStartIso = resolveTaskStartForCancellationPolicy({
      scheduledDate: firstTask.scheduledDate,
      scheduledTimeStart: firstTask.scheduledTimeStart,
      timeSlot: firstTask.timeSlot,
      orderScheduledDate: firstVisit.scheduledDate ?? order.scheduledDate,
      orderScheduledTimeStart:
        firstVisit.scheduledTimeStart ?? order.scheduledTimeStart ?? order.timeSlot,
      orderTimeSlot: order.timeSlot,
    }).toISOString();
    let refundFollowUpStatus: BookingRefundFollowUpStatus = order.paidAt
      ? 'initiated'
      : 'not_required';
    let refundFollowUpError: string | undefined;
    const paymentCancellationResults: unknown[] = [];
    const cancelledAt = new Date();
    let allEarlierRefundsSucceeded = true;

    for (let index = 0; index < packageItems.length; index += 1) {
      const item = packageItems[index];
      const task = item.taskId ? taskById.get(String(item.taskId)) : undefined;
      let paymentCancellationResult: unknown = null;
      if (order.paidAt) {
        const partnerAssigned = Boolean(task && isHelperAssignedOnTask(task));
        const partnerReachedLocation =
          Boolean(task && partnerAssigned && BookingService.isBookNowPartnerReached(task));
        const paymentLineId =
          `${pendingBookNowTaskId(orderId)}:maintenance:${encodeURIComponent(packageGroupId)}:visit-${item.packageVisitNumber}`;
        const refundResult = await PaymentClient.partialRefundBookNowLineItem({
          bookingOrderId: orderId,
          taskId: paymentLineId,
          lineAmountRupees: item.lineTotal,
          taskStartDate: firstTaskStartIso,
          assignedAt: task?.assignedAt ? new Date(task.assignedAt).toISOString() : null,
          reason: reason || 'Maintenance package cancelled by customer before Visit 1',
          userId: customerUid,
          taskTitle: task?.title || item.skuSnapshot?.name || 'Maintenance package visit',
          isLastActiveItem:
            remainingOutsidePackage.length === 0 &&
            index === packageItems.length - 1 &&
            allEarlierRefundsSucceeded,
          catalogId: item.skuSnapshot?.categorySlug || task?.categorySlug,
          partnerReachedLocation,
          partnerAssigned,
        });
        if (!refundResult.success) {
          allEarlierRefundsSucceeded = false;
          refundFollowUpStatus = 'pending_admin';
          refundFollowUpError = formatPaymentCancellationError(
            refundResult.error,
            'Refund failed for this maintenance package',
          );
          logger.error('Maintenance package cancellation refund requires admin review', {
            orderId,
            packageGroupId,
            visitNumber: item.packageVisitNumber,
            error: refundFollowUpError,
          });
        } else {
          paymentCancellationResult = refundResult;
          paymentCancellationResults.push(refundResult);
        }
      }

      if (task) {
        task.status = 'cancelled';
        task.cancelledAt = cancelledAt;
        task.cancellationReason = reason || 'Maintenance package cancelled by customer';
        task.cancellationRefundStatus = resolveCancellationRefundStatus(
          paymentCancellationResult,
          0,
          refundFollowUpStatus,
        );
        task.cancellationRefundId = extractCancellationRefundId(paymentCancellationResult);
        await task.save();
        if (isHelperAssignedOnTask(task)) {
          void notifyPartnerOnTaskCancelledByCustomer({
            task,
            cancellerUid: customerUid,
            reason: reason || 'Maintenance package cancelled by customer',
          });
        }
      }

      item.status = 'cancelled';
      item.cancelledAt = cancelledAt;
      item.cancellationReason = reason || 'Maintenance package cancelled by customer';
      item.refundFollowUpStatus = refundFollowUpStatus;
      item.refundFollowUpError = refundFollowUpError;
      await item.save();
    }

    if (remainingOutsidePackage.length === 0) {
      order.status =
        order.paidAt && refundFollowUpStatus !== 'pending_admin'
          ? 'refunded'
          : 'cancelled';
      order.cancelledAt = cancelledAt;
      order.cancellationReason = reason || 'Maintenance package cancelled by customer';
      order.refundFollowUpStatus = refundFollowUpStatus;
      order.refundFollowUpError = refundFollowUpError;
    }
    await order.save();

    void BookingService.notifyCustomerOnBookingCancelled({
      customerUid,
      orderId,
      taskId: String(firstTask._id),
      taskTitle: firstTask.title || packageItems[0].skuSnapshot?.name || 'Maintenance package',
      isPaidOrRefund: Boolean(order.paidAt || paymentCancellationResults.length),
    });
    await BookingService.notifyOperationsOnBookingCancelled({
      orderId,
      taskId: String(firstTask._id),
      taskTitle: firstTask.title || packageItems[0].skuSnapshot?.name || 'Maintenance package',
      customerUid,
      cancellationReason: reason || 'Maintenance package cancelled by customer',
      refundFollowUpStatus,
      refundAmount: paymentCancellationResults
        .map((result) => Number(extractCancellationRefundAmount(result) || 0))
        .reduce((sum, amount) => sum + amount, 0)
        .toFixed(2),
      refundError: refundFollowUpError,
    });

    return {
      order,
      packageGroupId,
      cancelledVisitCount: packageItems.length,
      refundFollowUpStatus,
      refundPending: refundFollowUpStatus === 'pending_admin',
      paymentCancellationResults,
    };
  }

  static async cancelBookingItem(
    orderId: string,
    taskId: string,
    customerUid: string,
    reason?: string,
    confirmCategoryCancellation = false,
    skipCategoryMinimumCheck = false,
  ) {
    const order = await BookingOrder.findOne({ orderId });
    if (!order) throw new NotFoundError('Booking not found');
    if (order.customerUid !== customerUid) throw new ForbiddenError('Not your booking');
    if (['cancelled', 'refunded'].includes(order.status)) {
      throw new BadRequestError(`Cannot cancel booking in status ${order.status}`);
    }

    const items = await BookingItem.find({ orderId });
    const item =
      items.find((i) => String(i._id) === String(taskId)) ||
      items.find((i) => String(i.taskId) === String(taskId));
    if (!item) throw new NotFoundError('Service not found in this booking');
    if (item.status === 'cancelled') {
      throw new BadRequestError('This service is already cancelled');
    }
    if (item.packageGroupId) {
      throw new BadRequestError('Individual maintenance package visits cannot be cancelled');
    }

    // The item endpoint must not turn a single-service action into a whole-order cancellation.
    // Special hourly/project settlement is safe here only when this is the last active line.
    if (hasSingleActiveBookingItem(items)) {
      if (await BookingService.isHourlyBookingOrder(orderId)) {
        return BookingService.cancelHourlyBookingOrder(orderId, customerUid, reason);
      }
      if (await BookingService.isProjectBookingOrder(orderId)) {
        return BookingService.cancelProjectBookingOrder(orderId, customerUid, reason);
      }
    }

    const task = await Task.findById(item.taskId || taskId);
    if (!task) throw new NotFoundError('Task not found');
    if (task.status !== 'open' && task.status !== 'assigned') {
      throw new BadRequestError('This service can no longer be cancelled');
    }

    if (!skipCategoryMinimumCheck && !item.packageGroupId) {
      const categoryContext = await BookingService.getCategoryCancellationContext(items, item);
      if (
        categoryContext?.requiresConfirmation &&
        !confirmCategoryCancellation
      ) {
        return {
          requiresCategoryCancellationConfirmation: true,
          isWholeCategoryCancellation: true,
          categoryName: categoryContext.categoryName,
          minimumBookingPrice: categoryContext.minimumBookingPrice,
          remainingCategorySubtotal: categoryContext.remainingCategorySubtotal,
          cancellableServiceCount: categoryContext.cancellableItems.length,
          blockedServiceCount: categoryContext.blockedServiceCount,
        };
      }

      if (
        confirmCategoryCancellation &&
        categoryContext?.requiresConfirmation &&
        categoryContext
      ) {
        const cancelledServices: unknown[] = [];
        const failedServices: Array<{ taskId: string; error: string }> = [];
        let refundPendingCount = 0;
        for (const categoryItem of categoryContext.cancellableItems) {
          if (!categoryItem.taskId) continue;
          try {
            const result = await BookingService.cancelBookingItem(
              orderId,
              String(categoryItem.taskId),
              customerUid,
              reason,
              true,
              true,
            );
            cancelledServices.push(result);
            if ('refundPending' in result && result.refundPending) {
              refundPendingCount += 1;
            }
          } catch (error) {
            failedServices.push({
              taskId: String(categoryItem.taskId),
              error: error instanceof Error ? error.message : 'Cancellation failed',
            });
          }
        }
        return {
          categoryCancellation: true,
          isWholeCategoryCancellation: true,
          categoryName: categoryContext.categoryName,
          cancelledServices,
          refundPendingCount,
          failedServices,
          blockedServiceCount: categoryContext.blockedServiceCount,
          partialFailure: failedServices.length > 0,
        };
      }
    }

    const remainingActive = items.filter(
      (i) => i.status !== 'cancelled' && String(i._id) !== String(item._id),
    );
    const isLastActiveItem = remainingActive.length === 0;
    const isMultiItem = items.length > 1;
    let paymentCancellationResult: unknown = null;
    let refundFollowUpStatus: BookingRefundFollowUpStatus = order.paidAt
      ? 'initiated'
      : 'not_required';
    let refundFollowUpError: string | undefined;

    const taskStartIso = resolveTaskStartForCancellationPolicy({
      scheduledDate: task.scheduledDate,
      scheduledTimeStart: task.scheduledTimeStart,
      timeSlot: task.timeSlot,
      orderScheduledDate: item.scheduledDate ?? order.scheduledDate,
      orderScheduledTimeStart:
        item.scheduledTimeStart ?? order.scheduledTimeStart ?? order.timeSlot,
      orderTimeSlot: order.timeSlot,
    }).toISOString();
    const assignedAtIso = task.assignedAt
      ? new Date(task.assignedAt).toISOString()
      : null;
    const catalogId = item.skuSnapshot?.categorySlug || task.categorySlug;
    const partnerAssigned = isHelperAssignedOnTask(task);
    const partnerReachedLocation =
      partnerAssigned && BookingService.isBookNowPartnerReached(task);

    logger.info('Book Now item cancel: assignment gate', {
      orderId,
      taskId: String(taskId),
      partnerAssigned,
      partnerReachedLocation,
      paid: Boolean(order.paidAt),
    });

    if (order.paidAt) {
      if (isMultiItem) {
        const refundResult = await PaymentClient.partialRefundBookNowLineItem({
          bookingOrderId: orderId,
          taskId: String(taskId),
          lineAmountRupees: item.lineTotal,
          taskStartDate: taskStartIso,
          assignedAt: assignedAtIso,
          reason: reason || 'Book Now service cancelled by customer',
          userId: customerUid,
          taskTitle: task.title,
          isLastActiveItem,
          catalogId,
          partnerReachedLocation,
          partnerAssigned,
        });
        if (!refundResult.success) {
          refundFollowUpStatus = 'pending_admin';
          refundFollowUpError = formatPaymentCancellationError(
            refundResult.error,
            'Refund failed for this service',
          );
          logger.error('Book Now service cancellation proceeding with refund pending admin review', {
            orderId,
            taskId: String(task._id),
            error: refundFollowUpError,
          });
        } else {
          paymentCancellationResult = refundResult;
        }
      } else {
        const refundResult = await PaymentClient.cancelPaymentForTask({
          taskId: String(task._id),
          bookingOrderId: orderId,
          escrowId: order.paymentEscrowId || undefined,
          reason: reason || 'Book Now cancelled by customer',
          userId: customerUid,
          cancelledBy: 'poster',
          taskStartDate: taskStartIso,
          assignedAt: assignedAtIso,
          feeBaseAmount: item.lineTotal,
          taskTitle: task.title,
          catalogId,
          partnerReachedLocation,
          partnerAssigned,
        });
        if (!refundResult.success) {
          refundFollowUpStatus = 'pending_admin';
          refundFollowUpError = formatPaymentCancellationError(
            refundResult.error,
            'Refund failed for this service',
          );
          logger.error('Book Now service cancellation proceeding with refund pending admin review', {
            orderId,
            taskId: String(task._id),
            error: refundFollowUpError,
          });
        } else {
          paymentCancellationResult = refundResult;
        }
      }
    }

    task.status = 'cancelled';
    task.cancelledAt = new Date();
    task.cancellationReason = reason || 'Cancelled by customer';
    task.cancellationRefundStatus = resolveCancellationRefundStatus(
      paymentCancellationResult,
      0,
      refundFollowUpStatus,
    );
    task.cancellationRefundId = extractCancellationRefundId(paymentCancellationResult);
    await task.save();

    if (isHelperAssignedOnTask(task)) {
      void notifyPartnerOnTaskCancelledByCustomer({
        task,
        cancellerUid: customerUid,
        reason: reason || 'Cancelled by customer',
      });
    }

    item.status = 'cancelled';
    item.cancelledAt = new Date();
    item.cancellationReason = reason || 'Cancelled by customer';
    item.refundFollowUpStatus = refundFollowUpStatus;
    item.refundFollowUpError = refundFollowUpError;
    await item.save();

    if (isLastActiveItem) {
      order.status =
        order.paidAt && refundFollowUpStatus !== 'pending_admin'
          ? 'refunded'
          : 'cancelled';
      order.cancelledAt = new Date();
      order.cancellationReason = reason;
      order.refundFollowUpStatus = refundFollowUpStatus;
      order.refundFollowUpError = refundFollowUpError;
    }

    await order.save();

    void BookingService.notifyCustomerOnBookingCancelled({
      customerUid,
      orderId,
      taskId: String(task._id),
      taskTitle: task.title || item.skuSnapshot?.name || 'Booking',
      isPaidOrRefund: Boolean(order.paidAt || (paymentCancellationResult as any)?.success),
    });
    await BookingService.notifyOperationsOnBookingCancelled({
      orderId,
      taskId: String(task._id),
      taskTitle: task.title || item.skuSnapshot?.name || 'Booking',
      customerUid,
      cancellationReason: reason || 'Cancelled by customer',
      refundFollowUpStatus,
      refundAmount: extractCancellationRefundAmount(paymentCancellationResult),
      refundError: refundFollowUpError,
    });

    return {
      order,
      item,
      remainingItems: remainingActive,
      paymentCancellationResult,
      refundPending: refundFollowUpStatus === 'pending_admin',
    };
  }

  static async cancelBooking(orderId: string, customerUid: string, reason?: string) {
    if (await BookingService.isHourlyBookingOrder(orderId)) {
      return BookingService.cancelHourlyBookingOrder(orderId, customerUid, reason);
    }

    if (await BookingService.isProjectBookingOrder(orderId)) {
      return BookingService.cancelProjectBookingOrder(orderId, customerUid, reason);
    }

    const order = await BookingOrder.findOne({ orderId });
    if (!order) throw new NotFoundError('Booking not found');
    if (order.customerUid !== customerUid) throw new ForbiddenError('Not your booking');
    if (['cancelled', 'refunded'].includes(order.status)) {
      throw new BadRequestError(`Cannot cancel booking in status ${order.status}`);
    }
    if (order.status === 'awaiting_payment' && !order.paidAt) {
      return abandonUnpaidBookingOrder(orderId, customerUid);
    }
    if (order.status === 'payment_processing' && !order.paidAt) {
      throw new ConflictError('Payment confirmation is in progress; booking was not cancelled');
    }

    const items = await BookingItem.find({
      orderId,
      status: { $ne: 'cancelled' },
    });
    if (items.some((item) => Boolean(item.packageGroupId))) {
      throw new BadRequestError(
        'Maintenance packages must be cancelled through the package cancellation action',
      );
    }
    const taskIds = items.map((i) => i.taskId).filter(Boolean);
    let refundAttempted = false;
    let paymentCancellationResult: unknown = null;
    let refundFollowUpStatus: BookingRefundFollowUpStatus = order.paidAt
      ? 'initiated'
      : 'not_required';
    let refundFollowUpError: string | undefined;

    for (const taskId of taskIds) {
      const task = await Task.findById(taskId);
      if (!task) continue;
      if (task.status !== 'open' && task.status !== 'assigned') {
        throw new BadRequestError('Task already in progress');
      }

      if (order.paidAt && !refundAttempted) {
        refundAttempted = true;
        const firstItem = items.find((i) => String(i.taskId) === String(task._id)) || items[0];
        const partnerAssigned = isHelperAssignedOnTask(task);
        const assignedAtIso = task.assignedAt
          ? new Date(task.assignedAt).toISOString()
          : null;
        const partnerReachedLocation =
          partnerAssigned && BookingService.isBookNowPartnerReached(task);
        logger.info('Book Now order cancel: assignment gate', {
          orderId,
          taskId: String(task._id),
          partnerAssigned,
          partnerReachedLocation,
          paid: true,
        });
        const refundResult = await PaymentClient.cancelPaymentForTask({
          taskId: String(task._id),
          bookingOrderId: orderId,
          escrowId: order.paymentEscrowId || undefined,
          reason: reason || 'Book Now cancelled by customer',
          userId: customerUid,
          cancelledBy: 'poster',
          taskStartDate: resolveTaskStartForCancellationPolicy({
            scheduledDate: task.scheduledDate,
            scheduledTimeStart: task.scheduledTimeStart,
            timeSlot: task.timeSlot,
            orderScheduledDate: firstItem?.scheduledDate ?? order.scheduledDate,
            orderScheduledTimeStart:
              firstItem?.scheduledTimeStart ??
              order.scheduledTimeStart ??
              order.timeSlot,
            orderTimeSlot: order.timeSlot,
          }).toISOString(),
          assignedAt: assignedAtIso,
          feeBaseAmount: order.subtotal,
          taskTitle: task.title,
          catalogId: firstItem?.skuSnapshot?.categorySlug || task.categorySlug,
          partnerReachedLocation,
          partnerAssigned,
        });
        if (!refundResult.success) {
          refundFollowUpStatus = 'pending_admin';
          refundFollowUpError = formatPaymentCancellationError(
            refundResult.error,
            'Refund failed for this booking',
          );
          logger.error('Book Now cancellation proceeding with refund pending admin review', {
            orderId,
            taskId: String(task._id),
            error: refundFollowUpError,
          });
        } else {
          paymentCancellationResult = refundResult;
        }
      }

      task.status = 'cancelled';
      task.cancelledAt = new Date();
      task.cancellationReason = reason || 'Cancelled by customer';
      task.cancellationRefundStatus = resolveCancellationRefundStatus(
        paymentCancellationResult,
        0,
        refundFollowUpStatus,
      );
      task.cancellationRefundId = extractCancellationRefundId(paymentCancellationResult);
      await task.save();

      if (isHelperAssignedOnTask(task)) {
        void notifyPartnerOnTaskCancelledByCustomer({
          task,
          cancellerUid: customerUid,
          reason: reason || 'Cancelled by customer',
        });
      }
    }

    if (order.paidAt && !refundAttempted) {
      refundFollowUpStatus = 'pending_admin';
      refundFollowUpError = 'No task was available to process the cancellation refund';
      logger.error('Paid Book Now cancellation has no task to process its refund', { orderId });
    }

    for (const item of items) {
      if (item.status === 'cancelled') continue;
      item.status = 'cancelled';
      item.cancelledAt = new Date();
      item.cancellationReason = reason || 'Cancelled by customer';
      item.refundFollowUpStatus = refundFollowUpStatus;
      item.refundFollowUpError = refundFollowUpError;
      await item.save();
    }

    order.status =
      order.paidAt && refundFollowUpStatus !== 'pending_admin'
        ? 'refunded'
        : 'cancelled';
    order.cancelledAt = new Date();
    order.cancellationReason = reason;
    order.refundFollowUpStatus = refundFollowUpStatus;
    order.refundFollowUpError = refundFollowUpError;
    await order.save();

    void BookingService.notifyCustomerOnBookingCancelled({
      customerUid,
      orderId,
      taskId: taskIds[0] ? String(taskIds[0]) : undefined,
      taskTitle: items[0]?.skuSnapshot?.name || 'Booking',
      isPaidOrRefund: Boolean(order.paidAt || paymentCancellationResult),
    });

    const primaryTaskId = taskIds[0] ? String(taskIds[0]) : undefined;
    await BookingService.notifyOperationsOnBookingCancelled({
      orderId,
      taskId: primaryTaskId,
      taskTitle: items[0]?.skuSnapshot?.name || 'Booking',
      customerUid,
      cancellationReason: reason || 'Cancelled by customer',
      refundFollowUpStatus,
      refundAmount: extractCancellationRefundAmount(paymentCancellationResult),
      refundError: refundFollowUpError,
    });

    return {
      order,
      items,
      paymentCancellationResult,
      refundPending: refundFollowUpStatus === 'pending_admin',
    };
  }

  private static async notifyOperationsOnBookingCancelled(params: {
    orderId: string;
    taskId?: string;
    taskTitle: string;
    customerUid: string;
    cancellationReason?: string;
    refundFollowUpStatus: BookingRefundFollowUpStatus;
    refundAmount?: string;
    refundError?: string;
  }): Promise<void> {
    try {
      await MainAdminNotificationClient.send({
        type: 'customer_booking_cancelled',
        bookingOrderId: params.orderId,
        taskId: params.taskId,
        taskTitle: params.taskTitle,
        customerUid: params.customerUid,
        cancellationReason: params.cancellationReason,
        refundFollowUpStatus: params.refundFollowUpStatus,
        refundAmount: params.refundAmount,
        refundError: params.refundError,
        occurredAt: new Date().toISOString(),
      });
    } catch (error) {
      logger.error('Failed to dispatch customer booking cancellation notification to admins', {
        orderId: params.orderId,
        taskId: params.taskId,
        refundFollowUpStatus: params.refundFollowUpStatus,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private static async notifyCustomerOnBookingCancelled(params: {
    customerUid: string;
    orderId: string;
    taskId?: string;
    taskTitle?: string;
    isPaidOrRefund?: boolean;
  }): Promise<void> {
    const { customerUid, orderId, taskId, taskTitle } = params;
    try {
      const displayTitle = taskTitle || 'Booking';
      const notifTitle = 'Booking cancelled';
      const notifBody = `Your booking for "${displayTitle}" has been cancelled.`;

      await InAppNotificationClient.send({
        userId: customerUid,
        title: notifTitle,
        body: notifBody,
        type: 'warning',
        category: 'taskUpdates',
        data: {
          orderId,
          ...(taskId ? { taskId } : {}),
          eventKey: 'TASK_CANCELLED_CUSTOMER',
          entityType: 'booking',
          recipientRole: 'customer',
        },
      });

      await NotificationClient.send({
        eventKey: 'TASK_CANCELLED_CUSTOMER',
        category: 'taskUpdates',
        actorId: 'system',
        recipients: [customerUid],
        recipientRole: 'customer',
        entity: { type: 'task', id: taskId || orderId },
        title: notifTitle,
        body: notifBody,
        data: {
          orderId,
          ...(taskId ? { taskId } : {}),
          eventKey: 'TASK_CANCELLED_CUSTOMER',
          entityType: 'booking',
          recipientRole: 'customer',
        },
      });
      logger.info('Dispatched customer booking cancelled notification', {
        orderId,
        taskId,
        customerUid,
      });
    } catch (err: any) {
      logger.warn('Failed to dispatch customer cancellation notification', {
        orderId,
        taskId,
        customerUid,
        error: err?.message,
      });
    }
  }
}
