import mongoose from 'mongoose';
import type { ITask } from '../models/Task';
import Task from '../models/Task';
import Assignment from '../models/Assignment';
import AssignmentLog from '../models/AssignmentLog';
import BookingItem from '../models/BookingItem';
import BookingOrder from '../models/BookingOrder';
import logger from '../config/logger';
import { NotificationClient } from './NotificationClient';
import { MainAdminNotificationClient } from '../clients/MainAdminNotificationClient';
import { PaymentClient } from './PaymentClient';
import { HYDERABAD_WORK_AREA_COORDS } from '../constants/locations/hyderabadWorkAreaCoords';
import { config } from '../config/env';
import { resolvePartnerUidByPhone } from '../utils/resolvePartnerUidByPhone';
import {
  isHomeCleaningTask,
  partnerCategoryMatchesBookNowTask,
} from './partnerVisibility';
import { notifyBookNowAssignment } from './AssignmentService';
import AssignmentManagementRules from '../models/AssignmentManagementRules';
import { workShiftsCoverInterval } from '../utils/bookNowSlotAvailability';
import { buildHourlyServiceAreaCandidates } from '../utils/hourlyHelperServiceArea';
import { matchEligibleHourlyHelperArea } from './HourlyHelperAvailabilityService';
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError } from '../errors/AppError';
import {
  hasBookNowOfferStarted,
  undispatchedBookNowOfferFilter,
} from '../utils/bookNowOfferState';
import { applyTaskAreaToLocation } from '../utils/resolveTaskArea';
import {
  isHourlyCleaningAssistTask,
  isHourlyPartnerOfferTask,
  isPartnerOfferTask,
  partnerOfferTaskMongoFilter,
} from '../utils/partnerOfferTasks';

const OFFER_STAGES = ['preferred', 'area_rule', 'all'] as const;
type OfferStage = (typeof OFFER_STAGES)[number];
type DispatchCurrentStage = OfferStage | 'assigned' | 'closed';
const OFFER_ACCEPTANCE_WINDOW_MINUTES = 45;
const OFFER_ACCEPTANCE_WINDOW_MS = OFFER_ACCEPTANCE_WINDOW_MINUTES * 60 * 1000;
const SUPPORT_ESCALATION_MS = 2 * 60 * 60 * 1000;

export function getBookNowScheduledStartAt(task: ITask): Date | null {
  if (!task.scheduledDate) return null;
  const dateKey = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(task.scheduledDate));
  const slotStartLabels: Record<string, string> = {
    morning: '9:00 AM',
    midday: '1:00 PM',
    afternoon: '2:30 PM',
    evening: '6:00 PM',
  };
  const startLabel =
    String(task.scheduledTimeStart || '').trim() ||
    slotStartLabels[String(task.timeSlot || '').toLowerCase()] ||
    '';
  const match = startLabel.match(/^(\d{1,2}):?(\d{2})?\s*(AM|PM)$/i);
  if (!match) return null;
  let hours = Number(match[1]);
  const minutes = Number(match[2] || 0);
  if (match[3].toUpperCase() === 'PM' && hours < 12) hours += 12;
  if (match[3].toUpperCase() === 'AM' && hours === 12) hours = 0;
  return new Date(`${dateKey}T${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:00+05:30`);
}

export function isBookNowOfferBeforeScheduledStart(task: ITask, now = new Date()): boolean {
  const scheduledStart = getBookNowScheduledStartAt(task);
  return !scheduledStart || now < scheduledStart;
}

// ─── Work Area Coordinates (Hyderabad / Telangana) ───────────────────────────
const WORK_AREA_COORDS = HYDERABAD_WORK_AREA_COORDS;

// ─── Category Slug → Partner Profile Category ID Mapping ────────────────────
// Keys = categorySlug values stored on tasks.
// Values = exact IDs stored in profiles.partnerProfile.categories[].
const SLUG_TO_PARENT_CATEGORY: Record<string, string> = {
  // Daily labour
  'daily-labour': 'daily-labour',
  // Electrician
  electrician: 'electrician',
  'electrician-switch-and-socket': 'electrician',
  'switch-and-socket': 'electrician',
  'electrician-fan-installation': 'electrician',
  'fan-installation': 'electrician',
  'electrician-wiring': 'electrician',
  wiring: 'electrician',
  'electrician-fan-and-light': 'electrician',
  'electrician-mcb-wiring': 'electrician',
  'electrician-general': 'electrician',
  // Cleaning
  cleaning: 'cleaning',
  'home-cleaning': 'cleaning',
  'house-cleaning': 'cleaning',
  'deep-cleaning': 'cleaning',
  'cleaning-full-house': 'cleaning',
  'full-house': 'cleaning',
  fullhouse: 'cleaning',
  'cleaning-bathroom': 'cleaning',
  bathroom: 'cleaning',
  'cleaning-kitchen': 'cleaning',
  kitchen: 'cleaning',
  'cleaning-sofa': 'cleaning',
  sofa: 'cleaning',
  'cleaning-mattress': 'cleaning',
  mattress: 'cleaning',
  'cleaning-window-glass': 'cleaning',
  'window-glass': 'cleaning',
  window: 'cleaning',
  glass: 'cleaning',
  carpet: 'cleaning',
  'carpet-cleaning': 'cleaning',
  // Plumbing
  plumbing: 'plumbing',
  'plumbing-leak': 'plumbing',
  leak: 'plumbing',
  'plumbing-tap-repair': 'plumbing',
  'tap-repair': 'plumbing',
  'plumbing-toilet': 'plumbing',
  'plumbing-tap-mixer': 'plumbing',
  'plumbing-pipeline': 'plumbing',
  'plumbing-drainage': 'plumbing',
  'plumbing-water-tank': 'plumbing',
  'plumbing-bath-shower': 'plumbing',
  'plumbing-general': 'plumbing',
  // Carpentry
  carpentry: 'carpentry',
  'carpentry-door-window': 'carpentry',
  'carpentry-furniture': 'carpentry',
  'carpentry-general': 'carpentry',
  'bath-accessories': 'carpentry',
  'bath-accessories-installation': 'carpentry',
  // AC service
  'ac-services': 'ac_service',
  'ac-repair': 'ac_service',
  'ac-servicing': 'ac_service',
  'ac-installation': 'ac_service',
  // Appliance repair
  'appliance-repair': 'appliance_repair',
  'appliance-repair-services': 'appliance_repair',
  // Painting
  painting: 'painting',
  'painting-interior': 'painting',
  'painting-exterior': 'painting',
  'painting-rental': 'painting',
  'painting-waterproofing': 'painting',
  // Pest control
  'pest-control': 'pest_control',
  'pest-control-termite': 'pest_control',
  'pest-control-cockroach': 'pest_control',
  'pest-control-general': 'pest_control',
  // Beauty
  'womens-beauty': 'beauty_services',
  'womens-hair': 'beauty_services',
  'mens-grooming': 'beauty_services',
  beauty: 'beauty_services',
  // Delivery / logistics
  delivery: 'delivery_logistics',
  'delivery-logistics': 'delivery_logistics',
  'pick-drop': 'delivery_logistics',
  // Driving
  driving: 'driving',
  // Misc
  home_services: 'cleaning',
  home_service: 'cleaning',
};

function extractParentCategory(task: ITask): string {
  // 1. Use the pre-resolved partner category ID if stored on the task
  const stored = String((task as any).partnerCategoryId || '').trim().toLowerCase();
  if (stored) return stored;

  const slug = String((task as any).categorySlug || task.categoryLabel || '')
    .trim()
    .toLowerCase();
  const subcategory = String(task.subcategory || '')
    .trim()
    .toLowerCase();

  // 2. Painting special-case (consultation/project flow)
  if (
    slug === 'painting' ||
    slug.startsWith('painting-') ||
    subcategory.startsWith('painting-consultation-') ||
    subcategory.startsWith('consultation-project-') ||
    ['interior-painting', 'exterior-painting', 'rental-painting', 'waterproofing'].includes(slug)
  ) {
    return 'painting';
  }
  if (String(task.serviceType || '').trim().toLowerCase() === 'painting') {
    return 'painting';
  }
  if (String((task as any).serviceFlowType || '').trim() === 'consultation_project') {
    const serviceType = String(task.serviceType || '').trim().toLowerCase();
    if (!serviceType || serviceType === 'painting') return 'painting';
  }

  // 3. Exact slug lookup
  if (SLUG_TO_PARENT_CATEGORY[slug]) return SLUG_TO_PARENT_CATEGORY[slug];

  // 4. Prefix-based lookup
  for (const [key, parent] of Object.entries(SLUG_TO_PARENT_CATEGORY)) {
    if (slug.startsWith(key + '-') || slug === key || slug.endsWith('-' + key)) return parent;
  }

  // 5. Fall back to the coarse task.category field
  return String(task.category || '').toLowerCase();
}

function haversineKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6371;
  const dLat = (lat2 - lat1) * (Math.PI / 180);
  const dLon = (lon2 - lon1) * (Math.PI / 180);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * (Math.PI / 180)) *
      Math.cos(lat2 * (Math.PI / 180)) *
      Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function normalizeArea(s: string): string {
  return String(s).toLowerCase().replace(/[-_\s]+/g, '');
}

function resolveLocationForPartnerMatching(location: NonNullable<ITask['location']>) {
  return applyTaskAreaToLocation({
    ...location,
    address: location.address || '',
    city: location.city || '',
    state: location.state || '',
    pinCode: location.pinCode || '',
    taskArea: location.taskArea || '',
  });
}

function resolveTaskLocationForPartnerMatching(task: ITask): ITask {
  if (!task.location) return task;
  const location = resolveLocationForPartnerMatching(task.location);
  if (location) task.location = location;
  return task;
}

export function isApplicableAreaRuleForTask(
  task: ITask,
  rule: {
    area: string;
    category?: string;
    workTypes?: string[];
    active?: boolean;
  },
): boolean {
  task = resolveTaskLocationForPartnerMatching(task);
  const taskAreas = Array.from(new Set([
    task.location?.taskArea,
    (task.location as any)?.locality,
    task.location?.city,
  ]
    .map((area) => normalizeArea(String(area || '')))
    .filter(Boolean)));
  const ruleArea = normalizeArea(rule.area);
  const workTypes = Array.isArray(rule.workTypes) ? rule.workTypes : [];
  const isBookNow = task.bookingSource === 'book_now';
  const isHourly = isHourlyTask(task);
  const homeCleaning = isHomeCleaningTask(task);
  const isHourlyCleaningAssist = isHourlyCleaningAssistTask(task);
  const appliesToWorkType =
    workTypes.includes('all') ||
    (isHourlyCleaningAssist && workTypes.includes('hourly')) ||
    (!isHourlyCleaningAssist && isBookNow && workTypes.includes('book_now')) ||
    (!isBookNow &&
      !isHourlyCleaningAssist &&
      (isHourly || homeCleaning) &&
      workTypes.includes('hourly'));
  const matchesCategory =
    !rule.category ||
    partnerCategoryMatchesBookNowTask([rule.category], task);

  return (
    rule.active !== false &&
    appliesToWorkType &&
    matchesCategory &&
    Boolean(ruleArea) &&
    taskAreas.some((taskArea) => ruleArea === taskArea)
  );
}

export function getPartnerCategoryValues(
  categories: unknown,
  skills: unknown,
): unknown[] {
  const values = Array.isArray(categories) ? [...categories] : [];
  if (skills && typeof skills === 'object' && !Array.isArray(skills)) {
    values.push(...Object.keys(skills));
  }
  return values;
}

export interface OperationsDispatchSelection {
  preferredPartnerUids: string[];
  otherEligiblePartnerUids: string[];
}

function normalizeOperationsDispatchSelection(
  selection: OperationsDispatchSelection,
): OperationsDispatchSelection {
  const normalizeUids = (value: unknown) => {
    if (!Array.isArray(value) || value.some((uid) => typeof uid !== 'string' || !uid.trim())) {
      throw new BadRequestError('Selected partner IDs must be non-empty strings');
    }
    return Array.from(new Set(value.map((uid) => uid.trim())));
  };
  const preferredPartnerUids = normalizeUids(selection?.preferredPartnerUids);
  const otherEligiblePartnerUids = normalizeUids(selection?.otherEligiblePartnerUids);
  const overlap = preferredPartnerUids.find((uid) => otherEligiblePartnerUids.includes(uid));
  if (overlap) throw new BadRequestError('A partner cannot be selected in both groups');
  if (!preferredPartnerUids.length && !otherEligiblePartnerUids.length) {
    throw new BadRequestError('Select at least one eligible partner');
  }
  return { preferredPartnerUids, otherEligiblePartnerUids };
}

export function selectOperationsOfferTiers(
  tiers: Record<OfferStage, EligiblePartner[]>,
  selection: OperationsDispatchSelection,
): Record<OfferStage, EligiblePartner[]> {
  const preferredUids = new Set(selection.preferredPartnerUids);
  const otherUids = new Set(selection.otherEligiblePartnerUids);
  const eligiblePreferredUids = new Set(tiers.area_rule.map((partner) => partner.uid));
  const eligibleOtherUids = new Set(tiers.all.map((partner) => partner.uid));
  if (
    selection.preferredPartnerUids.some((uid) => !eligiblePreferredUids.has(uid)) ||
    selection.otherEligiblePartnerUids.some((uid) => !eligibleOtherUids.has(uid))
  ) {
    throw new BadRequestError('One or more selected partners are no longer eligible');
  }
  return {
    ...tiers,
    area_rule: tiers.area_rule.filter((partner) => preferredUids.has(partner.uid)),
    all: tiers.all.filter((partner) => otherUids.has(partner.uid)),
  };
}

export function filterUnnotifiedOfferRecipients(
  recipients: EligiblePartner[],
  previouslyNotifiedUids: string[],
): EligiblePartner[] {
  const previouslyNotified = new Set(previouslyNotifiedUids);
  return recipients.filter((partner) => !previouslyNotified.has(partner.uid));
}

export function getPartnerWorkAreaValues(...sources: unknown[]): string[] {
  const values: string[] = [];
  const fields = ['label', 'name', 'area', 'city', 'slug', 'id', 'value'];

  for (const source of sources) {
    if (!Array.isArray(source)) continue;
    for (const entry of source) {
      if (typeof entry === 'string' || typeof entry === 'number') {
        const value = String(entry).trim();
        if (value) values.push(value);
        continue;
      }
      if (!entry || typeof entry !== 'object') continue;
      const record = entry as Record<string, unknown>;
      for (const field of fields) {
        const value = String(record[field] || '').trim();
        if (value) {
          values.push(value);
          break;
        }
      }
    }
  }

  return values;
}

function getPartnerLocationCity(profile: Record<string, unknown>): string {
  const location = (profile.location || {}) as Record<string, any>;
  const homeLocation = (profile.homeLocation || {}) as Record<string, any>;
  const savedAddresses = Array.isArray(profile.savedAddresses)
    ? (profile.savedAddresses as Array<Record<string, unknown>>)
    : [];
  const defaultAddress = savedAddresses.find((address) => address.isDefault) || savedAddresses[0];
  const city = [
    location.addressDetails?.city,
    location.city,
    homeLocation.addressDetails?.city,
    homeLocation.city,
    defaultAddress?.city,
  ].find((value) => typeof value === 'string' && value.trim());

  return typeof city === 'string' ? city.trim() : '';
}

function partnerLocationMatchesTaskCity(
  profile: Record<string, unknown>,
  task: Pick<ITask, 'location'>,
): boolean {
  const partnerCity = normalizeArea(getPartnerLocationCity(profile));
  const taskCity = normalizeArea(String(task.location?.city || '').trim());
  return Boolean(partnerCity && taskCity && partnerCity === taskCity);
}

function matchesTaskCityArea(area: string, task: ITask): boolean {
  const taskCity = normalizeArea(String(task.location?.city || '').trim());
  return Boolean(taskCity && normalizeArea(area) === taskCity);
}

function normalizePhone(phone: unknown): string {
  return String(phone || '').replace(/\D/g, '');
}

export function phoneMatchesExcluded(phone: unknown, excludedPhones: string[]): boolean {
  const normalized = normalizePhone(phone);
  if (!normalized) return false;
  const lastTen = normalized.slice(-10);
  return excludedPhones.some((excluded) => {
    const normalizedExcluded = normalizePhone(excluded);
    return normalizedExcluded === normalized || normalizedExcluded.slice(-10) === lastTen;
  });
}

export function filterTeamPostedPartnerUids(
  recipientUids: string[],
  profiles: Array<Record<string, unknown>>,
  excludedPhones: string[],
): string[] {
  const teamPartnerUids = new Set(
    profiles
      .filter((profile) =>
        phoneMatchesExcluded(
          profile.phone || profile.phoneNumber || profile.mobile,
          excludedPhones,
        ),
      )
      .map((profile) => String(profile.uid || '').trim())
      .filter(Boolean),
  );
  return recipientUids.filter((uid) => teamPartnerUids.has(uid));
}

const SHIFT_WINDOWS: Record<string, { start: number; end: number; label: string }> = {
  morning_rush: { start: 7.0, end: 13.0, label: '7am-1pm' },
  morning_block: { start: 8.0, end: 12.0, label: '9am-1pm' },
  midday_block: { start: 12.0, end: 16.0, label: '12-4pm' },
  mid_day_block: { start: 12.0, end: 16.0, label: '12-4pm' },
  afternoon_block: { start: 14.0, end: 20.0, label: '2-8pm' },
  morning_full_time: { start: 7.0, end: 20.0, label: '7am-8pm' },
  general_day_full_time: { start: 10.0, end: 18.0, label: '10am-6pm' },
  evening_full_time: { start: 11.5, end: 19.5, label: '11:30am-7:30pm' },
};

function formatShiftLabel(shiftKeys?: string[]): string {
  if (!shiftKeys || !shiftKeys.length) return '9am-1pm';
  const key = String(shiftKeys[0]).toLowerCase().replace(/[-_\s]+/g, '_');
  return SHIFT_WINDOWS[key]?.label || '9am-1pm';
}

function parseTaskTime(task: ITask): number {
  if (task.scheduledTimeStart) {
    const m = String(task.scheduledTimeStart).match(/(\d+):?(\d+)?\s*(AM|PM)?/i);
    if (m) {
      let h = parseInt(m[1], 10);
      const mins = m[2] ? parseInt(m[2], 10) / 60 : 0;
      if (m[3] && m[3].toUpperCase() === 'PM' && h < 12) h += 12;
      if (m[3] && m[3].toUpperCase() === 'AM' && h === 12) h = 0;
      return h + mins;
    }
  }
  if (task.timeSlot) {
    const s = String(task.timeSlot).toLowerCase();
    if (s === 'morning') return 9.0;
    if (s === 'midday') return 13.0;
    if (s === 'afternoon') return 14.5;
    if (s === 'evening') return 18.0;
  }
  return 14.5; // default 2:30pm
}

function formatTaskTimeDisplay(task: ITask): string {
  if (task.scheduledTimeStart) {
    return String(task.scheduledTimeStart).toLowerCase().replace(/\s+/g, '');
  }
  if (task.timeSlot) {
    const s = String(task.timeSlot).toLowerCase();
    if (s === 'morning') return '9am';
    if (s === 'midday') return '1pm';
    if (s === 'afternoon') return '2:30pm';
    if (s === 'evening') return '6pm';
  }
  return '2:30pm';
}

function checkTimingMatch(workShifts: string[], task: ITask): boolean {
  const bookingKind = String((task as any).bookingKind || '').trim().toLowerCase();
  if (bookingKind === 'consultation') {
    // Site-survey consultations: partner travels; any configured shift (or none) is acceptable.
    return true;
  }

  // Some approved legacy partner profiles do not have shift slots backfilled yet.
  // Do not block auto-assignment when category and work-area already match.
  if (!workShifts || !Array.isArray(workShifts) || workShifts.length === 0) return true;

  if (isHourlyTask(task) && task.scheduledTimeStart) {
    const parseMinutes = (label: string): number | null => {
      const match = String(label || '').trim().match(/^(\d{1,2}):(\d{2})\s*(AM|PM)$/i);
      if (!match) return null;
      let hours = Number(match[1]);
      const minutes = Number(match[2]);
      if (!Number.isInteger(hours) || hours < 1 || hours > 12 || minutes > 59) return null;
      if (match[3].toUpperCase() === 'PM' && hours !== 12) hours += 12;
      if (match[3].toUpperCase() === 'AM' && hours === 12) hours = 0;
      return hours * 60 + minutes;
    };
    const startMinutes = parseMinutes(task.scheduledTimeStart);
    if (startMinutes == null) return false;
    const scheduledEnd = parseMinutes(String(task.scheduledTimeEnd || ''));
    const estimatedDuration = Number(task.estimatedDuration || 0);
    const endMinutes = scheduledEnd != null && scheduledEnd > startMinutes
      ? scheduledEnd
      : startMinutes + (Number.isFinite(estimatedDuration) && estimatedDuration > 0
          ? estimatedDuration
          : 30);
    return workShiftsCoverInterval(workShifts, startMinutes, endMinutes, true);
  }

  const taskTime = parseTaskTime(task);
  for (const shiftId of workShifts) {
    const key = String(shiftId).toLowerCase().replace(/[-_\s]+/g, '_');
    const window = SHIFT_WINDOWS[key];
    if (window) {
      if (taskTime >= window.start && taskTime <= window.end) return true;
    } else {
      if (key.includes('morning') && taskTime >= 7 && taskTime <= 16) return true;
      if ((key.includes('general') || key.includes('day') || key.includes('mid')) && taskTime >= 9 && taskTime <= 18) return true;
      if ((key.includes('evening') || key.includes('afternoon')) && taskTime >= 11.5 && taskTime <= 19.5) return true;
    }
  }
  return false;
}

export function buildOrderedWorkAreasForDispatch(
  task: Pick<ITask, 'location'>,
): Array<{ area: string; distKm: number }> {
  if (task.location) {
    const location = resolveLocationForPartnerMatching(task.location);
    if (location) task.location = location;
  }
  const taskCoords =
    Array.isArray(task.location?.coordinates) && task.location.coordinates.length === 2
      ? { lng: task.location.coordinates[0], lat: task.location.coordinates[1] }
      : null;

  const locationAreas = [
    task.location?.taskArea,
    (task.location as any)?.locality,
    task.location?.city,
  ]
    .map((area) => String(area || '').trim())
    .filter((area, index, areas) =>
      Boolean(area) &&
      areas.findIndex((candidate) => normalizeArea(candidate) === normalizeArea(area)) === index,
    );
  const orderedWorkAreas: Array<{ area: string; distKm: number }> = locationAreas.map(
    (area) => ({ area, distKm: 0 }),
  );

  const referenceArea = locationAreas
    .map((area) => WORK_AREA_COORDS.find((workArea) => normalizeArea(workArea.area) === normalizeArea(area)))
    .find(Boolean);
  const refCoord = taskCoords || referenceArea;

  if (refCoord) {
    WORK_AREA_COORDS.forEach((wa) => {
      if (locationAreas.some((area) => normalizeArea(area) === normalizeArea(wa.area))) return;
      const dist = haversineKm(refCoord.lat, refCoord.lng, wa.lat, wa.lng);
      if (dist <= 6.0) {
        orderedWorkAreas.push({ area: wa.area, distKm: Math.round(dist * 10) / 10 });
      }
    });
  }

  orderedWorkAreas.sort((a, b) => a.distKm - b.distKm);

  return orderedWorkAreas;
}

function isConsultationBookNowTask(task: ITask): boolean {
  return String((task as any).bookingKind || '').trim().toLowerCase() === 'consultation';
}

function isPaintingConsultationTask(task: ITask): boolean {
  if (!isConsultationBookNowTask(task)) return false;
  const serviceType = String(task.serviceType || '').trim().toLowerCase();
  const flowType = String((task as any).serviceFlowType || '').trim();
  const slug = String((task as any).categorySlug || '').trim().toLowerCase();
  const subcategory = String(task.subcategory || '').trim().toLowerCase();
  return (
    serviceType === 'painting' ||
    flowType === 'consultation_project' ||
    slug === 'painting' ||
    slug.startsWith('painting-') ||
    subcategory.startsWith('painting-consultation-')
  );
}

async function resolvePaintingConsultationPreferredPartnerUid(
  task: ITask,
): Promise<string | null> {
  if (config.NODE_ENV !== 'development') return null;
  if (!isPaintingConsultationTask(task)) return null;
  const phone = String(config.BOOK_NOW_PAINTING_CONSULTATION_PREFERRED_PHONE || '').trim();
  if (!phone) return null;
  return resolvePartnerUidByPhone(phone);
}

function partnerMatchesWorkArea(workAreas: string[], areaKey: string): boolean {
  return workAreas.some((area) => normalizeArea(area) === areaKey);
}

export function getPartnerBookNowOfferAreas(
  task: Pick<ITask, 'dispatchLogs'>,
  partnerUid: string,
): string[] {
  return (task.dispatchLogs || [])
    .filter((dispatchArea) =>
      dispatchArea.candidates.some(
        (candidate) =>
          candidate.partnerUid === partnerUid && Boolean(candidate.notifiedAt),
      ),
    )
    .map(({ area }) => area);
}

export function partnerMatchesBookNowTaskWorkArea(
  profile: Record<string, unknown>,
  task: Pick<ITask, 'location' | 'dispatchLogs'>,
  partnerUid?: string,
): boolean {
  const partnerProfile = (profile.partnerProfile as Record<string, unknown>) || {};
  const workAreas = getPartnerWorkAreaValues(
    partnerProfile.workAreas,
    profile.helperWorkAreas,
  );
  const notifiedAreas = partnerUid
    ? getPartnerBookNowOfferAreas(task, partnerUid)
    : [];
  if (notifiedAreas.length > 0) {
    const partnerCity = normalizeArea(getPartnerLocationCity(profile));
    return notifiedAreas.some(
      (area) =>
        partnerMatchesWorkArea(workAreas, normalizeArea(area)) ||
        normalizeArea(area) === partnerCity,
    );
  }

  const matchesSelectedWorkArea =
    workAreas.length > 0 &&
    buildOrderedWorkAreasForDispatch(task).some(({ area }) =>
      partnerMatchesWorkArea(workAreas, normalizeArea(area)),
    );
  return matchesSelectedWorkArea || partnerLocationMatchesTaskCity(profile, task);
}

export function partnerMatchesTaskCurrentServiceArea(
  profile: Record<string, unknown>,
  task: Pick<ITask, 'location'>,
): boolean {
  const partnerProfile = (profile.partnerProfile as Record<string, unknown>) || {};
  const workAreas = getPartnerWorkAreaValues(
    partnerProfile.workAreas,
    profile.helperWorkAreas,
  );
  const matchesSelectedWorkArea =
    workAreas.length > 0 &&
    buildOrderedWorkAreasForDispatch(task).some(({ area }) =>
      partnerMatchesWorkArea(workAreas, normalizeArea(area)),
    );
  return matchesSelectedWorkArea || partnerLocationMatchesTaskCity(profile, task);
}

function resolvePartnerDistanceKm(
  taskCoords: { lng: number; lat: number } | null,
  profile: Record<string, unknown>,
): number | null {
  const homeLoc = (profile.homeLocation as { coordinates?: number[] } | undefined)?.coordinates;
  const liveLoc = (profile.location as { coordinates?: number[] } | undefined)?.coordinates;
  const coords =
    Array.isArray(homeLoc) && homeLoc.length === 2 ? homeLoc : liveLoc;
  if (
    !taskCoords ||
    !Array.isArray(coords) ||
    coords.length !== 2 ||
    typeof coords[1] !== 'number' ||
    (coords[0] === 0 && coords[1] === 0)
  ) {
    return null;
  }
  return haversineKm(taskCoords.lat, taskCoords.lng, coords[1], coords[0]);
}

export function isEligiblePartnerForBookNowTask(
  profile: Record<string, unknown>,
  task: ITask,
): boolean {
  const partnerProfile = (profile.partnerProfile as Record<string, unknown>) || {};
  if (
    profile.isActive !== true ||
    profile.isAvailable === false ||
    partnerProfile.status !== 'approved' ||
    partnerProfile.onLeave === true
  ) {
    return false;
  }

  const categories = getPartnerCategoryValues(
    partnerProfile.categories,
    partnerProfile.skills,
  );
  if (!categories.length || !partnerCategoryMatchesBookNowTask(categories, task)) {
    return false;
  }

  const workShifts: string[] = Array.isArray(partnerProfile.workShifts)
    ? (partnerProfile.workShifts as string[])
    : [];
  if (!checkTimingMatch(workShifts, task)) return false;

  if (isHourlyTask(task)) {
    const preferredGender = resolvePreferredHelperGender(task);
    if (
      preferredGender &&
      normalizePartnerGender(readPartnerGender(profile)) !== preferredGender
    ) {
      return false;
    }

    const location = (task.location || {}) as Record<string, unknown>;
    const areaCandidates = buildHourlyServiceAreaCandidates({
      area: location.taskArea as string | undefined,
      city: location.city as string | undefined,
      state: location.state as string | undefined,
      address: location.address as string | undefined,
    });
    return matchEligibleHourlyHelperArea(profile, areaCandidates) !== null;
  }

  if (isConsultationBookNowTask(task)) return true;

  const workAreas = getPartnerWorkAreaValues(
    partnerProfile.workAreas,
    profile.helperWorkAreas,
  );
  const partnerHasMatchingWorkArea = workAreas.length > 0 &&
    buildOrderedWorkAreasForDispatch(task).some(({ area }) =>
      partnerMatchesWorkArea(workAreas, normalizeArea(area)),
    );

  return partnerHasMatchingWorkArea || partnerLocationMatchesTaskCity(profile, task);
}

function sortPartnersByDistance(partners: EligiblePartner[]): EligiblePartner[] {
  return [...partners].sort((a, b) => {
    if (a.distKm === null && b.distKm === null) return 0;
    if (a.distKm === null) return 1;
    if (b.distKm === null) return -1;
    return a.distKm - b.distKm;
  });
}

// ─── Interfaces ───────────────────────────────────────────────────────────────
export interface IDispatchCandidateLog {
  partnerId?: string;
  partnerUid?: string;
  name: string;
  status: 'eligible' | 'ineligible' | 'assigned' | 'notified' | 'timed_out' | 'declined';
  reasons?: string[];
  details?: string;
  shiftTiming?: string;
  distanceKm?: number | null;
  notifiedAt?: Date | string | null;
  respondedAt?: Date | string | null;
  dispatchStage?: OfferStage;
  responseStatus?: 'pending' | 'accepted' | 'rejected' | 'timed_out' | 'closed';
  /** Partner's gender as stored in their profile */
  gender?: string | null;
  /** Whether this candidate passed the gender preference check */
  genderCheckResult?: 'passed' | 'failed' | null;
}

export interface IDispatchAreaLog {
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
  candidates: IDispatchCandidateLog[];
}

export interface EligiblePartner {
  uid: string;
  profileId: string;
  name: string;
  phone?: string;
  distKm: number | null;
  workArea: string;
  workAreaDistKm: number;
  gender?: string | null;
  shiftTiming?: string;
}

export function isConfiguredOfferPartner(
  eligiblePartner: EligiblePartner,
  configuredPartner: { uid?: string; profileId?: string },
): boolean {
  const eligibleIds = new Set(
    [eligiblePartner.uid, eligiblePartner.profileId]
      .map((value) => String(value || '').trim())
      .filter(Boolean),
  );
  return [configuredPartner.uid, configuredPartner.profileId]
    .map((value) => String(value || '').trim())
    .some((value) => value && eligibleIds.has(value));
}

export function getFirstAvailableOfferStage(
  tiers: Record<OfferStage, EligiblePartner[]>,
): OfferStage | undefined {
  return (['area_rule', 'all'] as const).find((stage) => tiers[stage].length > 0);
}

export function canStartAllOfferStage(
  hasEligiblePreferredPartners: boolean,
  preferredStageExpiresAt: Date | null | undefined,
  now: Date = new Date(),
): boolean {
  if (!hasEligiblePreferredPartners) return true;
  return Boolean(
    preferredStageExpiresAt &&
      preferredStageExpiresAt.getTime() <= now.getTime(),
  );
}

export function hasAcceptedPreferredOffer(
  dispatchLogs: IDispatchAreaLog[],
): boolean {
  return dispatchLogs.some((area) =>
    area.candidates.some(
      (candidate) =>
        candidate.dispatchStage === 'area_rule' &&
        candidate.responseStatus === 'accepted',
    ),
  );
}

export function getAllBookNowOfferRecipients(
  tiers: Record<OfferStage, EligiblePartner[]>,
): EligiblePartner[] {
  const recipients = new Map<string, EligiblePartner>();
  for (const stage of OFFER_STAGES) {
    for (const partner of tiers[stage]) recipients.set(partner.uid, partner);
  }
  return Array.from(recipients.values());
}

export function mergeActiveOfferRecipients(
  activeRecipientUids: string[],
  eligiblePartners: EligiblePartner[],
  newlyNotifiedRecipients: EligiblePartner[],
): EligiblePartner[] {
  const eligibleByUid = new Map(eligiblePartners.map((partner) => [partner.uid, partner]));
  const recipients = new Map<string, EligiblePartner>();
  for (const uid of activeRecipientUids) {
    const partner = eligibleByUid.get(uid);
    if (partner) recipients.set(uid, partner);
  }
  for (const partner of newlyNotifiedRecipients) {
    recipients.set(partner.uid, partner);
  }
  return Array.from(recipients.values());
}

export interface AutoAssignResult {
  assigned: boolean;
  offered?: boolean;
  partner?: EligiblePartner;
  reason?: string;
  dispatchLogs?: IDispatchAreaLog[];
}

type AutoAssignOptions = {
  /** When set, try this partner before nearest-match dispatch. */
  preferredPartnerUid?: string | null;
  /** Send partner ring notification (default true for new assignments). */
  notifyPartner?: boolean;
};

function normalizePartnerGender(value: unknown): string | null {
  const raw = String(value || '')
    .trim()
    .toLowerCase();
  if (!raw) return null;
  if (raw === 'male' || raw === 'man' || raw === 'm') return 'male';
  if (raw === 'female' || raw === 'woman' || raw === 'f') return 'female';
  return raw;
}

function resolvePreferredHelperGender(task: ITask): 'male' | 'female' | null {
  const raw = String((task as { preferredHelperGender?: string }).preferredHelperGender || '')
    .trim()
    .toLowerCase();
  if (raw === 'male' || raw === 'man') return 'male';
  if (raw === 'female' || raw === 'woman') return 'female';
  return null;
}

export function isHourlyTask(task: ITask): boolean {
  return isHourlyPartnerOfferTask(task);
}

function partnerMatchesPreferredGender(
  partner: EligiblePartner,
  preferred: 'male' | 'female',
): boolean {
  return normalizePartnerGender(partner.gender) === preferred;
}

/**
 * Soft gender preference: rank matching-gender partners first, then by distance.
 * Never filters out eligible partners — fallback to any eligible by distance.
 */
function sortPartnersByPreferenceThenDistance(
  partners: EligiblePartner[],
  preferredGender: 'male' | 'female' | null,
): EligiblePartner[] {
  const byDistance = sortPartnersByDistance(partners);
  if (!preferredGender) return byDistance;
  const preferred = byDistance.filter((p) =>
    partnerMatchesPreferredGender(p, preferredGender),
  );
  if (preferred.length === 0) return byDistance;
  const others = byDistance.filter(
    (p) => !partnerMatchesPreferredGender(p, preferredGender),
  );
  return [...preferred, ...others];
}

function readPartnerGender(profile: Record<string, unknown>): string | null {
  const pp = (profile.partnerProfile as Record<string, unknown> | undefined) || {};
  return (
    normalizePartnerGender(profile.gender) ||
    normalizePartnerGender(pp.gender) ||
    null
  );
}

export class BookNowAutoAssignService {
  private static async findApplicableAreaRules(task: ITask) {
    const rules = await AssignmentManagementRules.findOne({
      key: 'assignment_management',
    }).lean();
    return (rules?.areaRules || []).filter((rule) =>
      isApplicableAreaRuleForTask(task, rule),
    );
  }

  static async findEligiblePartners(task: ITask): Promise<EligiblePartner[]> {
    task = resolveTaskLocationForPartnerMatching(task);
    const Profile = mongoose.connection.collection('profiles');
    const profiles = await Profile.find(
      {
        isActive: true,
        isAvailable: { $ne: false },
        'partnerProfile.status': 'approved',
        'partnerProfile.onLeave': { $ne: true },
      },
      {
        projection: {
          _id: 1,
          uid: 1,
          name: 1,
          fullName: 1,
          phone: 1,
          phoneNumber: 1,
          mobile: 1,
          gender: 1,
          isActive: 1,
          isAvailable: 1,
          helperWorkAreas: 1,
          homeLocation: 1,
          location: 1,
          savedAddresses: 1,
          'partnerProfile.categories': 1,
          'partnerProfile.skills': 1,
          'partnerProfile.workAreas': 1,
          'partnerProfile.status': 1,
          'partnerProfile.onLeave': 1,
          'partnerProfile.workShifts': 1,
          'partnerProfile.gender': 1,
        },
      },
    ).toArray() as Record<string, unknown>[];
    const taskCoords =
      Array.isArray(task.location?.coordinates) && task.location.coordinates.length === 2
        ? { lng: task.location.coordinates[0], lat: task.location.coordinates[1] }
        : null;
    const isHourly = isHourlyTask(task);
    const preferredGender = resolvePreferredHelperGender(task);
    const eligible: EligiblePartner[] = [];
    const seenUids = new Set<string>();
    const addPartner = (profile: Record<string, unknown>, workArea: string, workAreaDistKm: number) => {
      const uid = String(profile.uid || '').trim();
      if (!uid || seenUids.has(uid)) return;
      const partnerGender = readPartnerGender(profile);
      const partnerProfile = (profile.partnerProfile as Record<string, unknown>) || {};
      const shifts = Array.isArray(partnerProfile.workShifts)
        ? (partnerProfile.workShifts as string[])
        : [];
      eligible.push({
        uid,
        profileId: String(profile._id),
        name: String(profile.name || profile.fullName || 'Partner'),
        phone: String(profile.phone || profile.phoneNumber || profile.mobile || ''),
        distKm: resolvePartnerDistanceKm(taskCoords, profile),
        workArea,
        workAreaDistKm,
        gender: partnerGender,
        shiftTiming: formatShiftLabel(shifts),
      });
      seenUids.add(uid);
    };

    if (isConsultationBookNowTask(task)) {
      const postedArea = String(
        task.location?.taskArea ||
          (task.location as any)?.locality ||
          task.location?.city ||
          'Consultation area',
      );
      for (const profile of profiles) {
        const partnerProfile = (profile.partnerProfile as Record<string, unknown>) || {};
        const categories = getPartnerCategoryValues(
          partnerProfile.categories,
          partnerProfile.skills,
        );
        const shifts = Array.isArray(partnerProfile.workShifts)
          ? (partnerProfile.workShifts as string[])
          : [];
        if (
          categories.length &&
          partnerCategoryMatchesBookNowTask(categories, task) &&
          checkTimingMatch(shifts, task) &&
          (!isHourly ||
            !preferredGender ||
            normalizePartnerGender(readPartnerGender(profile)) === preferredGender)
        ) {
          addPartner(profile, postedArea, 0);
        }
      }
      return sortPartnersByDistance(eligible);
    }

    if (isHourly) {
      const location = (task.location || {}) as Record<string, unknown>;
      const candidates = buildHourlyServiceAreaCandidates({
        area: location.taskArea as string | undefined,
        city: location.city as string | undefined,
        state: location.state as string | undefined,
        address: location.address as string | undefined,
      });
      for (const profile of profiles) {
        const matchedArea = matchEligibleHourlyHelperArea(profile, candidates);
        if (!matchedArea) continue;
        const partnerProfile = (profile.partnerProfile as Record<string, unknown>) || {};
        const categories = getPartnerCategoryValues(
          partnerProfile.categories,
          partnerProfile.skills,
        );
        const shifts = Array.isArray(partnerProfile.workShifts)
          ? (partnerProfile.workShifts as string[])
          : [];
        const partnerGender = readPartnerGender(profile);
        if (
          categories.length &&
          partnerCategoryMatchesBookNowTask(categories, task) &&
          checkTimingMatch(shifts, task) &&
          (!preferredGender || normalizePartnerGender(partnerGender) === preferredGender)
        ) {
          addPartner(profile, matchedArea, 0);
        }
      }
      return sortPartnersByDistance(eligible);
    }

    const orderedWorkAreas = buildOrderedWorkAreasForDispatch(task);
    for (const workArea of orderedWorkAreas) {
      const areaKey = normalizeArea(workArea.area);
      for (const profile of profiles) {
        if (seenUids.has(String(profile.uid || ''))) continue;
        const partnerProfile = (profile.partnerProfile as Record<string, unknown>) || {};
        const categories = getPartnerCategoryValues(
          partnerProfile.categories,
          partnerProfile.skills,
        );
        const workAreas = getPartnerWorkAreaValues(
          partnerProfile.workAreas,
          profile.helperWorkAreas,
        );
        const shifts = Array.isArray(partnerProfile.workShifts)
          ? (partnerProfile.workShifts as string[])
          : [];
        if (
          categories.length &&
          partnerCategoryMatchesBookNowTask(categories, task) &&
          (
            partnerMatchesWorkArea(workAreas, areaKey) ||
            (matchesTaskCityArea(workArea.area, task) &&
              partnerLocationMatchesTaskCity(profile, task))
          ) &&
          checkTimingMatch(shifts, task)
        ) {
          addPartner(profile, workArea.area, workArea.distKm);
        }
      }
    }
    return sortPartnersByPreferenceThenDistance(eligible, preferredGender);
  }

  static mergeEligiblePartnersIntoDispatchLog(
    task: ITask,
    dispatchLogs: IDispatchAreaLog[],
    eligiblePartners: EligiblePartner[],
  ): IDispatchAreaLog[] {
    const mergedLogs = dispatchLogs.map((area) => ({
      ...area,
      candidates: area.candidates.map((candidate) => ({ ...candidate })),
    }));
    const candidateByPartnerId = new Map<string, IDispatchCandidateLog>();
    for (const area of mergedLogs) {
      for (const candidate of area.candidates) {
        if (candidate.partnerUid) candidateByPartnerId.set(candidate.partnerUid, candidate);
        if (candidate.partnerId) candidateByPartnerId.set(candidate.partnerId, candidate);
      }
    }
    const isHourly = isHourlyTask(task);
    const hasGenderPreference = Boolean(resolvePreferredHelperGender(task));

    for (const partner of eligiblePartners) {
      const existing =
        candidateByPartnerId.get(partner.uid) ||
        candidateByPartnerId.get(partner.profileId);
      if (existing) {
        if (existing.status === 'ineligible') {
          existing.status = 'eligible';
          existing.reasons = [];
          existing.details = `Eligible for work in ${partner.workArea}`;
        }
        existing.gender = partner.gender;
        if (partner.shiftTiming) {
          existing.shiftTiming = partner.shiftTiming;
          if (existing.details?.startsWith('shift ')) {
            existing.details = existing.details.replace(
              /^shift [^,]+/,
              `shift ${partner.shiftTiming}`,
            );
          }
        }
        if (isHourly && hasGenderPreference) {
          existing.genderCheckResult = 'passed';
        }
        continue;
      }

      const areaName = partner.workArea || 'Eligible partners';
      let area = mergedLogs.find((item) => item.area === areaName);
      if (!area) {
        area = {
          area: areaName,
          isJobArea: partner.workAreaDistKm === 0,
          distanceKm: partner.workAreaDistKm,
          matchedCategoryCount: 0,
          eligibleCount: 0,
          notifiedCount: 0,
          candidates: [],
        };
        mergedLogs.push(area);
      }

      area.candidates.push({
        partnerId: partner.profileId,
        partnerUid: partner.uid,
        name: partner.name,
        status: 'eligible',
        details: `Eligible for work in ${partner.workArea}`,
        shiftTiming: partner.shiftTiming,
        distanceKm: partner.distKm,
        gender: partner.gender,
        genderCheckResult: isHourly && hasGenderPreference ? 'passed' : null,
        reasons: [],
      });
      const candidate = area.candidates[area.candidates.length - 1];
      candidateByPartnerId.set(partner.uid, candidate);
      candidateByPartnerId.set(partner.profileId, candidate);
    }

    for (const area of mergedLogs) {
      area.matchedCategoryCount = area.candidates.length;
      area.eligibleCount = area.candidates.filter(
        (candidate) =>
          candidate.status === 'eligible' ||
          candidate.status === 'assigned' ||
          candidate.status === 'notified',
      ).length;
      area.notifiedCount = area.candidates.filter(
        (candidate) =>
          Boolean(candidate.notifiedAt) ||
          candidate.status === 'notified' ||
          candidate.status === 'assigned' ||
          candidate.status === 'timed_out',
      ).length;
    }

    return mergedLogs;
  }

  static async assignDispatchStages(
    task: ITask,
    dispatchLogs: IDispatchAreaLog[],
    eligiblePartners: EligiblePartner[],
  ): Promise<IDispatchAreaLog[]> {
    const { tiers, configuredStageByUid } =
      await BookNowAutoAssignService.resolveOfferTiers(task, eligiblePartners);
    const stagedLogs = BookNowAutoAssignService.tagDispatchStages(
      dispatchLogs,
      tiers,
      configuredStageByUid,
    );

    return stagedLogs.map((area, areaIndex) => ({
      ...area,
      candidates: area.candidates.map((candidate, candidateIndex) => ({
        ...candidate,
        dispatchStage:
          candidate.dispatchStage ||
          dispatchLogs[areaIndex]?.candidates[candidateIndex]?.dispatchStage,
      })),
    }));
  }

  static async refreshTeamHourlyDispatchPreview(
    task: ITask,
    dispatchLogs: IDispatchAreaLog[],
  ): Promise<IDispatchAreaLog[]> {
    const preferredIds = new Set(
      (await BookNowAutoAssignService.findApplicableAreaRules(task))
        .flatMap((rule) => rule.preferredPartners || [])
        .filter((partner) => partner.active !== false)
        .flatMap((partner) => [partner.uid, partner.profileId])
        .map((identifier) => String(identifier || '').trim())
        .filter(Boolean),
    );

    return dispatchLogs.map((area) => ({
      ...area,
      candidates: area.candidates.map((candidate) => {
        const identifiers = [candidate.partnerUid, candidate.partnerId]
          .map((identifier) => String(identifier || '').trim())
          .filter(Boolean);
        const isPreferred = identifiers.some((identifier) => preferredIds.has(identifier));
        if (isPreferred) return { ...candidate, dispatchStage: 'area_rule' };
        const wasStaged =
          candidate.dispatchStage === 'area_rule' || candidate.dispatchStage === 'all';
        if (wasStaged && candidate.status !== 'ineligible' && candidate.partnerUid) {
          return { ...candidate, dispatchStage: 'all' };
        }

        const { dispatchStage: _staleStage, ...candidateWithoutStage } = candidate;
        return candidateWithoutStage;
      }),
    }));
  }

  private static async resolveOfferTiers(
    task: ITask,
    eligiblePartners: EligiblePartner[],
    preferredPartnerUid?: string,
  ): Promise<{
    tiers: Record<OfferStage, EligiblePartner[]>;
    configuredStageByUid: Map<string, OfferStage>;
  }> {
    task = resolveTaskLocationForPartnerMatching(task);
    const eligibleByUid = new Map(eligiblePartners.map((partner) => [partner.uid, partner]));
    const areaRules = await BookNowAutoAssignService.findApplicableAreaRules(task);
    const configuredAreaPartners = areaRules
      .flatMap((rule) => rule.preferredPartners || [])
      .filter((partner) => partner.active !== false)
      .filter((partner) => partner.uid || partner.profileId);
    const areaRulePartners = eligiblePartners.filter((eligiblePartner) =>
      configuredAreaPartners.some((configuredPartner) =>
        isConfiguredOfferPartner(eligiblePartner, configuredPartner),
      ),
    );
    const areaRuleUids = Array.from(new Set(areaRulePartners.map((partner) => partner.uid)));
    const areaRuleUidSet = new Set(areaRuleUids);
    const requestedPreferredUid = String(preferredPartnerUid || '').trim();
    const configuredStageByUid = new Map<string, OfferStage>();
    for (const partner of configuredAreaPartners) {
      for (const identifier of [partner.uid, partner.profileId]) {
        const normalizedIdentifier = String(identifier || '').trim();
        if (normalizedIdentifier) configuredStageByUid.set(normalizedIdentifier, 'area_rule');
      }
    }

    const otherEligiblePartners = eligiblePartners.filter(
      (partner) => !areaRuleUidSet.has(partner.uid),
    );
    if (requestedPreferredUid) {
      otherEligiblePartners.sort(
        (first, second) =>
          Number(second.uid === requestedPreferredUid) -
          Number(first.uid === requestedPreferredUid),
      );
    }

    return {
      tiers: {
        preferred: [],
        area_rule: areaRuleUids
          .map((uid) => eligibleByUid.get(uid))
          .filter((partner): partner is EligiblePartner => partner !== undefined),
        all: otherEligiblePartners,
      },
      configuredStageByUid,
    };
  }

  private static tagDispatchStages(
    dispatchLogs: IDispatchAreaLog[],
    tiers: Record<OfferStage, EligiblePartner[]>,
    configuredStageByUid: Map<string, OfferStage>,
  ): IDispatchAreaLog[] {
    const stageByUid = new Map(configuredStageByUid);
    for (const stage of OFFER_STAGES) {
      for (const partner of tiers[stage]) stageByUid.set(partner.uid, stage);
    }
    return dispatchLogs.map((area) => ({
      ...area,
      candidates: area.candidates.map((candidate) => ({
        ...candidate,
        ...((stageByUid.get(String(candidate.partnerUid || '')) ||
          stageByUid.get(String(candidate.partnerId || '')))
          ? {
              dispatchStage:
                stageByUid.get(String(candidate.partnerUid || '')) ||
                stageByUid.get(String(candidate.partnerId || '')),
            }
          : {}),
        responseStatus: candidate.responseStatus,
      })),
    }));
  }

  private static updateDispatchCandidateResponses(
    dispatchLogs: IDispatchAreaLog[],
    partnerUids: string[],
    responseStatus: 'pending' | 'accepted' | 'rejected' | 'timed_out' | 'closed',
    at: Date,
  ): IDispatchAreaLog[] {
    const uidSet = new Set(partnerUids);
    return dispatchLogs.map((area) => {
      const candidates = area.candidates.map((candidate) => {
        if (!candidate.partnerUid || !uidSet.has(candidate.partnerUid)) return candidate;
        return {
          ...candidate,
          responseStatus,
          ...(responseStatus === 'pending'
            ? { status: 'eligible' as const, respondedAt: null }
            : responseStatus === 'accepted'
              ? { status: 'assigned' as const, respondedAt: at }
              : responseStatus === 'rejected'
                ? { status: 'declined' as const, respondedAt: at }
                : responseStatus === 'timed_out'
                  ? { status: 'timed_out' as const, respondedAt: at }
                  : responseStatus === 'closed'
                    ? { respondedAt: at }
                    : {}),
        };
      });
      const uniqueCandidates = new Map(
        candidates.filter((candidate) => candidate.partnerUid).map((candidate) => [candidate.partnerUid!, candidate]),
      );
      return {
        ...area,
        candidates,
        eligibleCount: candidates.filter(
          (candidate) =>
            candidate.status !== 'ineligible' &&
            (candidate.dispatchStage || candidate.status === 'assigned'),
        ).length,
        notifiedCount: new Set(
          candidates
            .filter((candidate) => candidate.notifiedAt)
            .map((candidate) => candidate.partnerUid)
            .filter(Boolean),
        ).size,
        acceptedCount: Array.from(uniqueCandidates.values()).filter(
          (candidate) => candidate.responseStatus === 'accepted',
        ).length,
        rejectedCount: Array.from(uniqueCandidates.values()).filter(
          (candidate) => candidate.responseStatus === 'rejected',
        ).length,
        timedOutCount: Array.from(uniqueCandidates.values()).filter(
          (candidate) => candidate.responseStatus === 'timed_out',
        ).length,
        assignedCount: Array.from(uniqueCandidates.values()).filter(
          (candidate) => candidate.responseStatus === 'accepted',
        ).length,
      };
    });
  }

  static refreshDispatchProgressCounts(
    progress: NonNullable<ITask['dispatchProgress']> | undefined,
    dispatchLogs: IDispatchAreaLog[],
  ): NonNullable<ITask['dispatchProgress']> | undefined {
    if (!progress) return progress;
    const candidatesByUid = new Map<string, IDispatchCandidateLog>();
    for (const area of dispatchLogs) {
      for (const candidate of area.candidates) {
        if (candidate.partnerUid && candidate.dispatchStage) {
          candidatesByUid.set(candidate.partnerUid, candidate);
        }
      }
    }
    return {
      ...progress,
      stages: progress.stages.map((stageProgress) => {
        const candidates = Array.from(candidatesByUid.values()).filter(
          (candidate) => candidate.dispatchStage === stageProgress.stage,
        );
        return {
          ...stageProgress,
          eligibleCount: candidates.filter((candidate) => candidate.status !== 'ineligible').length,
          notifiedCount: candidates.filter((candidate) => Boolean(candidate.notifiedAt)).length,
          acceptedCount: candidates.filter((candidate) => candidate.responseStatus === 'accepted').length,
          rejectedCount: candidates.filter((candidate) => candidate.responseStatus === 'rejected').length,
          timedOutCount: candidates.filter((candidate) => candidate.responseStatus === 'timed_out').length,
        };
      }),
    };
  }

  private static buildDispatchProgress(
    dispatchLogs: IDispatchAreaLog[],
    previous: ITask['dispatchProgress'],
    currentStage: DispatchCurrentStage,
    now: Date,
    expiresAt?: Date,
  ): NonNullable<ITask['dispatchProgress']> {
    const candidateByUid = new Map<string, IDispatchCandidateLog>();
    for (const area of dispatchLogs) {
      for (const candidate of area.candidates) {
        if (candidate.partnerUid && candidate.dispatchStage) {
          candidateByUid.set(candidate.partnerUid, candidate);
        }
      }
    }
    const stages = OFFER_STAGES.map((stage) => {
      const candidates = Array.from(candidateByUid.values()).filter(
        (candidate) => candidate.dispatchStage === stage,
      );
      const eligibleCount = candidates.filter(
        (candidate) => candidate.status !== 'ineligible',
      ).length;
      const prior = previous?.stages.find((item) => item.stage === stage);
      const isCurrentStage = stage === currentStage;
      const isAssigned = currentStage === 'assigned';
      const isClosed = currentStage === 'closed';
      const status: 'pending' | 'in_progress' | 'completed' | 'skipped' =
        isAssigned || isClosed
          ? prior?.status === 'completed'
            ? 'completed'
            : 'skipped'
          : isCurrentStage
            ? 'in_progress'
            : prior?.status === 'completed'
              ? 'completed'
              : eligibleCount > 0
                ? 'pending'
                : 'skipped';
      return {
        stage,
        status,
        eligibleCount,
        notifiedCount: candidates.filter((candidate) => candidate.notifiedAt).length,
        acceptedCount: candidates.filter(
          (candidate) => candidate.responseStatus === 'accepted',
        ).length,
        rejectedCount: candidates.filter(
          (candidate) => candidate.responseStatus === 'rejected',
        ).length,
        timedOutCount: candidates.filter(
          (candidate) => candidate.responseStatus === 'timed_out',
        ).length,
        startedAt: isCurrentStage ? now : prior?.startedAt,
        expiresAt: isCurrentStage ? expiresAt : prior?.expiresAt,
        completedAt:
          isAssigned || isClosed ? prior?.completedAt || now : prior?.completedAt,
      };
    });
    return {
      currentStage,
      startedAt: previous?.startedAt || now,
      acceptanceWindowMinutes: OFFER_ACCEPTANCE_WINDOW_MINUTES,
      stages,
      assignedPartnerName: previous?.assignedPartnerName,
      assignedPartnerUid: previous?.assignedPartnerUid,
      assignedAt: previous?.assignedAt,
      supportEscalation: previous?.supportEscalation || {
        status: 'pending',
        dueAt: new Date(now.getTime() + SUPPORT_ESCALATION_MS),
      },
    };
  }

  private static async filterTeamPostedRecipientUids(
    task: ITask,
    recipientUids: string[],
    stage: OfferStage,
  ): Promise<string[]> {
    if (!recipientUids.length) return [];
    const excludedPhones = await BookNowAutoAssignService.getTaskPostedExcludedPhones();
    if (!(await BookNowAutoAssignService.isExcludedCustomer(task, excludedPhones))) {
      return recipientUids;
    }

    const profiles = await mongoose.connection
      .collection('profiles')
      .find(
        { uid: { $in: recipientUids } },
        { projection: { uid: 1, phone: 1, phoneNumber: 1, mobile: 1 } },
      )
      .toArray() as Array<Record<string, unknown>>;
    const allowedRecipientUids = filterTeamPostedPartnerUids(
      recipientUids,
      profiles,
      excludedPhones,
    );
    logger.info('[BookNowAutoAssign] Filtered team-posted notifications to team partners', {
      taskId: String(task._id),
      stage,
      eligibleRecipientCount: recipientUids.length,
      teamPartnerRecipientCount: allowedRecipientUids.length,
    });
    return allowedRecipientUids;
  }

  private static async sendOfferNotification(
    task: ITask,
    stage: OfferStage,
    recipientUids: string[],
    notificationBatchId?: string,
  ): Promise<string[]> {
    if (!recipientUids.length) return [];
    recipientUids = await BookNowAutoAssignService.filterTeamPostedRecipientUids(
      task,
      recipientUids,
      stage,
    );
    if (!recipientUids.length) return [];
    const [pushResult, whatsappResult] = await Promise.allSettled([
      NotificationClient.sendWithDeliveryResults({
        eventKey: 'TASK_UPDATED',
        category: 'taskUpdates',
        recipients: recipientUids,
        entity: { type: 'task', id: String(task._id) },
        eventId: `book_now_offer:${String(task._id)}:${stage}${notificationBatchId ? `:${notificationBatchId}` : ''}`,
        title: 'New work offer',
        body: `${task.title || 'A new work'} is available.`,
        skipWhatsApp: true,
        data: {
          taskId: String(task._id),
          title: task.title,
          category: task.category,
          categoryLabel: (task as any).categoryLabel || task.category,
          bookingSource: task.bookingSource || 'marketplace',
          partnerWorkOffer: true,
          bookNowOffer: task.bookingSource === 'book_now',
          action: 'book_now_offer',
          recipientRole: 'partner',
          offerStage: stage,
          amount:
            typeof task.budget === 'object' && task.budget
              ? Number(task.budget.amount || 0)
              : 0,
          taskArea:
            task.location?.taskArea ||
            (task.location as any)?.locality ||
            task.location?.city ||
            '',
        },
      }),
      MainAdminNotificationClient.dispatchBookNowWorkWhatsApp({
        taskId: String(task._id),
        stage,
        recipientUids,
        title: task.title || 'New work',
        category:
          (task as any).categoryLabel || task.category || 'work',
        locationLabel:
          task.location?.taskArea ||
          (task.location as any)?.locality ||
          task.location?.city ||
          '',
      }),
    ]);

    if (whatsappResult.status === 'rejected') {
      logger.warn('[BookNowAutoAssign] WhatsApp dispatch request failed', {
        taskId: String(task._id),
        stage,
        recipientCount: recipientUids.length,
        message:
          whatsappResult.reason instanceof Error
            ? whatsappResult.reason.message
            : String(whatsappResult.reason),
      });
    }
    if (pushResult.status === 'rejected') throw pushResult.reason;
    return pushResult.value;
  }

  private static async recordOfferNotifications(
    taskId: mongoose.Types.ObjectId,
    deliveredUids: string[],
    notifiedAt: Date,
  ): Promise<void> {
    if (!deliveredUids.length) return;
    await Task.updateOne(
      {
        _id: taskId,
        'dispatchLogs.candidates': {
          $elemMatch: {
            partnerUid: { $in: deliveredUids },
            notifiedAt: null,
          },
        },
      },
      {
        $set: {
          'dispatchLogs.$[area].candidates.$[candidate].notifiedAt': notifiedAt,
        },
      },
      {
        arrayFilters: [
          { 'area.candidates.partnerUid': { $in: deliveredUids } },
          {
            'candidate.partnerUid': { $in: deliveredUids },
            'candidate.notifiedAt': null,
          },
        ],
      },
    );
    const updatedTask = await Task.findById(taskId).select('dispatchLogs dispatchProgress').lean();
    const refreshedProgress = BookNowAutoAssignService.refreshDispatchProgressCounts(
      updatedTask?.dispatchProgress,
      updatedTask?.dispatchLogs || [],
    );
    await Task.updateOne(
      { _id: taskId },
      {
        ...(refreshedProgress ? { $set: { dispatchProgress: refreshedProgress } } : {}),
        $addToSet: { 'assignmentOffer.notifiedPartnerUids': { $each: deliveredUids } },
      },
    );
  }

  private static async stopOperationsDispatchAfterNotificationFailure(
    taskId: mongoose.Types.ObjectId,
    expectedStage: OfferStage,
    expectedExpiresAt: Date | null,
  ): Promise<boolean> {
    const task = await Task.findById(taskId).lean() as ITask | null;
    const offer = task?.assignmentOffer;
    if (
      !task ||
      !offer ||
      task.status !== 'open' ||
      task.assigneeId ||
      task.assigneeUid ||
      task.partnerId ||
      task.partnerUid ||
      offer.stage !== expectedStage
    ) {
      return false;
    }

    const now = new Date();
    const dispatchLogs = BookNowAutoAssignService.updateDispatchCandidateResponses(
      task.dispatchLogs || [],
      offer.recipientUids || [],
      'closed',
      now,
    );
    const dispatchProgress = BookNowAutoAssignService.buildDispatchProgress(
      dispatchLogs,
      task.dispatchProgress,
      'closed',
      now,
    );
    dispatchProgress.stages = dispatchProgress.stages.map((stage) => ({
      ...stage,
      status: stage.status === 'in_progress'
        ? 'completed'
        : stage.status === 'pending'
          ? 'skipped'
          : stage.status,
      completedAt: stage.completedAt || now,
    }));
    dispatchProgress.supportEscalation.status = 'stopped';

    const stopped = await Task.updateOne(
      {
        _id: taskId,
        status: 'open',
        assigneeId: null,
        assigneeUid: null,
        partnerId: null,
        partnerUid: null,
        'assignmentOffer.stage': expectedStage,
        'assignmentOffer.expiresAt': expectedExpiresAt,
      },
      {
        $set: {
          assignmentStatus: 'pending',
          assignmentOffer: {
            stage: 'closed',
            recipientUids: [],
            notifiedPartnerUids: offer.notifiedPartnerUids || [],
            rejectedPartnerUids: offer.rejectedPartnerUids || [],
            notifiedAt: now,
            expiresAt: null,
          },
          dispatchLogs,
          dispatchProgress,
          operationsDispatchStoppedAt: now,
        },
        $unset: { operationsDispatchStartedAt: '' },
      },
    );
    if (stopped.modifiedCount) {
      logger.warn('[BookNowAutoAssign] Stopped operations dispatch after notification failure', {
        taskId: String(taskId),
        stage: expectedStage,
      });
    }
    return stopped.modifiedCount > 0;
  }

  private static async installOfferStage(
    taskId: mongoose.Types.ObjectId,
    task: ITask,
    stage: OfferStage,
    recipients: EligiblePartner[],
    previouslyNotifiedUids: string[],
    rejectedPartnerUids: string[],
    operationsSelection?: OperationsDispatchSelection,
    expectedStage?: OfferStage | 'closed',
    expectedExpiresAt?: Date | null,
    completedStageUids: string[] = [],
    completedStageResponseStatus: 'timed_out' | 'closed' = 'closed',
    notificationRecipients?: EligiblePartner[],
    expiresAtOverride?: Date | null,
    preservedRecipientUids: string[] = [],
    notificationBatchId?: string,
  ): Promise<boolean> {
    const now = new Date();
    const expiresAt = expiresAtOverride !== undefined
      ? expiresAtOverride
      : stage === 'all'
        ? null
        : new Date(now.getTime() + OFFER_ACCEPTANCE_WINDOW_MS);
    const filteredRecipientUids = await BookNowAutoAssignService.filterTeamPostedRecipientUids(
      task,
      recipients.map((partner) => partner.uid),
      stage,
    );
    const allowedPreservedRecipientUids =
      await BookNowAutoAssignService.filterTeamPostedRecipientUids(
        task,
        preservedRecipientUids,
        stage,
      );
    const recipientUids = Array.from(
      new Set([...filteredRecipientUids, ...allowedPreservedRecipientUids]),
    );
    const notificationRecipientUids = await BookNowAutoAssignService.filterTeamPostedRecipientUids(
      task,
      (notificationRecipients || recipients).map(
      (partner) => partner.uid,
      ),
      stage,
    );
    const hasEligiblePreferredCandidates =
      stage === 'area_rule' &&
      (task.dispatchLogs || []).some((area) =>
        area.candidates.some(
          (candidate) =>
            candidate.dispatchStage === 'area_rule' &&
            candidate.status !== 'ineligible',
        ),
      );
    if (!recipientUids.length && !hasEligiblePreferredCandidates) return false;
    const notifiedPartnerUids = [...new Set(previouslyNotifiedUids)];
    let dispatchLogs = BookNowAutoAssignService.updateDispatchCandidateResponses(
      task.dispatchLogs || [],
      completedStageUids,
      completedStageResponseStatus,
      now,
    );
    dispatchLogs = BookNowAutoAssignService.updateDispatchCandidateResponses(
      dispatchLogs,
      recipientUids,
      'pending',
      now,
    );
    const dispatchProgress = BookNowAutoAssignService.buildDispatchProgress(
      dispatchLogs,
      task.dispatchProgress,
      stage,
      now,
      expiresAt || undefined,
    );
    const currentStageIndex = OFFER_STAGES.indexOf(stage);
    for (const progressStage of dispatchProgress.stages) {
      if (progressStage.stage === stage) continue;
      const progressStageIndex = OFFER_STAGES.indexOf(progressStage.stage);
      if (progressStageIndex < currentStageIndex) {
        if (progressStage.eligibleCount > 0) {
          progressStage.status = 'completed';
          progressStage.completedAt ||= now;
        } else {
          progressStage.status = 'skipped';
          progressStage.completedAt ||= now;
        }
      } else if (progressStage.eligibleCount === 0) {
        progressStage.status = 'skipped';
        progressStage.completedAt ||= now;
      } else {
        progressStage.status = 'pending';
        progressStage.completedAt = undefined;
      }
    }
    const updatedProgress =
      BookNowAutoAssignService.refreshDispatchProgressCounts(dispatchProgress, dispatchLogs) ||
      dispatchProgress;
    const filter: Record<string, unknown> = {
      _id: taskId,
      status: 'open',
      assigneeId: null,
      assigneeUid: null,
      partnerId: null,
      partnerUid: null,
    };
    if (expectedStage) {
      filter['assignmentOffer.stage'] = expectedStage;
      filter['assignmentOffer.expiresAt'] = expectedExpiresAt ?? null;
    } else {
      Object.assign(filter, undispatchedBookNowOfferFilter());
    }

    const updated = await Task.findOneAndUpdate(
      filter,
      {
        $set: {
          assignmentStatus: 'pending',
          dispatchLogs,
          dispatchProgress: updatedProgress,
          ...(operationsSelection
            ? {
                operationsDispatchPreferredUids: operationsSelection.preferredPartnerUids,
                operationsDispatchOtherUids: operationsSelection.otherEligiblePartnerUids,
              }
            : {}),
          assignmentOffer: {
            stage,
            recipientUids,
            notifiedPartnerUids,
            rejectedPartnerUids,
            notifiedAt: now,
            expiresAt,
          },
        },
      },
      { new: true },
    );
    if (!updated) return false;
    const isOperationsDispatch = Boolean(operationsSelection || task.operationsDispatchStartedAt);
    let deliveredUids: string[] = [];
    try {
      deliveredUids = notificationRecipientUids.length
        ? await BookNowAutoAssignService.sendOfferNotification(
            task,
            stage,
            notificationRecipientUids,
            notificationBatchId,
          )
        : [];
    } catch (error) {
      if (isOperationsDispatch) {
        logger.error('[BookNowAutoAssign] Operations offer notification failed', {
          taskId: String(taskId),
          stage,
          message: error instanceof Error ? error.message : String(error),
        });
        if (
          await BookNowAutoAssignService.stopOperationsDispatchAfterNotificationFailure(
            taskId,
            stage,
            expiresAt,
          )
        ) {
          return false;
        }
      }
      throw error;
    }
    if (deliveredUids.length) {
      await BookNowAutoAssignService.recordOfferNotifications(
        taskId,
        deliveredUids,
        now,
      );
    }
    const confirmedUids = new Set([...notifiedPartnerUids, ...deliveredUids]);
    const unconfirmedRecipientUids = recipientUids.filter((uid) => !confirmedUids.has(uid));
    if (
      isOperationsDispatch &&
      (!recipientUids.length || unconfirmedRecipientUids.length > 0) &&
      await BookNowAutoAssignService.stopOperationsDispatchAfterNotificationFailure(
        taskId,
        stage,
        expiresAt,
      )
    ) {
      return false;
    }
    const failedRecipientCount = notificationRecipientUids.length - deliveredUids.length;
    if (failedRecipientCount > 0) {
      logger.warn('[BookNowAutoAssign] Partner offer notification handoff failed', {
        taskId: String(taskId),
        stage,
        recipientCount: failedRecipientCount,
      });
    }
    logger.info(
      notificationRecipientUids.length
        ? '[BookNowAutoAssign] Partner offer wave sent'
        : '[BookNowAutoAssign] Preferred offer window started without notification recipients',
      {
        taskId: String(taskId),
        stage,
        recipientCount: notificationRecipientUids.length,
        recipientUids: notificationRecipientUids,
        expiresAt,
      },
    );
    return true;
  }

  private static async startOfferFlow(
    task: ITask,
    preferredPartnerUid?: string,
    operationsSelection?: OperationsDispatchSelection,
  ): Promise<AutoAssignResult> {
    const taskId = new mongoose.Types.ObjectId(String(task._id));
    const existing = await Task.findById(taskId)
      .select('assignmentOffer status operationsDispatchStoppedAt')
      .lean();
    const restartingStoppedOperationsDispatch = Boolean(
      operationsSelection &&
      existing?.operationsDispatchStoppedAt &&
      existing.assignmentOffer?.stage === 'closed',
    );
    if (
      existing?.assignmentOffer &&
      hasBookNowOfferStarted(existing.assignmentOffer) &&
      !restartingStoppedOperationsDispatch
    ) {
      if (existing.assignmentOffer.stage === 'closed') {
        return {
          assigned: false,
          reason: 'All partner offer tiers expired without acceptance',
        };
      }
      return {
        assigned: false,
        offered: true,
        reason: 'Partner offers are already active',
      };
    }

    const eligiblePartners = await BookNowAutoAssignService.findEligiblePartners(task);
    const [tierResolution, excludedPhones] = await Promise.all([
      BookNowAutoAssignService.resolveOfferTiers(
        task,
        eligiblePartners,
        preferredPartnerUid,
      ),
      BookNowAutoAssignService.getTaskPostedExcludedPhones(),
    ]);
    const tiers = operationsSelection
      ? selectOperationsOfferTiers(tierResolution.tiers, operationsSelection)
      : tierResolution.tiers;
    const previouslyNotifiedUids = restartingStoppedOperationsDispatch
      ? Array.from(new Set([
          ...(task.assignmentOffer?.notifiedPartnerUids || []),
          ...(task.dispatchLogs || []).flatMap((area) =>
            area.candidates
              .filter((candidate) => candidate.notifiedAt)
              .map((candidate) => candidate.partnerUid)
              .filter((uid): uid is string => Boolean(uid)),
          ),
        ]))
      : [];
    const rejectedPartnerUids = restartingStoppedOperationsDispatch
      ? task.assignmentOffer?.rejectedPartnerUids || []
      : [];
    if (
      operationsSelection &&
      operationsSelection.preferredPartnerUids
        .concat(operationsSelection.otherEligiblePartnerUids)
        .some((uid) => rejectedPartnerUids.includes(uid))
    ) {
      throw new BadRequestError('A partner who declined this task cannot be selected again');
    }
    const baseDispatchLogs = BookNowAutoAssignService.mergeEligiblePartnersIntoDispatchLog(
      task,
      task.dispatchLogs || [],
      eligiblePartners,
    );
    const { configuredStageByUid } = tierResolution;
    const dispatchLogs = BookNowAutoAssignService.tagDispatchStages(
      baseDispatchLogs,
      tiers,
      configuredStageByUid,
    );
    const isTeamPosted = await BookNowAutoAssignService.isExcludedCustomer(task, excludedPhones);
    const notificationTiers = tiers;
    const firstStage = getFirstAvailableOfferStage(tiers);
    const dispatchStartedAt = new Date();
    const dispatchProgress = BookNowAutoAssignService.buildDispatchProgress(
      dispatchLogs,
      undefined,
      firstStage || 'closed',
      dispatchStartedAt,
      firstStage && firstStage !== 'all'
        ? new Date(dispatchStartedAt.getTime() + OFFER_ACCEPTANCE_WINDOW_MS)
        : undefined,
    );
    const taskWithDispatch = { ...task, dispatchLogs, dispatchProgress } as ITask;
    await Task.updateOne(
      {
        _id: taskId,
        status: 'open',
        assigneeId: null,
        assigneeUid: null,
        partnerId: null,
        partnerUid: null,
        ...undispatchedBookNowOfferFilter(),
      },
      { $set: { dispatchLogs, dispatchProgress } },
    );

    if (firstStage) {
      const recipients = tiers[firstStage];
      const notificationRecipients = restartingStoppedOperationsDispatch
        ? filterUnnotifiedOfferRecipients(recipients, previouslyNotifiedUids)
        : undefined;
      const installed = await BookNowAutoAssignService.installOfferStage(
        taskId,
        taskWithDispatch,
        firstStage,
        recipients,
        previouslyNotifiedUids,
        rejectedPartnerUids,
        operationsSelection,
        restartingStoppedOperationsDispatch ? 'closed' : undefined,
        restartingStoppedOperationsDispatch ? null : undefined,
        [],
        'closed',
        notificationRecipients,
        undefined,
        [],
        restartingStoppedOperationsDispatch
          ? `manual_restart_${Date.now()}`
          : undefined,
      );
      if (!installed) {
        const latest = await Task.findById(taskId)
          .select('status assignmentOffer operationsDispatchStoppedAt')
          .lean();
        if (latest?.operationsDispatchStoppedAt) {
          return {
            assigned: false,
            reason: 'Notification delivery failed and dispatch was stopped. Review recipients and retry dispatch.',
            dispatchLogs,
          };
        }
        if (latest?.assignmentOffer?.stage === 'closed') {
          return {
            assigned: false,
            reason: 'Dispatch closed before offers could be sent',
            dispatchLogs,
          };
        }
        if (hasBookNowOfferStarted(latest?.assignmentOffer)) {
          return { assigned: false, offered: true, dispatchLogs };
        }
        return {
          assigned: false,
          reason: 'Task is no longer available for partner offers',
          dispatchLogs,
        };
      }
      BookNowAutoAssignService.scheduleDetailedDispatchLogRefresh(
        taskId,
        eligiblePartners,
        tiers,
        configuredStageByUid,
      );
      return {
        assigned: false,
        offered: true,
        reason: `Offers sent to ${firstStage === 'area_rule' ? 'area-rule' : firstStage} partners`,
        dispatchLogs,
      };
    }

    const closedAt = new Date();
    await Task.updateOne(
      {
        _id: taskId,
        status: 'open',
        assigneeId: null,
        assigneeUid: null,
        partnerId: null,
        partnerUid: null,
        ...undispatchedBookNowOfferFilter(),
      },
      {
        $set: {
          assignmentStatus: 'pending',
          assignmentOffer: {
            stage: 'closed',
            recipientUids: [],
            notifiedPartnerUids: [],
            rejectedPartnerUids: [],
            notifiedAt: closedAt,
            expiresAt: null,
          },
          dispatchProgress: BookNowAutoAssignService.buildDispatchProgress(
            dispatchLogs,
            dispatchProgress,
            'closed',
            closedAt,
          ),
        },
      },
    );
    BookNowAutoAssignService.scheduleDetailedDispatchLogRefresh(
      taskId,
      eligiblePartners,
      tiers,
      configuredStageByUid,
    );
    logger.warn(
      isTeamPosted && eligiblePartners.length > 0
        ? '[BookNowAutoAssign] Team-posted work has eligible candidates; partner notifications are disabled'
        : '[BookNowAutoAssign] No eligible partners found for offer flow',
      {
        taskId: String(taskId),
        teamPosted: isTeamPosted,
        qualifiedPartnerCount: eligiblePartners.length,
        partnerNotificationRecipientCount: OFFER_STAGES.reduce(
          (count, stage) => count + notificationTiers[stage].length,
          0,
        ),
      },
    );
    return {
      assigned: false,
      reason:
        isTeamPosted && eligiblePartners.length > 0
          ? 'Team-posted work is not sent to partners'
          : 'No eligible approved partner found for the work area and schedule',
      dispatchLogs,
    };
  }

  private static scheduleDetailedDispatchLogRefresh(
    taskId: mongoose.Types.ObjectId,
    eligiblePartners: EligiblePartner[],
    tiers: Record<OfferStage, EligiblePartner[]>,
    configuredStageByUid: Map<string, OfferStage>,
  ): void {
    setImmediate(() => {
      void BookNowAutoAssignService.refreshDetailedDispatchLog(
        taskId,
        eligiblePartners,
        tiers,
        configuredStageByUid,
      ).catch((error) => {
        logger.error('[BookNowAutoAssign] Failed to refresh detailed dispatch log', {
          taskId: String(taskId),
          error: error instanceof Error ? error.message : String(error),
        });
      });
    });
  }

  private static async refreshDetailedDispatchLog(
    taskId: mongoose.Types.ObjectId,
    eligiblePartners: EligiblePartner[],
    tiers: Record<OfferStage, EligiblePartner[]>,
    configuredStageByUid: Map<string, OfferStage>,
  ): Promise<void> {
    const task = await Task.findById(taskId).lean() as ITask | null;
    if (!task?.updatedAt) return;

    const detailedLogs = await BookNowAutoAssignService.buildDispatchLog(task);
    const mergedLogs = BookNowAutoAssignService.mergeEligiblePartnersIntoDispatchLog(
      task,
      detailedLogs,
      eligiblePartners,
    );
    const stagedLogs = BookNowAutoAssignService.tagDispatchStages(
      mergedLogs,
      tiers,
      configuredStageByUid,
    );
    const currentCandidateById = new Map<string, IDispatchCandidateLog>();
    for (const area of task.dispatchLogs || []) {
      for (const candidate of area.candidates) {
        for (const identifier of [candidate.partnerUid, candidate.partnerId]) {
          const normalizedIdentifier = String(identifier || '').trim();
          if (normalizedIdentifier) currentCandidateById.set(normalizedIdentifier, candidate);
        }
      }
    }

    const dispatchLogs = stagedLogs.map((area) => {
      const candidates = area.candidates.map((candidate) => {
        const currentCandidate =
          currentCandidateById.get(String(candidate.partnerUid || '').trim()) ||
          currentCandidateById.get(String(candidate.partnerId || '').trim());
        if (!currentCandidate) return candidate;
        return {
          ...candidate,
          status: currentCandidate.status,
          ...(currentCandidate.responseStatus
            ? { responseStatus: currentCandidate.responseStatus }
            : {}),
          ...(currentCandidate.notifiedAt !== undefined
            ? { notifiedAt: currentCandidate.notifiedAt }
            : {}),
          ...(currentCandidate.respondedAt !== undefined
            ? { respondedAt: currentCandidate.respondedAt }
            : {}),
          dispatchStage: currentCandidate.dispatchStage || candidate.dispatchStage,
        };
      });
      return {
        ...area,
        candidates,
        matchedCategoryCount: candidates.length,
        eligibleCount: candidates.filter(
          (candidate) =>
            candidate.status === 'eligible' ||
            candidate.status === 'assigned' ||
            candidate.status === 'notified',
        ).length,
        notifiedCount: candidates.filter(
          (candidate) =>
            Boolean(candidate.notifiedAt) ||
            candidate.status === 'notified' ||
            candidate.status === 'assigned' ||
            candidate.status === 'timed_out',
        ).length,
        acceptedCount: candidates.filter(
          (candidate) => candidate.responseStatus === 'accepted',
        ).length,
        rejectedCount: candidates.filter(
          (candidate) => candidate.responseStatus === 'rejected',
        ).length,
        timedOutCount: candidates.filter(
          (candidate) => candidate.responseStatus === 'timed_out',
        ).length,
        assignedCount: candidates.filter(
          (candidate) => candidate.status === 'assigned',
        ).length,
      };
    });
    const dispatchProgress = BookNowAutoAssignService.refreshDispatchProgressCounts(
      task.dispatchProgress,
      dispatchLogs,
    );

    const update = await Task.updateOne(
      { _id: taskId, updatedAt: task.updatedAt },
      {
        $set: {
          dispatchLogs,
          ...(dispatchProgress ? { dispatchProgress } : {}),
        },
      },
    );
    if (!update.matchedCount) {
      logger.debug('[BookNowAutoAssign] Skipped stale detailed dispatch log refresh', {
        taskId: String(taskId),
      });
    }
  }

  static async dispatchBookNowOffers(
    task: ITask,
    preferredPartnerUid?: string,
  ): Promise<AutoAssignResult> {
    if (task.operationsCreated) {
      return {
        assigned: false,
        reason: 'Operations-created work uses a read-only dispatch preview',
      };
    }
    if (!isPartnerOfferTask(task)) {
      return { assigned: false, reason: 'Partner offer dispatch is only for Book Now or Hourly work' };
    }
    if (task.status !== 'open') {
      return { assigned: false, reason: 'Work is not open for partner offers' };
    }
    if (!isBookNowOfferBeforeScheduledStart(task)) {
      return { assigned: false, reason: 'Scheduled work start time has passed' };
    }
    if (task.assigneeId || task.assigneeUid || task.partnerId || task.partnerUid) {
      return { assigned: false, reason: 'Work already has an assigned partner' };
    }

    return BookNowAutoAssignService.startOfferFlow(task, preferredPartnerUid);
  }

  static async startOperationsBookingDispatch(
    taskIdValue: string,
    selectionValue: OperationsDispatchSelection,
  ): Promise<{ offered: boolean; reason?: string; notifiedCount?: number }> {
    if (!mongoose.Types.ObjectId.isValid(taskIdValue)) {
      throw new BadRequestError('A valid task is required');
    }
    const selection = normalizeOperationsDispatchSelection(selectionValue);
    const taskId = new mongoose.Types.ObjectId(taskIdValue);
    const task = await Task.findById(taskId).lean() as ITask | null;
    if (!task) throw new NotFoundError('Task not found');
    if (!task.operationsCreated || !isPartnerOfferTask(task)) {
      throw new BadRequestError('Dispatch can only be started for operations Book Now tasks');
    }
    if (
      task.status !== 'open' ||
      task.assigneeId ||
      task.assigneeUid ||
      task.partnerId ||
      task.partnerUid ||
      !isBookNowOfferBeforeScheduledStart(task)
    ) {
      throw new BadRequestError('Dispatch requires open, unassigned work before its scheduled start');
    }
    if (task.operationsDispatchStartedAt) {
      return { offered: true, reason: 'Dispatch has already been started' };
    }
    if (task.assignmentOffer?.stage === 'closed' && !task.operationsDispatchStoppedAt) {
      throw new BadRequestError('Dispatch has already closed for this task');
    }
    if (task.operationsDispatchStoppedAt && task.assignmentOffer?.stage !== 'closed') {
      throw new ConflictError('A dispatch retry is already being processed');
    }

    if (task.assignmentOffer?.stage && task.assignmentOffer.stage !== 'closed') {
      if (
        task.assignmentOffer.stage !== 'area_rule' ||
        !task.assignmentOffer.expiresAt ||
        task.assignmentOffer.expiresAt <= new Date()
      ) {
        throw new ConflictError('The current dispatch stage no longer allows recipient selection');
      }
      const updated = await BookNowAutoAssignService.updateOperationsBookingDispatchSelection(
        taskIdValue,
        selection,
        true,
      );
      return {
        offered: !updated.dispatchStopped,
        notifiedCount: updated.notifiedCount,
        reason: updated.dispatchStopped
          ? 'Notification delivery failed and dispatch was stopped. Review recipients and retry dispatch.'
          : updated.stage === 'all'
            ? 'Selected other partners were notified immediately'
            : 'Existing dispatch audience updated',
      };
    }

    const result = await BookNowAutoAssignService.startOfferFlow(
      resolveTaskLocationForPartnerMatching(task),
      undefined,
      selection,
    );
    if (result.offered) {
      const startedAt = new Date();
      const marked = await Task.updateOne(
        {
          _id: taskId,
          operationsCreated: true,
          operationsDispatchStartedAt: { $exists: false },
        },
        {
          $set: {
            operationsDispatchStartedAt: startedAt,
          },
          $unset: { operationsDispatchStoppedAt: '' },
        },
      );
      if (!marked.matchedCount) {
        const latest = await Task.findById(taskId)
          .select('operationsDispatchStartedAt')
          .lean();
        if (latest?.operationsDispatchStartedAt) {
          return { offered: true, reason: 'Dispatch has already been started' };
        }
        throw new ConflictError('Dispatch started, but its opt-in state could not be saved');
      }
    }
    return {
      offered: Boolean(result.offered),
      notifiedCount: result.offered ? undefined : 0,
      reason: result.reason,
    };
  }

  static async updateOperationsBookingDispatchSelection(
    taskIdValue: string,
    selectionValue: OperationsDispatchSelection,
    startingDispatch = false,
  ): Promise<{
    stage: 'area_rule' | 'all' | 'closed';
    notifiedCount: number;
    notificationAttemptedCount: number;
    dispatchStopped: boolean;
    preferredPartnerUids: string[];
    otherEligiblePartnerUids: string[];
  }> {
    if (!mongoose.Types.ObjectId.isValid(taskIdValue)) {
      throw new BadRequestError('A valid task is required');
    }
    const selection = normalizeOperationsDispatchSelection(selectionValue);
    const taskId = new mongoose.Types.ObjectId(taskIdValue);
    const task = await Task.findById(taskId).lean() as ITask | null;
    const currentOffer = task?.assignmentOffer;
    if (!task) throw new NotFoundError('Task not found');
    if (!currentOffer) {
      throw new ConflictError('There is no active dispatch audience to update');
    }
    if (!task.operationsCreated || !isPartnerOfferTask(task)) {
      throw new BadRequestError('Recipient selection is only available for operations Book Now tasks');
    }
    const preferredStageActive =
      currentOffer.stage === 'area_rule' &&
      currentOffer.expiresAt != null &&
      currentOffer.expiresAt > new Date();
    const otherStageActive =
      !startingDispatch &&
      currentOffer.stage === 'all' &&
      !currentOffer.expiresAt;
    const editingOtherStage = otherStageActive;
    if (
      (!startingDispatch && !task.operationsDispatchStartedAt) ||
      (startingDispatch && task.operationsDispatchStartedAt) ||
      task.status !== 'open' ||
      task.assigneeId ||
      task.assigneeUid ||
      task.partnerId ||
      task.partnerUid ||
      !isBookNowOfferBeforeScheduledStart(task) ||
      (startingDispatch && !preferredStageActive) ||
      (!startingDispatch && !preferredStageActive && !otherStageActive)
    ) {
      throw new ConflictError('Recipient selection is locked after dispatch closes or the scheduled start passes');
    }
    if (
      editingOtherStage &&
      (
        selection.preferredPartnerUids.length !==
          (task.operationsDispatchPreferredUids || []).length ||
        selection.preferredPartnerUids.some(
          (uid) => !(task.operationsDispatchPreferredUids || []).includes(uid),
        )
      )
    ) {
      throw new BadRequestError('Preferred recipients are locked after the preferred-partner stage ends');
    }
    if (editingOtherStage && selection.otherEligiblePartnerUids.length === 0) {
      throw new BadRequestError('Select at least one other eligible partner while this stage is active');
    }

    const eligiblePartners = await BookNowAutoAssignService.findEligiblePartners(task);
    const tierResolution = await BookNowAutoAssignService.resolveOfferTiers(task, eligiblePartners);
    const selectedTiers = editingOtherStage
      ? selectOperationsOfferTiers(tierResolution.tiers, {
          preferredPartnerUids: [],
          otherEligiblePartnerUids: selection.otherEligiblePartnerUids,
        })
      : selectOperationsOfferTiers(tierResolution.tiers, selection);
    const rejectedUids = new Set(currentOffer.rejectedPartnerUids || []);
    const activeSelectionUids = editingOtherStage
      ? selection.otherEligiblePartnerUids
      : [
          ...selection.preferredPartnerUids,
          ...selection.otherEligiblePartnerUids,
        ];
    if (
      activeSelectionUids.some((uid) => rejectedUids.has(uid))
    ) {
      throw new BadRequestError('A partner who declined this task cannot be selected again');
    }

    const selectedPreferredUids = editingOtherStage
      ? task.operationsDispatchPreferredUids || []
      : await BookNowAutoAssignService.filterTeamPostedRecipientUids(
          task,
          selectedTiers.area_rule.map((partner) => partner.uid),
          'area_rule',
        );
    const selectedOtherUids = await BookNowAutoAssignService.filterTeamPostedRecipientUids(
      task,
      selectedTiers.all.map((partner) => partner.uid),
      'all',
    );
    const targetStage: 'area_rule' | 'all' | 'closed' = editingOtherStage
      ? selectedOtherUids.length
        ? 'all'
        : 'closed'
      : selectedPreferredUids.length
        ? 'area_rule'
        : selectedOtherUids.length
          ? 'all'
          : 'closed';
    if (targetStage === 'closed') {
      throw new BadRequestError('The selected partners are not available to receive offers');
    }

    const targetUids = targetStage === 'area_rule' ? selectedPreferredUids : selectedOtherUids;
    const oldRecipientUids = currentOffer.recipientUids || [];
    const removedUids = oldRecipientUids.filter((uid) => !targetUids.includes(uid));
    const now = new Date();
    const baseDispatchLogs = BookNowAutoAssignService.mergeEligiblePartnersIntoDispatchLog(
      task,
      task.dispatchLogs || [],
      eligiblePartners,
    );
    let dispatchLogs = BookNowAutoAssignService.tagDispatchStages(
      baseDispatchLogs,
      selectedTiers,
      tierResolution.configuredStageByUid,
    );
    dispatchLogs = BookNowAutoAssignService.updateDispatchCandidateResponses(
      dispatchLogs,
      removedUids,
      'closed',
      now,
    );
    dispatchLogs = BookNowAutoAssignService.updateDispatchCandidateResponses(
      dispatchLogs,
      targetUids,
      'pending',
      now,
    );

    const nextStage = targetStage === 'all' ? 'all' : 'area_rule';
    const dispatchProgress = BookNowAutoAssignService.buildDispatchProgress(
      dispatchLogs,
      task.dispatchProgress,
      nextStage,
      now,
      targetStage === 'area_rule' ? currentOffer.expiresAt || undefined : undefined,
    );
    dispatchProgress.startedAt = task.dispatchProgress?.startedAt || now;
    if (targetStage === 'area_rule') {
      const previousPreferredProgress = task.dispatchProgress?.stages.find(
        (stage) => stage.stage === 'area_rule',
      );
      dispatchProgress.stages = dispatchProgress.stages.map((stage) =>
        stage.stage === 'area_rule'
          ? {
              ...stage,
              startedAt: previousPreferredProgress?.startedAt || stage.startedAt,
              expiresAt: currentOffer.expiresAt || undefined,
            }
          : stage,
      );
    }

    const previousNotifiedUids = currentOffer.notifiedPartnerUids || [];
    const previouslyNotified = new Set([
      ...previousNotifiedUids,
      ...dispatchLogs.flatMap((area) =>
        area.candidates
          .filter((candidate) => candidate.notifiedAt)
          .map((candidate) => candidate.partnerUid)
          .filter((uid): uid is string => Boolean(uid)),
      ),
    ]);
    const notificationStage = targetStage === 'area_rule' ? 'area_rule' : 'all';
    const notificationUids = targetUids.filter(
      (uid) => !oldRecipientUids.includes(uid) && !previouslyNotified.has(uid),
    );
    const updated = await Task.findOneAndUpdate(
      {
        _id: taskId,
        operationsCreated: true,
        operationsDispatchStartedAt: startingDispatch
          ? { $exists: false }
          : { $exists: true },
        status: 'open',
        assigneeId: null,
        assigneeUid: null,
        partnerId: null,
        partnerUid: null,
        'assignmentOffer.stage': currentOffer.stage,
        'assignmentOffer.expiresAt': currentOffer.expiresAt ?? null,
        updatedAt: task.updatedAt,
      },
      {
        $set: {
          ...(startingDispatch ? { operationsDispatchStartedAt: now } : {}),
          operationsDispatchPreferredUids: selection.preferredPartnerUids,
          operationsDispatchOtherUids: selection.otherEligiblePartnerUids,
          assignmentStatus: 'pending',
          assignmentOffer: {
            stage: targetStage,
            recipientUids: targetUids,
            notifiedPartnerUids: previousNotifiedUids,
            rejectedPartnerUids: currentOffer.rejectedPartnerUids || [],
            notifiedAt: now,
            expiresAt: targetStage === 'area_rule' ? currentOffer.expiresAt : null,
          },
          dispatchLogs,
          dispatchProgress,
        },
        ...(startingDispatch
          ? { $unset: { operationsDispatchStoppedAt: '' } }
          : {}),
      },
      { new: true },
    );
    if (!updated) {
      throw new ConflictError('Recipient selection changed because the dispatch stage advanced');
    }

    const notificationPartners = targetUids
      .filter((uid) => notificationUids.includes(uid))
      .map((uid) => selectedTiers[notificationStage].find((partner) => partner.uid === uid))
      .filter((partner): partner is EligiblePartner => Boolean(partner));
    let deliveredUids: string[] = [];
    const expectedExpiresAt = targetStage === 'area_rule'
      ? currentOffer.expiresAt || null
      : null;
    try {
      deliveredUids = notificationPartners.length
        ? await BookNowAutoAssignService.sendOfferNotification(
            task,
            notificationStage,
            notificationPartners.map((partner) => partner.uid),
            `selection_${now.getTime()}`,
          )
        : [];
    } catch (error) {
      logger.error('[BookNowAutoAssign] Operations recipient notification failed', {
        taskId: String(taskId),
        stage: targetStage,
        message: error instanceof Error ? error.message : String(error),
      });
      const stopped = await BookNowAutoAssignService.stopOperationsDispatchAfterNotificationFailure(
        taskId,
        targetStage,
        expectedExpiresAt,
      );
      if (stopped) {
        return {
          stage: 'closed',
          notifiedCount: 0,
          notificationAttemptedCount: notificationPartners.length,
          dispatchStopped: true,
          preferredPartnerUids: selection.preferredPartnerUids,
          otherEligiblePartnerUids: selection.otherEligiblePartnerUids,
        };
      }
      throw error;
    }
    if (deliveredUids.length) {
      await BookNowAutoAssignService.recordOfferNotifications(taskId, deliveredUids, now);
    }
    const confirmedUids = new Set([...previouslyNotified, ...deliveredUids]);
    const hasUnconfirmedRecipients = targetUids.some((uid) => !confirmedUids.has(uid));
    if (
      hasUnconfirmedRecipients &&
      await BookNowAutoAssignService.stopOperationsDispatchAfterNotificationFailure(
        taskId,
        targetStage,
        expectedExpiresAt,
      )
    ) {
      return {
        stage: 'closed',
        notifiedCount: deliveredUids.length,
        notificationAttemptedCount: notificationPartners.length,
        dispatchStopped: true,
        preferredPartnerUids: selection.preferredPartnerUids,
        otherEligiblePartnerUids: selection.otherEligiblePartnerUids,
      };
    }
    return {
      stage: targetStage,
      notifiedCount: deliveredUids.length,
      notificationAttemptedCount: notificationPartners.length,
      dispatchStopped: false,
      preferredPartnerUids: selection.preferredPartnerUids,
      otherEligiblePartnerUids: selection.otherEligiblePartnerUids,
    };
  }

  static async closeOffersAtScheduledStart(taskIdValue: string): Promise<boolean> {
    if (!mongoose.Types.ObjectId.isValid(taskIdValue)) return false;
    const taskId = new mongoose.Types.ObjectId(taskIdValue);
    const task = await Task.findById(taskId).lean() as ITask | null;
    if (!task || task.status !== 'open' || !task.assignmentOffer) return false;
    const scheduledStart = getBookNowScheduledStartAt(task);
    if (!scheduledStart || new Date() < scheduledStart) return false;

    const now = new Date();
    const dispatchLogs = BookNowAutoAssignService.updateDispatchCandidateResponses(
      task.dispatchLogs || [],
      task.assignmentOffer.recipientUids || [],
      'closed',
      now,
    );
    const dispatchProgress = BookNowAutoAssignService.refreshDispatchProgressCounts(
      task.dispatchProgress,
      dispatchLogs,
    );
    if (dispatchProgress) {
      dispatchProgress.currentStage = 'closed';
      dispatchProgress.stages = dispatchProgress.stages.map((stage) => ({
        ...stage,
        status: stage.status === 'in_progress' ? 'completed' : stage.status,
        completedAt: stage.completedAt || now,
      }));
    }
    const result = await Task.updateOne(
      {
        _id: taskId,
        status: 'open',
        'assignmentOffer.stage': task.assignmentOffer.stage,
      },
      {
        $set: {
          'assignmentOffer.stage': 'closed',
          'assignmentOffer.recipientUids': [],
          'assignmentOffer.expiresAt': null,
          dispatchLogs,
          ...(dispatchProgress ? { dispatchProgress } : {}),
        },
      },
    );
    return result.modifiedCount > 0;
  }

  static async advanceOfferStage(taskIdValue: string): Promise<boolean> {
    if (!mongoose.Types.ObjectId.isValid(taskIdValue)) return false;
    const taskId = new mongoose.Types.ObjectId(taskIdValue);
    const task = await Task.findById(taskId).lean() as ITask | null;
    if (
      !task ||
      (task.operationsCreated && !task.operationsDispatchStartedAt) ||
      task.status !== 'open' ||
      task.assigneeId ||
      task.assigneeUid ||
      task.partnerId ||
      task.partnerUid ||
      !task.assignmentOffer ||
      task.assignmentOffer.stage === 'closed'
    ) {
      return false;
    }
    if (await BookNowAutoAssignService.closeOffersAtScheduledStart(taskIdValue)) {
      return true;
    }
    const currentOffer = task.assignmentOffer;
    const currentStageIndex = OFFER_STAGES.indexOf(currentOffer.stage as OfferStage);
    if (
      currentStageIndex < 0 ||
      currentStageIndex >= OFFER_STAGES.length - 1 ||
      !currentOffer.expiresAt ||
      currentOffer.expiresAt > new Date()
    ) {
      return false;
    }
    const preferredProgress = task.dispatchProgress?.stages.find(
      (stageProgress) => stageProgress.stage === 'area_rule',
    );
    if (
      hasAcceptedPreferredOffer(task.dispatchLogs || []) ||
      (preferredProgress?.acceptedCount || 0) > 0
    ) {
      return false;
    }

    const eligiblePartners = await BookNowAutoAssignService.findEligiblePartners(task);
    const tierResolution =
      await BookNowAutoAssignService.resolveOfferTiers(task, eligiblePartners);
    let tiers = tierResolution.tiers;
    if (task.operationsCreated) {
      const selectedPreferredUids = new Set(task.operationsDispatchPreferredUids || []);
      const selectedOtherUids = new Set(task.operationsDispatchOtherUids || []);
      tiers = {
        ...tiers,
        area_rule: tiers.area_rule.filter((partner) => selectedPreferredUids.has(partner.uid)),
        all: tiers.all.filter((partner) => selectedOtherUids.has(partner.uid)),
      };
    }
    const { configuredStageByUid } = tierResolution;
    const notificationTiers = tiers;
    const activeUids = new Set(currentOffer.recipientUids || []);
    const rejectedUids = new Set(currentOffer.rejectedPartnerUids || []);
    for (let index = currentStageIndex + 1; index < OFFER_STAGES.length; index += 1) {
      const stage = OFFER_STAGES[index];
      const newRecipients = notificationTiers[stage].filter(
        (partner) => !activeUids.has(partner.uid) && !rejectedUids.has(partner.uid),
      );
      if (!newRecipients.length) continue;

      const activePendingUids = (currentOffer.recipientUids || []).filter((uid) => {
        if (rejectedUids.has(uid)) return false;
        const candidate = (task.dispatchLogs || [])
          .flatMap((area) => area.candidates)
          .find((item) => item.partnerUid === uid);
        return candidate?.responseStatus !== 'rejected';
      });
      const allRecipients = mergeActiveOfferRecipients(
        activePendingUids,
        eligiblePartners,
        newRecipients,
      );
      const dispatchLogs = BookNowAutoAssignService.tagDispatchStages(
        task.dispatchLogs || [],
        tiers,
        configuredStageByUid,
      );
      const nextStageDeadline = stage === 'all'
        ? null
        : new Date(Date.now() + OFFER_ACCEPTANCE_WINDOW_MS);
      return BookNowAutoAssignService.installOfferStage(
        taskId,
        { ...task, dispatchLogs } as ITask,
        stage,
        allRecipients,
        currentOffer.notifiedPartnerUids || [],
        currentOffer.rejectedPartnerUids || [],
        undefined,
        currentOffer.stage,
        currentOffer.expiresAt,
        [],
        'closed',
        newRecipients,
        nextStageDeadline,
        activePendingUids,
      );
    }
    if (task.operationsCreated && currentOffer.stage === 'area_rule') {
      const closedAt = new Date();
      const dispatchLogs = BookNowAutoAssignService.updateDispatchCandidateResponses(
        task.dispatchLogs || [],
        currentOffer.recipientUids || [],
        'closed',
        closedAt,
      );
      const dispatchProgress = BookNowAutoAssignService.buildDispatchProgress(
        dispatchLogs,
        task.dispatchProgress,
        'closed',
        closedAt,
      );
      dispatchProgress.stages = dispatchProgress.stages.map((stage) => ({
        ...stage,
        status: stage.status === 'in_progress' ? 'completed' : stage.status,
        completedAt: stage.completedAt || closedAt,
      }));
      const closed = await Task.updateOne(
        {
          _id: taskId,
          status: 'open',
          'assignmentOffer.stage': currentOffer.stage,
          'assignmentOffer.expiresAt': currentOffer.expiresAt,
        },
        {
          $set: {
            assignmentOffer: {
              stage: 'closed',
              recipientUids: [],
              notifiedPartnerUids: currentOffer.notifiedPartnerUids || [],
              rejectedPartnerUids: currentOffer.rejectedPartnerUids || [],
              notifiedAt: closedAt,
              expiresAt: null,
            },
            dispatchLogs,
            dispatchProgress,
          },
        },
      );
      return closed.modifiedCount > 0;
    }
    return false;
  }

  static async notifyOfferStageImmediately(
    taskIdValue: string,
    stage: Exclude<OfferStage, 'preferred'>,
  ): Promise<{ stage: Exclude<OfferStage, 'preferred'>; notifiedCount: number }> {
    if (!mongoose.Types.ObjectId.isValid(taskIdValue)) {
      throw new BadRequestError('A valid task is required');
    }
    const taskId = new mongoose.Types.ObjectId(taskIdValue);
    const task = await Task.findById(taskId).lean() as ITask | null;
    if (
      !task ||
      !isPartnerOfferTask(task) ||
      task.operationsCreated ||
      task.status !== 'open' ||
      !isBookNowOfferBeforeScheduledStart(task) ||
      task.assigneeId ||
      task.assigneeUid ||
      task.partnerId ||
      task.partnerUid
    ) {
      throw new BadRequestError('Only open, unassigned partner-offer work can be notified');
    }
    const eligiblePartners = await BookNowAutoAssignService.findEligiblePartners(task);
    const { tiers, configuredStageByUid } =
      await BookNowAutoAssignService.resolveOfferTiers(task, eligiblePartners);
    const excludedPhones = await BookNowAutoAssignService.getTaskPostedExcludedPhones();
    const isTeamPosted = await BookNowAutoAssignService.isExcludedCustomer(task, excludedPhones);
    const notificationTiers = tiers;
    if (stage === 'all') {
      const preferredProgress = task.dispatchProgress?.stages.find(
        (stageProgress) => stageProgress.stage === 'area_rule',
      );
      const hasEligiblePreferredPartners =
        tiers.area_rule.length > 0 || (preferredProgress?.eligibleCount || 0) > 0;
      const preferredStageExpiresAt =
        task.assignmentOffer?.stage === 'area_rule'
          ? task.assignmentOffer.expiresAt
          : preferredProgress?.expiresAt;
      if (
        hasAcceptedPreferredOffer(task.dispatchLogs || []) ||
        (preferredProgress?.acceptedCount || 0) > 0 ||
        !canStartAllOfferStage(
          hasEligiblePreferredPartners,
          preferredStageExpiresAt,
        )
      ) {
        throw new BadRequestError(
          'Other eligible partners can only be notified after the 45-minute preferred-partner window ends without an accepted offer',
        );
      }
    }
    const dispatchLogs = BookNowAutoAssignService.tagDispatchStages(
      BookNowAutoAssignService.mergeEligiblePartnersIntoDispatchLog(
        task,
        await BookNowAutoAssignService.buildDispatchLog(task),
        eligiblePartners,
      ),
      tiers,
      configuredStageByUid,
    );
    const alreadyNotifiedUids = new Set(
      dispatchLogs.flatMap((area) =>
        area.candidates
          .filter((candidate) => candidate.notifiedAt)
          .map((candidate) => candidate.partnerUid)
          .filter((uid): uid is string => Boolean(uid)),
      ),
    );
    const teamEligibleUids = new Set(
      await BookNowAutoAssignService.filterTeamPostedRecipientUids(
        task,
        notificationTiers[stage].map((partner) => partner.uid),
        stage,
      ),
    );
    const newlyNotifiedRecipients = notificationTiers[stage].filter(
      (partner) =>
        teamEligibleUids.has(partner.uid) && !alreadyNotifiedUids.has(partner.uid),
    );
    if (!newlyNotifiedRecipients.length) {
      throw new BadRequestError(
        isTeamPosted
          ? 'No eligible team partners with phones in Task-Posted Email exclusions are available in this stage'
          : `No unnotified eligible partners are available in the ${stage} stage`,
      );
    }

    const currentOffer = task.assignmentOffer;
    const activeRecipientUids =
      currentOffer && currentOffer.stage !== 'closed'
        ? currentOffer.recipientUids || []
        : [];
    const activePendingUids = activeRecipientUids.filter((uid) => {
      const candidate = dispatchLogs
        .flatMap((area) => area.candidates)
        .find((item) => item.partnerUid === uid);
      return candidate?.responseStatus === undefined || candidate.responseStatus === 'pending';
    });
    const appendToActiveOffer = Boolean(
      currentOffer &&
        currentOffer.stage !== 'closed' &&
        (!currentOffer.expiresAt || currentOffer.expiresAt > new Date()),
    );
    const recipients = appendToActiveOffer
      ? mergeActiveOfferRecipients(
          activePendingUids,
          eligiblePartners,
          newlyNotifiedRecipients,
        )
      : newlyNotifiedRecipients;
    const recipientsToClose = appendToActiveOffer
      ? []
      : activePendingUids.filter(
          (uid) => !recipients.some((partner) => partner.uid === uid),
        );
    const previouslyNotifiedUids = Array.from(
      new Set([
        ...(currentOffer?.notifiedPartnerUids || []),
        ...Array.from(alreadyNotifiedUids),
      ]),
    );
    const rejectedPartnerUids = currentOffer?.rejectedPartnerUids || [];
    const installed = await BookNowAutoAssignService.installOfferStage(
      taskId,
      { ...task, dispatchLogs } as ITask,
      appendToActiveOffer ? currentOffer!.stage as OfferStage : stage,
      recipients,
      previouslyNotifiedUids,
      rejectedPartnerUids,
      undefined,
      currentOffer?.stage,
      currentOffer?.expiresAt ?? null,
      recipientsToClose,
      'closed',
      newlyNotifiedRecipients,
      appendToActiveOffer ? currentOffer!.expiresAt ?? null : undefined,
      appendToActiveOffer ? activePendingUids : [],
    );
    if (!installed) {
      throw new BadRequestError('The work changed before notifications could be sent. Refresh and try again.');
    }

    const recipientUids = new Set(recipients.map((partner) => partner.uid));
    const updatedTask = await Task.findById(taskId).select('dispatchLogs').lean();
    const notifiedCount = (updatedTask?.dispatchLogs || []).reduce(
      (count, area) =>
        count +
        area.candidates.filter(
          (candidate) =>
            candidate.dispatchStage === stage &&
            candidate.partnerUid &&
            recipientUids.has(candidate.partnerUid) &&
            candidate.notifiedAt,
        ).length,
      0,
    );
    return { stage, notifiedCount };
  }

  static async getOperationsBookingDispatchPreview(taskIdValue: string): Promise<{
    preferredPartners: Array<Omit<EligiblePartner, 'phone'>>;
    otherEligiblePartners: Array<Omit<EligiblePartner, 'phone'>>;
  }> {
    if (!mongoose.Types.ObjectId.isValid(taskIdValue)) {
      throw new BadRequestError('A valid task is required');
    }
    const task = await Task.findById(new mongoose.Types.ObjectId(taskIdValue)).lean() as ITask | null;
    if (!task) throw new NotFoundError('Task not found');
    if (!task.operationsCreated || !isPartnerOfferTask(task)) {
      throw new BadRequestError('Dispatch preview is only available for operations Book Now tasks');
    }

    const eligiblePartners = await BookNowAutoAssignService.findEligiblePartners(task);
    const { tiers } = await BookNowAutoAssignService.resolveOfferTiers(task, eligiblePartners);
    const withoutPhone = ({ phone: _phone, ...partner }: EligiblePartner) => partner;
    return {
      preferredPartners: tiers.area_rule.map(withoutPhone),
      otherEligiblePartners: tiers.all.map(withoutPhone),
    };
  }

  static async retryUnnotifiedOffers(taskIdValue: string): Promise<boolean> {
    if (!mongoose.Types.ObjectId.isValid(taskIdValue)) return false;
    const taskId = new mongoose.Types.ObjectId(taskIdValue);
    const task = await Task.findById(taskId).lean() as ITask | null;
    if (
      !task ||
      (task.operationsCreated && !task.operationsDispatchStartedAt) ||
      task.status !== 'open' ||
      !task.assignmentOffer
    ) return false;
    if (!isBookNowOfferBeforeScheduledStart(task)) {
      await BookNowAutoAssignService.closeOffersAtScheduledStart(taskIdValue);
      return false;
    }

    const offer = task.assignmentOffer;
    if (
      offer.stage === 'closed' ||
      !offer.recipientUids?.length
    ) {
      return false;
    }

    const notifiedUids = new Set(
      [
        ...(task.assignmentOffer.notifiedPartnerUids || []),
        ...(task.dispatchLogs || []).flatMap((area) =>
          area.candidates
            .filter((candidate) => candidate.notifiedAt)
            .map((candidate) => candidate.partnerUid)
            .filter((uid): uid is string => Boolean(uid)),
        ),
      ],
    );
    let recipientUids = offer.recipientUids.filter((uid) => !notifiedUids.has(uid));
    const excludedPhones = await BookNowAutoAssignService.getTaskPostedExcludedPhones();
    if (await BookNowAutoAssignService.isExcludedCustomer(task, excludedPhones)) {
      const eligiblePartners = await BookNowAutoAssignService.findEligiblePartners(task);
      const { tiers } = await BookNowAutoAssignService.resolveOfferTiers(task, eligiblePartners);
      const notificationTiers = tiers;
      const notificationEligibleUids = new Set(
        OFFER_STAGES.flatMap((stage) => notificationTiers[stage]).map(
          (partner) => partner.uid,
        ),
      );
      recipientUids = recipientUids.filter((uid) => notificationEligibleUids.has(uid));
    }
    if (!recipientUids.length) return false;

    const stage = offer.stage as OfferStage;
    let deliveredUids: string[] = [];
    try {
      deliveredUids = await BookNowAutoAssignService.sendOfferNotification(
        task,
        stage,
        recipientUids,
      );
    } catch (error) {
      if (task.operationsCreated) {
        logger.error('[BookNowAutoAssign] Operations retry notification failed', {
          taskId: String(taskId),
          stage,
          message: error instanceof Error ? error.message : String(error),
        });
        await BookNowAutoAssignService.stopOperationsDispatchAfterNotificationFailure(
          taskId,
          stage,
          offer.expiresAt || null,
        );
        return false;
      }
      throw error;
    }
    if (task.operationsCreated && deliveredUids.length < recipientUids.length) {
      await BookNowAutoAssignService.stopOperationsDispatchAfterNotificationFailure(
        taskId,
        stage,
        offer.expiresAt || null,
      );
      return false;
    }
    if (!deliveredUids.length) return false;

    await BookNowAutoAssignService.recordOfferNotifications(
      taskId,
      deliveredUids,
      new Date(),
    );
    logger.info('[BookNowAutoAssign] Retried unconfirmed partner offer notification', {
      taskId: String(taskId),
      stage,
      recipientCount: deliveredUids.length,
    });
    return true;
  }

  static async restoreTimedOutOffer(taskIdValue: string): Promise<boolean> {
    if (!mongoose.Types.ObjectId.isValid(taskIdValue)) return false;
    const taskId = new mongoose.Types.ObjectId(taskIdValue);
    const task = await Task.findById(taskId).lean() as ITask | null;
    if (
      !task ||
      (task.operationsCreated &&
        (!task.operationsDispatchStartedAt ||
          !Array.isArray(task.operationsDispatchPreferredUids) ||
          !Array.isArray(task.operationsDispatchOtherUids))) ||
      task.status !== 'open' ||
      !isBookNowOfferBeforeScheduledStart(task) ||
      task.assigneeId ||
      task.assigneeUid ||
      task.partnerId ||
      task.partnerUid ||
      task.assignmentOffer?.stage !== 'closed' ||
      !(task.dispatchLogs || []).some((area) =>
        area.candidates.some((candidate) => candidate.responseStatus === 'timed_out'),
      )
    ) {
      return false;
    }

    const eligiblePartners = await BookNowAutoAssignService.findEligiblePartners(task);
    const tierResolution =
      await BookNowAutoAssignService.resolveOfferTiers(task, eligiblePartners);
    let tiers = tierResolution.tiers;
    if (task.operationsCreated) {
      const selectedPreferredUids = new Set(task.operationsDispatchPreferredUids || []);
      const selectedOtherUids = new Set(task.operationsDispatchOtherUids || []);
      tiers = {
        ...tiers,
        area_rule: tiers.area_rule.filter((partner) => selectedPreferredUids.has(partner.uid)),
        all: tiers.all.filter((partner) => selectedOtherUids.has(partner.uid)),
      };
    }
    const { configuredStageByUid } = tierResolution;
    const notificationTiers = tiers;
    const rejectedUids = new Set(task.assignmentOffer.rejectedPartnerUids || []);
    const recipients = getAllBookNowOfferRecipients(notificationTiers).filter(
      (partner) => !rejectedUids.has(partner.uid),
    );
    if (!recipients.length) return false;

    const dispatchLogs = BookNowAutoAssignService.tagDispatchStages(
      task.dispatchLogs || [],
      tiers,
      configuredStageByUid,
    );
    const partnersWithConfirmedPush = new Set(
      dispatchLogs.flatMap((area) =>
        area.candidates
          .filter((candidate) => candidate.notifiedAt)
          .map((candidate) => candidate.partnerUid)
          .filter((uid): uid is string => Boolean(uid)),
      ),
    );
    const notificationRecipients = recipients.filter(
      (partner) => !partnersWithConfirmedPush.has(partner.uid),
    );
    const restored = await BookNowAutoAssignService.installOfferStage(
      taskId,
      { ...task, dispatchLogs } as ITask,
      'all',
      recipients,
      task.assignmentOffer.notifiedPartnerUids || [],
      task.assignmentOffer.rejectedPartnerUids || [],
      undefined,
      'closed',
      task.assignmentOffer.expiresAt ?? null,
      [],
      'closed',
      notificationRecipients,
      null,
      [],
    );
    if (restored) {
      logger.info('[BookNowAutoAssign] Restored timed-out offers for persistent all-partner dispatch', {
        taskId: String(taskId),
        recipientCount: recipients.length,
      });
    }
    return restored;
  }

  static async respondToOffer(
    taskIdValue: string,
    partnerUidValue: string,
    action: 'accept' | 'reject',
  ): Promise<void> {
    const taskId = String(taskIdValue || '').trim();
    const partnerUid = String(partnerUidValue || '').trim();
    if (!mongoose.Types.ObjectId.isValid(taskId) || !partnerUid) {
      throw new BadRequestError('A valid task and partner are required');
    }
    if (action === 'reject') {
      const now = new Date();
      const offerFilter = {
        _id: taskId,
        ...partnerOfferTaskMongoFilter(),
        status: 'open',
        'assignmentOffer.recipientUids': partnerUid,
      };
      const task = await Task.findOne(offerFilter).lean() as ITask | null;
      if (!task?.assignmentOffer) {
        throw new ForbiddenError('This work offer is no longer available to you');
      }
      if (!isBookNowOfferBeforeScheduledStart(task)) {
        await BookNowAutoAssignService.closeOffersAtScheduledStart(taskId);
        throw new ForbiddenError('This work offer is no longer available because the scheduled start time has passed');
      }
      const dispatchLogs = BookNowAutoAssignService.updateDispatchCandidateResponses(
        task.dispatchLogs || [],
        [partnerUid],
        'rejected',
        now,
      );
      const dispatchProgress = BookNowAutoAssignService.refreshDispatchProgressCounts(
        task.dispatchProgress,
        dispatchLogs,
      );
      const update = await Task.updateOne(
        offerFilter,
        {
          $set: {
            dispatchLogs,
            ...(dispatchProgress ? { dispatchProgress } : {}),
          },
          $pull: { 'assignmentOffer.recipientUids': partnerUid },
          $addToSet: { 'assignmentOffer.rejectedPartnerUids': partnerUid },
        },
      );
      if (update.matchedCount === 0) {
        throw new ForbiddenError('This work offer is no longer available to you');
      }
      return;
    }

    const task = await Task.findOne({
      _id: taskId,
      ...partnerOfferTaskMongoFilter(),
      status: 'open',
      'assignmentOffer.recipientUids': partnerUid,
    }).lean() as ITask | null;
    if (!task?.assignmentOffer) {
      throw new ForbiddenError('This work offer is no longer available to you');
    }
    if (!isBookNowOfferBeforeScheduledStart(task)) {
      await BookNowAutoAssignService.closeOffersAtScheduledStart(taskId);
      throw new ForbiddenError('This work offer is no longer available because the scheduled start time has passed');
    }
    const partner = await BookNowAutoAssignService.findPreferredPartnerForTask(
      task,
      partnerUid,
    );
    if (!partner) {
      await BookNowAutoAssignService.respondToOffer(taskId, partnerUid, 'reject');
      throw new ForbiddenError('You are no longer eligible for this work');
    }

    const now = new Date();
    const previousOffer = task.assignmentOffer;
    let dispatchLogs = task.dispatchLogs || await BookNowAutoAssignService.buildDispatchLog(task);
    dispatchLogs = BookNowAutoAssignService.updateDispatchCandidateResponses(
      dispatchLogs,
      [partnerUid],
      'accepted',
      now,
    );
    dispatchLogs = BookNowAutoAssignService.updateDispatchCandidateResponses(
      dispatchLogs,
      (previousOffer.recipientUids || []).filter((uid) => uid !== partnerUid),
      'closed',
      now,
    );
    const dispatchProgress = BookNowAutoAssignService.refreshDispatchProgressCounts(
      task.dispatchProgress,
      dispatchLogs,
    );
    if (dispatchProgress) {
      const acceptedStageIndex = OFFER_STAGES.indexOf(previousOffer.stage as OfferStage);
      dispatchProgress.currentStage = 'assigned';
      dispatchProgress.assignedPartnerName = partner.name;
      dispatchProgress.assignedPartnerUid = partnerUid;
      dispatchProgress.assignedAt = now;
      const escalationAlreadyDue =
        dispatchProgress.supportEscalation.status === 'pending' &&
        dispatchProgress.supportEscalation.dueAt.getTime() <= now.getTime();
      dispatchProgress.supportEscalation = {
        ...dispatchProgress.supportEscalation,
        status: escalationAlreadyDue
          ? 'escalated'
          : dispatchProgress.supportEscalation.status === 'escalated'
            ? 'escalated'
            : 'stopped',
        ...(escalationAlreadyDue
          ? { escalatedAt: now }
          : {}),
      };
      dispatchProgress.stages = dispatchProgress.stages.map((stageProgress) => {
        const stageIndex = OFFER_STAGES.indexOf(stageProgress.stage);
        const wasStarted = Boolean(stageProgress.startedAt || stageProgress.notifiedCount);
        const status =
          stageProgress.stage === previousOffer.stage
            ? 'completed'
            : stageIndex < acceptedStageIndex && wasStarted
              ? 'completed'
              : stageIndex > acceptedStageIndex
                ? 'skipped'
                : stageProgress.eligibleCount === 0
                  ? 'skipped'
                  : stageProgress.status;
        return {
          ...stageProgress,
          status,
          completedAt: status === 'completed' || status === 'skipped'
            ? stageProgress.completedAt || now
            : stageProgress.completedAt,
        };
      });
    }
    const partnerProfileId = new mongoose.Types.ObjectId(partner.profileId);
    const claimedTask = await Task.findOneAndUpdate(
      {
        _id: task._id,
        ...partnerOfferTaskMongoFilter(),
        status: 'open',
        assigneeUid: null,
        partnerUid: null,
        'assignmentOffer.recipientUids': partnerUid,
      },
      {
        $set: {
          assigneeId: partnerProfileId,
          assigneeUid: partnerUid,
          assigneeName: partner.name,
          assignedHelperName: partner.name,
          assignedToName: partner.name,
          partnerId: partnerProfileId,
          partnerUid,
          partnerAcceptedAt: now,
          assignedAt: now,
          status: 'assigned',
          assignmentStatus: 'assigned',
          confirmed: true,
          confirmedAt: now,
          confirmed_at: now,
          dispatchLogs,
          ...(dispatchProgress ? { dispatchProgress } : {}),
        },
        $push: {
          assignmentAttempts: {
            attempt: Array.isArray(task.assignmentAttempts)
              ? task.assignmentAttempts.length + 1
              : 1,
            partnerId: partnerProfileId,
            partnerUid,
            partnerName: partner.name,
            assignedAt: now,
            status: 'assigned',
          },
        },
        $unset: { assignmentOffer: '' },
      },
      { new: true },
    );
    if (!claimedTask) {
      throw new ForbiddenError('Another partner has already accepted this work');
    }

    let assignmentId: mongoose.Types.ObjectId | undefined;
    try {
      await Assignment.updateMany(
        { taskId: task._id, status: { $in: ['assigned', 'pending'] } },
        { $set: { status: 'cancelled' } },
      );
      const assignment = await Assignment.create({
        bookingOrderId: task.bookingOrderId || 'auto',
        bookingItemId:
          task.bookingItemId && mongoose.Types.ObjectId.isValid(task.bookingItemId)
            ? new mongoose.Types.ObjectId(task.bookingItemId)
            : task._id,
        taskId: task._id,
        helperUid: partner.uid,
        helperProfileId: partnerProfileId,
        assignmentMode: 'auto',
        status: 'assigned',
        assignedByUid: 'partner_offer',
        assignedAt: now,
      });
      assignmentId = assignment._id;
      await AssignmentLog.create({
        assignmentId: assignment._id,
        action: 'partner_accepted_book_now_offer',
        actorUid: partner.uid,
        metadata: {
          partnerUid: partner.uid,
          partnerProfileId: partner.profileId,
          offerStage: previousOffer.stage,
        },
      });
    } catch (error) {
      if (assignmentId) {
        await Assignment.updateOne(
          { _id: assignmentId },
          { $set: { status: 'cancelled' } },
        );
      }
      await Task.updateOne(
        { _id: task._id, status: 'assigned', assigneeUid: partnerUid },
        {
          $set: {
            status: 'open',
            assignmentStatus: 'pending',
            assignmentOffer: previousOffer,
            assigneeId: null,
            assigneeUid: null,
            assigneeName: null,
            assignedHelperName: null,
            assignedToName: null,
            partnerId: null,
            partnerUid: null,
            confirmed: false,
            confirmedAt: null,
            confirmed_at: null,
            dispatchLogs: task.dispatchLogs || [],
            ...(task.dispatchProgress ? { dispatchProgress: task.dispatchProgress } : {}),
          },
          $unset: { assignedAt: '', partnerAcceptedAt: '' },
        },
      );
      throw error;
    }

    void notifyBookNowAssignment({
      actorUid: 'system',
      taskId: String(task._id),
      taskTitle: String(task.title || 'your booking'),
      customerUid: String((task as any).requesterUid || '').trim() || undefined,
      customerProfileId: task.requesterId,
      helperUid: partner.uid,
      helperName: partner.name,
      notifyPartner: false,
      notifyCustomer: true,
      recipientRole: 'partner',
    }).catch((error: unknown) => {
      logger.warn('[BookNowAutoAssign] Customer assignment notification failed', {
        taskId: String(task._id),
        error: error instanceof Error ? error.message : String(error),
      });
    });

    await BookNowAutoAssignService.onPartnerAccepted(task, partner);
  }

  private static async onPartnerAccepted(
    task: ITask,
    partner: EligiblePartner,
  ): Promise<void> {
    const orderId = String(task.bookingOrderId || '').trim();
    if (!orderId) return;
    try {
      const order = await BookingOrder.findOne({ orderId });
      if (!order) return;
      if (order.paymentEscrowId) {
        const attached = await PaymentClient.attachPerformerToEscrow({
          escrowId: order.paymentEscrowId,
          performerUid: partner.uid,
        });
        if (!attached.success) {
          logger.warn('[BookNowAutoAssign] Escrow performer attach failed', {
            orderId,
            taskId: String(task._id),
            partnerUid: partner.uid,
            error: attached.error,
          });
        }
      }

      const items = await BookingItem.find({
        orderId,
        status: { $ne: 'cancelled' },
      })
        .select('taskId')
        .lean();
      const taskIds = items.map((item) => item.taskId).filter(Boolean);
      const orderTasks = taskIds.length
        ? await Task.find({ _id: { $in: taskIds } })
            .select('assigneeUid status')
            .lean()
        : [];
      if (
        orderTasks.length > 0 &&
        orderTasks.every((item) => Boolean(item.assigneeUid))
      ) {
        await BookingOrder.updateOne(
          { orderId, status: { $in: ['assigning', 'paid'] } },
          { $set: { status: 'assigned' } },
        );
      }
    } catch (error) {
      logger.error('[BookNowAutoAssign] Post-accept booking update failed', {
        orderId,
        taskId: String(task._id),
        partnerUid: partner.uid,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * Build comprehensive dispatch evaluation logs for a Book Now task.
   * Checks the job area + nearby areas (<= 5km), evaluating all candidates against
   * category matching, shift window overlap, leave/availability, distance, and assignment status.
   */
  static async buildDispatchLog(task: ITask, assignedPartnerUid?: string): Promise<IDispatchAreaLog[]> {
    const Profile = mongoose.connection.collection('profiles');
     const profiles = await Profile.find(
       {
         $or: [
           { 'partnerProfile.workAreas.0': { $exists: true } },
           { 'helperWorkAreas.0': { $exists: true } },
           { 'location.addressDetails.city': { $exists: true } },
           { 'location.city': { $exists: true } },
           { 'homeLocation.addressDetails.city': { $exists: true } },
           { 'homeLocation.city': { $exists: true } },
           { 'savedAddresses.city': { $exists: true } },
         ],
       },
       {
         projection: {
           _id: 1,
           uid: 1,
           name: 1,
           fullName: 1,
           gender: 1,
           isActive: 1,
           isAvailable: 1,
           helperWorkAreas: 1,
           homeLocation: 1,
           location: 1,
           savedAddresses: 1,
           'partnerProfile.categories': 1,
           'partnerProfile.skills': 1,
           'partnerProfile.workAreas': 1,
           'partnerProfile.status': 1,
           'partnerProfile.onLeave': 1,
           'partnerProfile.workShifts': 1,
           'partnerProfile.gender': 1,
         },
       },
     ).toArray();

    const taskCoords =
      Array.isArray(task.location?.coordinates) && task.location.coordinates.length === 2
        ? { lng: task.location.coordinates[0], lat: task.location.coordinates[1] }
        : null;

    const postedArea =
      task.location?.taskArea ||
      (task.location as any)?.locality ||
      task.location?.city ||
      'Yapral';

    const taskTimeString = formatTaskTimeDisplay(task);
    const parentCategory = extractParentCategory(task);

    logger.debug('[BookNowAutoAssign] Dispatch evaluation', {
      taskId: String(task._id),
      parentCategory,
      postedArea,
    });

    const orderedWorkAreas = buildOrderedWorkAreasForDispatch(task);

    const assignedUid =
      assignedPartnerUid ||
      task.assigneeUid ||
      task.partnerUid ||
      (task.partnerId ? String(task.partnerId) : undefined);

    const isHourly = isHourlyTask(task);
    const preferredGender = resolvePreferredHelperGender(task);

    const dispatchAreaLogs: IDispatchAreaLog[] = [];

    // 2. Evaluate each area
    for (const wa of orderedWorkAreas) {
      const areaKey = normalizeArea(wa.area);
      const isJobArea = wa.distKm === 0.0;
      const candidates: IDispatchCandidateLog[] = [];

      // Find real matching profiles in DB
      for (const p of profiles) {
        const pp = (p.partnerProfile as any) || {};
        const categories = getPartnerCategoryValues(pp.categories, pp.skills);
        const workAreas = getPartnerWorkAreaValues(pp.workAreas, p.helperWorkAreas);

        const areaMatches = partnerMatchesWorkArea(workAreas, areaKey);
        const cityMatches = matchesTaskCityArea(wa.area, task) &&
          partnerLocationMatchesTaskCity(p as Record<string, unknown>, task);
        if (!areaMatches && !cityMatches) continue;

        const categoryMatches = partnerCategoryMatchesBookNowTask(categories, task);
        if (!categoryMatches) continue;

        const partnerName = (p.name || p.fullName || 'Partner') as string;
        const eligibilityReasons: string[] = [];
        if (p.isActive !== true) eligibilityReasons.push('partner is inactive');
        if (pp.status !== 'approved') eligibilityReasons.push('partner is not approved');
        if (p.isAvailable === false) eligibilityReasons.push('partner is unavailable');
        if (pp.onLeave === true) eligibilityReasons.push('partner is on leave');

        const workShifts: string[] = Array.isArray(pp.workShifts) ? pp.workShifts : [];
        const shiftLabel = formatShiftLabel(workShifts);
        const timingMatches = checkTimingMatch(workShifts, task);
        const partnerGender = readPartnerGender(p as Record<string, unknown>);
        const isGenderMismatch =
          isHourly &&
          preferredGender &&
          normalizePartnerGender(partnerGender) !== preferredGender;

        // Distance
        let distKm: number | null = null;
        const pCoords = (p.homeLocation as any)?.coordinates || (p.location as any)?.coordinates;
        if (taskCoords && Array.isArray(pCoords) && pCoords.length === 2 && pCoords[1] !== 0) {
          distKm = haversineKm(taskCoords.lat, taskCoords.lng, pCoords[1], pCoords[0]);
        } else {
          distKm = wa.distKm + 0.8;
        }

        const isThisAssigned = Boolean(assignedUid && (String(p.uid) === String(assignedUid) || String(p._id) === String(assignedUid)));

        if (eligibilityReasons.length > 0) {
          candidates.push({
            partnerId: String(p._id),
            partnerUid: String(p.uid),
            name: partnerName,
            status: 'ineligible',
            shiftTiming: shiftLabel,
            distanceKm: distKm,
            details: eligibilityReasons.join(', '),
            reasons: eligibilityReasons,
            gender: partnerGender,
            genderCheckResult: isHourly && preferredGender
              ? (normalizePartnerGender(partnerGender) === preferredGender ? 'passed' : 'failed')
              : null,
          });
        } else if (!timingMatches) {
          candidates.push({
            partnerId: String(p._id),
            partnerUid: String(p.uid),
            name: partnerName,
            status: 'ineligible',
            shiftTiming: shiftLabel,
            distanceKm: distKm,
            details: `shift ${shiftLabel}, no overlap with ${taskTimeString} job`,
            reasons: [`shift ${shiftLabel}, no overlap with ${taskTimeString} job`],
            gender: partnerGender,
            genderCheckResult: isHourly && preferredGender
              ? (normalizePartnerGender(partnerGender) === preferredGender ? 'passed' : 'failed')
              : null,
          });
        } else if (isGenderMismatch) {
          candidates.push({
            partnerId: String(p._id),
            partnerUid: String(p.uid),
            name: partnerName,
            status: 'ineligible',
            shiftTiming: shiftLabel,
            distanceKm: distKm,
            details: `gender preference is ${preferredGender}, partner is ${partnerGender || 'unspecified'}`,
            reasons: [`gender preference is ${preferredGender}`],
            gender: partnerGender,
            genderCheckResult: 'failed',
          });
        } else {
          // Eligible!
          const distStr = distKm != null ? `${distKm.toFixed(1)} km away` : 'nearby';
          if (isThisAssigned) {
            candidates.push({
              partnerId: String(p._id),
              partnerUid: String(p.uid),
              name: partnerName,
              status: 'assigned',
              shiftTiming: shiftLabel,
              distanceKm: distKm,
              details: `shift ${shiftLabel}, ${distStr} — assigned`,
              reasons: [],
              gender: partnerGender,
              genderCheckResult: isHourly && preferredGender ? 'passed' : null,
            });
          } else if (task.status === 'assigned' && !isThisAssigned) {
            candidates.push({
              partnerId: String(p._id),
              partnerUid: String(p.uid),
              name: partnerName,
              status: 'eligible',
              shiftTiming: shiftLabel,
              distanceKm: distKm,
              details: `shift ${shiftLabel}, ${distStr}`,
              reasons: [],
              gender: partnerGender,
              genderCheckResult: isHourly && preferredGender ? 'passed' : null,
            });
          } else {
            candidates.push({
              partnerId: String(p._id),
              partnerUid: String(p.uid),
              name: partnerName,
              status: 'eligible',
              shiftTiming: shiftLabel,
              distanceKm: distKm,
              details: `shift ${shiftLabel}, ${distStr}`,
              reasons: [],
              gender: partnerGender,
              genderCheckResult: isHourly && preferredGender ? 'passed' : null,
            });
          }
        }
      }

      const eligibleCount = candidates.filter((c) => c.status === 'eligible' || c.status === 'assigned' || c.status === 'notified').length;
      const notifiedCount = candidates.filter((c) => c.status === 'notified' || c.status === 'assigned' || c.status === 'timed_out').length;
      const assignedCount = candidates.filter((c) => c.status === 'assigned').length;
      const matchedCategoryCount = candidates.length;

      dispatchAreaLogs.push({
        area: wa.area,
        isJobArea,
        distanceKm: wa.distKm,
        matchedCategoryCount,
        eligibleCount,
        notifiedCount,
        assignedCount,
        acceptedCount: assignedCount,
        candidates,
      });
    }

    return dispatchAreaLogs;
  }

  /**
   * Find the best (nearest) eligible approved partner for a Book Now task.
   */
  static async findBestPartner(task: ITask): Promise<EligiblePartner | null> {
    const Profile = mongoose.connection.collection('profiles');
    const profiles = await Profile.find({
      isActive: true,
      'partnerProfile.status': 'approved',
    }).toArray();

    if (!profiles.length) return null;

    const taskCoords =
      Array.isArray(task.location?.coordinates) && task.location.coordinates.length === 2
        ? { lng: task.location.coordinates[0], lat: task.location.coordinates[1] }
        : null;

    if (isConsultationBookNowTask(task)) {
      return BookNowAutoAssignService.findBestPartnerForConsultation(task, profiles, taskCoords);
    }

    const isHourly = isHourlyTask(task);
    if (isHourly) {
      return BookNowAutoAssignService.findBestHourlyHelper(task, profiles, taskCoords);
    }
    const preferredGender = resolvePreferredHelperGender(task);
    const orderedWorkAreas = buildOrderedWorkAreasForDispatch(task);

    for (const wa of orderedWorkAreas) {
      const areaKey = normalizeArea(wa.area);
      const areaPartners: EligiblePartner[] = [];

      for (const p of profiles) {
        const pp = (p.partnerProfile as any) || {};
        if (pp.status !== 'approved') continue;

        const categories: string[] = Array.isArray(pp.categories) ? pp.categories : [];
        const workAreas: string[] =
          isHourly && Array.isArray(p.helperWorkAreas) && (!Array.isArray(pp.workAreas) || pp.workAreas.length === 0)
            ? (p.helperWorkAreas as string[])
            : Array.isArray(pp.workAreas)
            ? pp.workAreas
            : Array.isArray(p.helperWorkAreas)
            ? (p.helperWorkAreas as string[])
            : [];

        if (!categories.length || !workAreas.length) continue;

        if (!partnerCategoryMatchesBookNowTask(categories, task)) continue;

        if (!partnerMatchesWorkArea(workAreas, areaKey)) continue;

        const workShifts: string[] = Array.isArray(pp.workShifts) ? pp.workShifts : [];
        if (!checkTimingMatch(workShifts, task)) continue;

        const partnerGender = readPartnerGender(p as Record<string, unknown>);

        // STRICT GENDER MATCH FOR HOURLY WORKS:
        if (isHourly && preferredGender) {
          if (normalizePartnerGender(partnerGender) !== preferredGender) {
            continue;
          }
        }

        const distKm = resolvePartnerDistanceKm(taskCoords, p as Record<string, unknown>);

        areaPartners.push({
          uid: String(p.uid),
          profileId: String(p._id),
          name: (p.name || p.fullName || 'Partner') as string,
          distKm,
          workArea: wa.area,
          workAreaDistKm: wa.distKm,
          gender: partnerGender,
        });
      }

      if (areaPartners.length === 0) continue;

      if (isHourly && preferredGender) {
        return sortPartnersByDistance(areaPartners)[0];
      }

      return sortPartnersByPreferenceThenDistance(
        areaPartners,
        preferredGender,
      )[0];
    }

    return null;
  }

  /** Hourly Helper: exact named-area match only (no nearby-area expansion). */
  private static findBestHourlyHelper(
    task: ITask,
    profiles: Record<string, unknown>[],
    taskCoords: { lng: number; lat: number } | null,
  ): EligiblePartner | null {
    const location = (task.location || {}) as Record<string, unknown>;
    const candidates = buildHourlyServiceAreaCandidates({
      area: location.taskArea as string | undefined,
      city: location.city as string | undefined,
      state: location.state as string | undefined,
      address: location.address as string | undefined,
    });
    const preferredGender = resolvePreferredHelperGender(task);
    const eligible: EligiblePartner[] = [];

    for (const p of profiles) {
      const matchedArea = matchEligibleHourlyHelperArea(p, candidates);
      if (!matchedArea) continue;

      const pp = (p.partnerProfile as Record<string, unknown>) || {};
      const workShifts: string[] = Array.isArray(pp.workShifts) ? (pp.workShifts as string[]) : [];
      if (!checkTimingMatch(workShifts, task)) continue;

      const partnerGender = readPartnerGender(p);
      if (preferredGender && normalizePartnerGender(partnerGender) !== preferredGender) continue;

      eligible.push({
        uid: String(p.uid),
        profileId: String(p._id),
        name: String(p.name || p.fullName || 'Partner'),
        distKm: resolvePartnerDistanceKm(taskCoords, p),
        workArea: matchedArea,
        workAreaDistKm: 0,
        gender: partnerGender,
      });
    }

    if (!eligible.length) return null;
    if (preferredGender) {
      return sortPartnersByDistance(eligible)[0];
    }
    return sortPartnersByPreferenceThenDistance(eligible, preferredGender)[0];
  }

  private static findBestPartnerForConsultation(
    task: ITask,
    profiles: Record<string, unknown>[],
    taskCoords: { lng: number; lat: number } | null,
  ): EligiblePartner | null {
    const postedArea =
      task.location?.taskArea ||
      (task.location as any)?.locality ||
      task.location?.city ||
      'Consultation area';
    const eligible: EligiblePartner[] = [];
    const isHourly = isHourlyTask(task);
    const preferredGender = resolvePreferredHelperGender(task);

    for (const p of profiles) {
      const pp = (p.partnerProfile as Record<string, unknown>) || {};
      if (pp.status !== 'approved') continue;

      const categories: unknown[] = Array.isArray(pp.categories) ? pp.categories : [];
      if (!categories.length) continue;
      if (!partnerCategoryMatchesBookNowTask(categories, task)) continue;

      const workShifts: unknown[] = Array.isArray(pp.workShifts) ? pp.workShifts : [];
      if (!checkTimingMatch(workShifts as string[], task)) continue;

      const partnerGender = readPartnerGender(p);
      if (isHourly && preferredGender) {
        if (normalizePartnerGender(partnerGender) !== preferredGender) {
          continue;
        }
      }

      eligible.push({
        uid: String(p.uid),
        profileId: String(p._id),
        name: String(p.name || p.fullName || 'Partner'),
        distKm: resolvePartnerDistanceKm(taskCoords, p),
        workArea: postedArea,
        workAreaDistKm: 0,
        gender: partnerGender,
      });
    }

    if (!eligible.length) return null;
    if (isHourly && preferredGender) {
      return sortPartnersByDistance(eligible)[0];
    }
    return sortPartnersByPreferenceThenDistance(
      eligible,
      preferredGender,
    )[0];
  }

  private static async findPreferredPartnerForTask(
    task: ITask,
    partnerUid: string,
  ): Promise<EligiblePartner | null> {
    const uid = String(partnerUid || '').trim();
    if (!uid) return null;

    const Profile = mongoose.connection.collection('profiles');
    const profile = await Profile.findOne({ uid, isActive: true });
    if (!profile) return null;

    if (!isEligiblePartnerForBookNowTask(profile, task)) return null;

    const partnerGender = readPartnerGender(profile as Record<string, unknown>);

    const postedArea =
      task.location?.taskArea ||
      (task.location as any)?.locality ||
      task.location?.city ||
      'Preferred partner';

    return {
      uid,
      profileId: String(profile._id),
      name: (profile.name || profile.fullName || 'Partner') as string,
      distKm: null,
      workArea: postedArea,
      workAreaDistKm: 0,
      gender: partnerGender,
    };
  }

  private static async syncExistingAssignee(
    task: ITask,
    partnerUid: string,
  ): Promise<AutoAssignResult | null> {
    const uid = String(partnerUid || '').trim();
    if (!uid) return null;

    const preferred = await BookNowAutoAssignService.findPreferredPartnerForTask(task, uid);
    if (!preferred) return null;

    const dispatchLogs = await BookNowAutoAssignService.buildDispatchLog(task, preferred.uid);
    await BookNowAutoAssignService.persistPartnerAssignment(task, preferred, dispatchLogs, {
      notifyPartner: false,
    });

    return { assigned: true, partner: preferred, dispatchLogs };
  }

  private static async persistPartnerAssignment(
    task: ITask,
    partner: EligiblePartner,
    dispatchLogs: IDispatchAreaLog[],
    options?: { notifyPartner?: boolean },
  ): Promise<void> {
    const taskId = String(task._id);
    const partnerProfileObjId = new mongoose.Types.ObjectId(partner.profileId);

    await Assignment.updateMany(
      { taskId: task._id, status: { $in: ['assigned', 'pending'] } },
      { $set: { status: 'cancelled' } },
    );

    const bookingOrderId = (task as any).bookingOrderId;
    const bookingItemId = (task as any).bookingItemId;

    const assignment = await Assignment.create({
      bookingOrderId: bookingOrderId || 'auto',
      bookingItemId: bookingItemId
        ? new mongoose.Types.ObjectId(bookingItemId)
        : task._id,
      taskId: task._id,
      helperUid: partner.uid,
      helperProfileId: partnerProfileObjId,
      assignmentMode: 'auto',
      status: 'assigned',
      assignedByUid: 'system',
      assignedAt: new Date(),
    });

    await AssignmentLog.create({
      assignmentId: assignment._id,
      action: 'auto_partner_assign_book_now',
      actorUid: 'system',
      metadata: {
        partnerUid: partner.uid,
        partnerProfileId: partner.profileId,
        workArea: partner.workArea,
        workAreaDistKm: partner.workAreaDistKm,
        partnerDistKm: partner.distKm,
      },
    });

    await Task.findByIdAndUpdate(
      task._id,
      {
        $set: {
          assigneeId: partnerProfileObjId,
          assigneeUid: partner.uid,
          assigneeName: partner.name,
          assignedHelperName: partner.name,
          assignedToName: partner.name,
          partnerId: partnerProfileObjId,
          partnerUid: partner.uid,
          partnerAcceptedAt: new Date(),
          assignedAt: new Date(),
          status: 'assigned',
          assignmentStatus: 'assigned',
          dispatchLogs,
        },
        $push: {
          assignmentAttempts: {
            attempt: Array.isArray(task.assignmentAttempts)
              ? task.assignmentAttempts.length + 1
              : 1,
            partnerId: partnerProfileObjId,
            partnerUid: partner.uid,
            partnerName: partner.name,
            assignedAt: new Date(),
            status: 'assigned',
          },
        },
        $unset: { assignmentOffer: '' },
      },
      { new: true },
    );

    void notifyBookNowAssignment({
      actorUid: 'system',
      taskId,
      taskTitle: String(task.title || 'your booking'),
      customerUid: String((task as any).requesterUid || '').trim() || undefined,
      customerProfileId: task.requesterId,
      helperUid: partner.uid,
      helperName: partner.name,
      notifyPartner: false,
      notifyCustomer: true,
      recipientRole: 'partner',
    }).catch((err: any) => {
      logger.warn('[BookNowAutoAssign] Failed to send customer assignment notification', {
        taskId,
        customerUid: (task as any).requesterUid,
        helperUid: partner.uid,
        error: err?.message,
      });
    });

    if (options?.notifyPartner === false) return;

    try {
      const categoryLabel = (task as any).categoryLabel || task.category || 'service';
      const taskAmount =
        typeof task.budget === 'object' && task.budget?.amount ? task.budget.amount : 0;
      const taskLocation = task.location as any;
      const locationAddress = taskLocation?.address || '';
      const locationCity = taskLocation?.city || taskLocation?.taskArea || '';

      await NotificationClient.send({
        eventKey: 'BOOK_NOW_PARTNER_ASSIGNED',
        category: 'taskUpdates',
        recipients: [partner.uid],
        entity: { type: 'task', id: taskId },
        title: 'New partner work assigned',
        body: `${task.title || categoryLabel} - Tap to view details`,
        data: {
          taskId,
          title: task.title,
          category: task.category,
          categoryLabel,
          bookingSource: task.bookingSource || 'marketplace',
          eventKey: 'BOOK_NOW_PARTNER_ASSIGNED',
          action: 'assigned',
          recipientRole: 'partner',
          budgetAmount: taskAmount,
          amount: taskAmount,
          address: locationAddress,
          locationAddress,
          city: locationCity,
          taskArea: locationCity,
          scheduledTimeStart: task.scheduledTimeStart || task.timeSlot || '',
          scheduledDate: task.scheduledDate || '',
          distance: partner.distKm != null ? Number(partner.distKm.toFixed(1)) : undefined,
          partnerName: partner.name,
          workArea: partner.workArea,
        },
      });
    } catch (notifErr) {
      logger.warn(
        `[BookNowAutoAssign] ⚠️ Failed to send ring notification for task ${taskId}:`,
        notifErr,
      );
    }
  }

  /**
   * Auto-assign the Book Now task to the best matching partner.
   * Generates and stores dispatch evaluation logs on the task document.
   */
  static async forceAssignPartner(
    task: ITask,
    partnerUid: string,
  ): Promise<AutoAssignResult> {
    const uid = String(partnerUid || '').trim();
    if (!uid) {
      return { assigned: false, reason: 'Partner uid is required' };
    }

    const preferred = await BookNowAutoAssignService.findPreferredPartnerForTask(task, uid);
    if (!preferred) {
      return {
        assigned: false,
        reason: 'Preferred partner is not approved or does not match task category',
      };
    }

    const dispatchLogs = await BookNowAutoAssignService.buildDispatchLog(task, preferred.uid);
    await BookNowAutoAssignService.persistPartnerAssignment(task, preferred, dispatchLogs);
    return { assigned: true, partner: preferred, dispatchLogs };
  }

  static async getTaskPostedExcludedPhones(): Promise<string[]> {
    const settings = await mongoose.connection
      .collection('taskpostedemailsettings')
      .findOne(
        { key: 'task_posted_email' },
        { projection: { excludedPhones: 1 } },
      );
    return Array.isArray(settings?.excludedPhones)
      ? (settings.excludedPhones as string[])
      : [];
  }

  static async isExcludedCustomer(
    task: ITask,
    excludedPhones?: string[],
  ): Promise<boolean> {
    if (
      (task as any).isTeamPosted === true ||
      (task as any).postedBy === 'team'
    ) {
      return true;
    }
    const phoneExclusions =
      excludedPhones || (await BookNowAutoAssignService.getTaskPostedExcludedPhones());
    if (!phoneExclusions.length) return false;

    const requesterUid = String((task as any).requesterUid || '').trim();
    const requesterId = String((task as any).requesterId || (task as any).CustomerId || '').trim();
    const Profile = mongoose.connection.collection('profiles');
    const profileQuery: Record<string, unknown>[] = [];
    if (requesterUid) profileQuery.push({ uid: requesterUid });
    if (requesterId) profileQuery.push({ uid: requesterId });
    if (requesterId && mongoose.Types.ObjectId.isValid(requesterId)) {
      profileQuery.push({ _id: new mongoose.Types.ObjectId(requesterId) });
    }
    const profile = profileQuery.length ? await Profile.findOne({ $or: profileQuery }) : null;
    const phone =
      (task as any).requesterPhone ||
      (task as any).customerPhone ||
      (task as any).customer?.phone ||
      (profile as any)?.phone ||
      (profile as any)?.phoneNumber ||
      (profile as any)?.mobile;
    return phoneMatchesExcluded(phone, phoneExclusions);
  }

  private static async findConfiguredPreferredPartner(task: ITask, rotationAttempt = 0): Promise<EligiblePartner | null> {
    const rules = await AssignmentManagementRules.findOne({ key: 'assignment_management' }).lean();
    const hourly = isHourlyTask(task);
    const globalPreferredPartners = hourly ? (rules?.preferredPartners || []) : [];
    let preferredPartnerCursor = Number(rules?.preferredPartnerCursor || 0);

    const taskArea = normalizeArea(String(
      task.location?.taskArea || (task.location as any)?.locality || task.location?.city || '',
    ));
    const areaRule = (rules?.areaRules || []).find((rule) => {
      const ruleArea = normalizeArea(rule.area);
      const appliesToWorkType = rule.workTypes.includes('all') ||
        (hourly && rule.workTypes.includes('hourly')) ||
        (!hourly && rule.workTypes.includes('book_now'));
      return rule.active !== false && appliesToWorkType && !!taskArea && (ruleArea === taskArea || ruleArea.includes(taskArea) || taskArea.includes(ruleArea));
    });
    const rotatedPreferredPartners = globalPreferredPartners.length > 0
      ? [
        ...globalPreferredPartners.slice(preferredPartnerCursor % globalPreferredPartners.length),
        ...globalPreferredPartners.slice(0, preferredPartnerCursor % globalPreferredPartners.length),
      ]
      : [];
    const orderedPartners = [
      ...(areaRule?.preferredPartners || []),
      ...rotatedPreferredPartners,
    ].filter((partner, index, partners) => partner.active !== false && partners.findIndex((item) => item.uid === partner.uid) === index);

    for (const partner of orderedPartners) {
      const eligible = await BookNowAutoAssignService.findPreferredPartnerForTask(task, partner.uid);
      if (!eligible) continue;

      const selectedGlobalIndex = rotatedPreferredPartners.findIndex((item) => item.uid === partner.uid);
      if (hourly && selectedGlobalIndex >= 0) {
        const nextCursor = (preferredPartnerCursor + selectedGlobalIndex + 1) % globalPreferredPartners.length;
        const cursorFilter = rules?.preferredPartnerCursor == null
          ? { key: 'assignment_management', $or: [{ preferredPartnerCursor: { $exists: false } }, { preferredPartnerCursor: 0 }] }
          : { key: 'assignment_management', preferredPartnerCursor };
        const cursorUpdate = await AssignmentManagementRules.updateOne(
          cursorFilter,
          { $set: { preferredPartnerCursor: nextCursor } },
        );
        if (cursorUpdate.matchedCount === 0 && rotationAttempt < 3) {
          return BookNowAutoAssignService.findConfiguredPreferredPartner(task, rotationAttempt + 1);
        }
      }

      return eligible;
    }
    return null;
  }

  static async autoAssign(task: ITask, options?: AutoAssignOptions): Promise<AutoAssignResult> {
    const taskId = String(task._id);

    try {
      if (isPartnerOfferTask(task)) {
        return BookNowAutoAssignService.dispatchBookNowOffers(
          task,
          String(options?.preferredPartnerUid || '').trim() || undefined,
        );
      }

      if (await BookNowAutoAssignService.isExcludedCustomer(task)) {
        logger.info('[BookNowAutoAssign] Customer is excluded from automatic assignment', { taskId });
        return { assigned: false, reason: 'Customer phone is excluded from automatic assignment' };
      }

      const devPreferredUid = await resolvePaintingConsultationPreferredPartnerUid(task);
      const existingUid = String(task.assigneeUid || task.partnerUid || '').trim();

      if (devPreferredUid && existingUid && existingUid !== devPreferredUid) {
        logger.info('[BookNowAutoAssign] Dev painting consultation override — reassigning partner', {
          taskId,
          fromUid: existingUid,
          toUid: devPreferredUid,
        });
        return BookNowAutoAssignService.forceAssignPartner(task, devPreferredUid);
      }

      if (existingUid) {
        const synced = await BookNowAutoAssignService.syncExistingAssignee(task, existingUid);
        if (synced?.assigned) {
          return synced;
        }
      }

      const preferredUid =
        String(options?.preferredPartnerUid || '').trim() || devPreferredUid || '';
      let best = preferredUid
        ? await BookNowAutoAssignService.findPreferredPartnerForTask(task, preferredUid)
        : null;
      if (!best) {
        best = await BookNowAutoAssignService.findConfiguredPreferredPartner(task);
      }
      if (!best) {
        best = await BookNowAutoAssignService.findBestPartner(task);
      }
      const dispatchLogs = await BookNowAutoAssignService.buildDispatchLog(task, best?.uid);

      if (!best) {
        const postedArea = task.location?.taskArea || (task.location as any)?.locality || task.location?.city || 'N/A';
        const timeInfo = task.scheduledTimeStart || task.timeSlot || 'Flexible';
        const catInfo = (task as any).categoryLabel || task.category || 'N/A';

        // Update task with dispatch logs even when unassigned
        await Task.findByIdAndUpdate(task._id, {
          $set: { dispatchLogs },
        });

        logger.info(`================================================================================`);
        logger.info(`📢 [BookNowWorkPosted] BOOK NOW WORK POSTED!`);
        logger.info(`   Task ID           : ${taskId}`);
        logger.info(`   Task Title        : "${task.title}"`);
        logger.info(`   Category          : ${catInfo}`);
        logger.info(`   Work Posted Area  : ${postedArea}`);
        logger.info(`   Work Scheduled    : ${timeInfo}`);
        logger.info(`--------------------------------------------------------------------------------`);
        const isHourly = isHourlyTask(task);
        const preferredGender = resolvePreferredHelperGender(task);
        const reason =
          isHourly && preferredGender
            ? `No eligible approved ${preferredGender} partner found within 5km work areas`
            : 'No eligible approved partner found within 5km work areas';

        return { assigned: false, reason, dispatchLogs };
      }

      await BookNowAutoAssignService.persistPartnerAssignment(task, best, dispatchLogs, {
        notifyPartner: options?.notifyPartner,
      });

      const distStr = best.distKm !== null ? `${best.distKm.toFixed(2)} km` : 'Location Not Set';
      const postedArea = task.location?.taskArea || (task.location as any)?.locality || task.location?.city || 'N/A';
      const timeInfo = task.scheduledTimeStart || task.timeSlot || 'Flexible';
      const catInfo = (task as any).categoryLabel || task.category || 'N/A';

      logger.info(`================================================================================`);
      logger.info(`📢 [BookNowWorkPosted] BOOK NOW WORK POSTED!`);
      logger.info(`   Task ID           : ${taskId}`);
      logger.info(`   Task Title        : "${task.title}"`);
      logger.info(`   Category          : ${catInfo}`);
      logger.info(`   Work Posted Area  : ${postedArea}`);
      logger.info(`   Work Scheduled    : ${timeInfo}`);
      logger.info(`--------------------------------------------------------------------------------`);
      logger.info(`✅ PARTNER FOUND AND AUTO-ASSIGNED:`);
      logger.info(`   Partner Name      : ${best.name}`);
      logger.info(`   Partner UID       : ${best.uid}`);
      logger.info(`   Partner Profile ID: ${best.profileId}`);
      logger.info(`   Assigned Work Area: "${best.workArea}" (${best.workAreaDistKm.toFixed(2)} km from task location)`);
      logger.info(`   Partner Distance  : ${distStr}`);
      logger.info(`================================================================================`);

      return { assigned: true, partner: best, dispatchLogs };
    } catch (err) {
      logger.error(`[BookNowAutoAssign] ❌ Error during auto-assignment for task ${taskId}:`, err);
      return { assigned: false, reason: err instanceof Error ? err.message : 'Unknown error' };
    }
  }
}
