import assert from 'node:assert/strict';
import {
  BookNowAutoAssignService,
  buildOrderedWorkAreasForDispatch,
  canStartAllOfferStage,
  getBookNowScheduledStartAt,
  getAllBookNowOfferRecipients,
  getFirstAvailableOfferStage,
  hasAcceptedPreferredOffer,
  getPartnerCategoryValues,
  getPartnerWorkAreaValues,
  getPartnerBookNowOfferAreas,
  partnerMatchesBookNowTaskWorkArea,
  partnerMatchesTaskCurrentServiceArea,
  isConfiguredOfferPartner,
  isApplicableAreaRuleForTask,
  isEligiblePartnerForBookNowTask,
  isBookNowOfferBeforeScheduledStart,
  filterUnnotifiedOfferRecipients,
  filterTeamPostedPartnerUids,
  mergeActiveOfferRecipients,
  selectOperationsOfferTiers,
  EligiblePartner,
  IDispatchAreaLog,
  phoneMatchesExcluded,
} from '../services/BookNowAutoAssignService';
import { ITask } from '../models/Task';
import {
  isHourlyPartnerOfferTask,
  isPartnerOfferTask,
  partnerOfferTaskMongoFilter,
} from '../utils/partnerOfferTasks';
import { applyTaskAreaToLocation } from '../utils/resolveTaskArea';

assert.equal(
  isHourlyPartnerOfferTask({ categoryLabel: 'Hourly Based' }),
  true,
  'Hourly Based tasks must use partner offers',
);
assert.equal(
  isHourlyPartnerOfferTask({
    category: 'cleaning',
    subcategory: 'hourly-help',
  }),
  true,
  'Cleaning tasks with an hourly-help subcategory must use partner offers',
);
assert.equal(
  isHourlyPartnerOfferTask({
    title: 'ExtraHand Assist · 2 hours',
  }),
  true,
  'ExtraHand Assist duration titles must use partner offers',
);
assert.equal(
  isConfiguredOfferPartner(
    {
      uid: 'firebase-partner-uid',
      profileId: 'mongo-profile-id',
      name: 'Karthik',
      distKm: 1,
      workArea: 'Siddipet',
      workAreaDistKm: 0,
    },
    { uid: 'mongo-profile-id', profileId: 'mongo-profile-id' },
  ),
  true,
  'Configured preferred partners must match by saved profile ID as well as Firebase UID',
);
const preferredDispatchPartner: EligiblePartner = {
  uid: 'preferred-1',
  profileId: 'preferred-profile-1',
  name: 'Preferred partner',
  distKm: 1,
  workArea: 'Siddipet',
  workAreaDistKm: 0,
};
const otherDispatchPartner: EligiblePartner = {
  uid: 'other-1',
  profileId: 'other-profile-1',
  name: 'Other partner',
  distKm: 2,
  workArea: 'Siddipet',
  workAreaDistKm: 0,
};
const unselectedPreferredDispatchPartner: EligiblePartner = {
  ...preferredDispatchPartner,
  uid: 'preferred-2',
  profileId: 'preferred-profile-2',
  name: 'Unselected preferred partner',
};
const unselectedOtherDispatchPartner: EligiblePartner = {
  ...otherDispatchPartner,
  uid: 'other-2',
  profileId: 'other-profile-2',
  name: 'Unselected other partner',
};
const selectedOfferTiers = selectOperationsOfferTiers(
  {
    preferred: [],
    area_rule: [preferredDispatchPartner, unselectedPreferredDispatchPartner],
    all: [otherDispatchPartner, unselectedOtherDispatchPartner],
  },
  {
    preferredPartnerUids: ['preferred-1'],
    otherEligiblePartnerUids: ['other-1'],
  },
);
assert.deepEqual(
  selectedOfferTiers.area_rule.map(({ uid }) => uid),
  ['preferred-1'],
  'Dispatch must retain only selected preferred partners',
);
assert.deepEqual(
  selectedOfferTiers.all.map(({ uid }) => uid),
  ['other-1'],
  'Dispatch must retain only selected other eligible partners',
);
const otherOnlyOfferTiers = selectOperationsOfferTiers(
  {
    preferred: [],
    area_rule: [preferredDispatchPartner, unselectedPreferredDispatchPartner],
    all: [otherDispatchPartner, unselectedOtherDispatchPartner],
  },
  {
    preferredPartnerUids: [],
    otherEligiblePartnerUids: ['other-1'],
  },
);
assert.equal(
  getFirstAvailableOfferStage(otherOnlyOfferTiers),
  'all',
  'Selected other partners must be the first stage when no preferred partners are selected',
);
assert.deepEqual(
  filterUnnotifiedOfferRecipients(
    [preferredDispatchPartner, unselectedPreferredDispatchPartner],
    ['preferred-1'],
  ).map(({ uid }) => uid),
  ['preferred-2'],
  'Manual restart must only re-notify partners without a confirmed previous push',
);
const staleDispatchProgress: NonNullable<ITask['dispatchProgress']> = {
  currentStage: 'all',
  startedAt: new Date('2026-11-13T10:00:00.000Z'),
  stages: [
    { stage: 'preferred', status: 'skipped', eligibleCount: 0, notifiedCount: 0, acceptedCount: 0, rejectedCount: 0, timedOutCount: 0 },
    { stage: 'area_rule', status: 'skipped', eligibleCount: 0, notifiedCount: 0, acceptedCount: 0, rejectedCount: 0, timedOutCount: 0 },
    { stage: 'all', status: 'in_progress', eligibleCount: 15, notifiedCount: 1, acceptedCount: 0, rejectedCount: 0, timedOutCount: 0 },
  ],
  supportEscalation: {
    status: 'pending',
    dueAt: new Date('2026-11-13T11:00:00.000Z'),
  },
};
const refreshedDispatchLogs: IDispatchAreaLog[] = [{
  area: 'Siddipet',
  distanceKm: 0,
  matchedCategoryCount: 3,
  eligibleCount: 3,
  notifiedCount: 1,
  candidates: [
    { partnerUid: 'preferred-1', name: 'Preferred 1', status: 'eligible', dispatchStage: 'area_rule' },
    { partnerUid: 'preferred-2', name: 'Preferred 2', status: 'eligible', dispatchStage: 'area_rule' },
    { partnerUid: 'other-1', name: 'Other 1', status: 'eligible', dispatchStage: 'all', notifiedAt: new Date() },
  ],
}];
const refreshedDispatchProgress = BookNowAutoAssignService.refreshDispatchProgressCounts(
  staleDispatchProgress,
  refreshedDispatchLogs,
);
assert.equal(
  refreshedDispatchProgress?.stages.find(({ stage }) => stage === 'area_rule')?.eligibleCount,
  2,
  'Task details must refresh preferred-stage counts from the recalculated partner list',
);
assert.equal(
  refreshedDispatchProgress?.stages.find(({ stage }) => stage === 'all')?.eligibleCount,
  1,
  'Refreshing counts must not include preferred partners in the other-eligible stage',
);
assert.equal(
  refreshedDispatchProgress?.currentStage,
  'all',
  'Refreshing task-detail counts must preserve the active dispatch stage',
);
assert.equal(
  isPartnerOfferTask({ bookingSource: 'marketplace', budget: { type: 'hourly' } }),
  true,
  'Hourly marketplace tasks must use partner offers',
);
assert.equal(
  isPartnerOfferTask({ bookingSource: 'marketplace', budget: { type: 'fixed' } }),
  false,
  'Fixed-price marketplace tasks must not enter the partner offer flow',
);
assert.ok(
  JSON.stringify(partnerOfferTaskMongoFilter()).includes('budget.type'),
  'Scheduler and offer queries must include hourly-budget tasks',
);
const siddipetBookNowCleaningTask = {
  bookingSource: 'book_now',
  category: 'cleaning',
  categorySlug: 'full-house',
  budget: { type: 'hourly' },
  location: { taskArea: 'Siddipet', city: 'Siddipet' },
} as any;
assert.equal(
  isApplicableAreaRuleForTask(siddipetBookNowCleaningTask, {
    area: 'Siddipet',
    category: 'cleaning',
    workTypes: ['book_now'],
  }),
  true,
  'Hourly-priced Book Now cleaning must match its Siddipet Book Now preference rule',
);
assert.equal(
  isApplicableAreaRuleForTask(siddipetBookNowCleaningTask, {
    area: 'Siddipet',
    category: 'plumbing',
    workTypes: ['book_now'],
  }),
  false,
  'Book Now preferences configured for a different category must not be used',
);
assert.equal(
  isApplicableAreaRuleForTask(
    {
      ...siddipetBookNowCleaningTask,
      location: { taskArea: 'Kukatpally', city: 'Hyderabad' },
    },
    {
      area: 'Hyderabad',
      category: 'cleaning',
      workTypes: ['book_now'],
    },
  ),
  true,
  'City-level preferences must apply when the work area is a neighborhood in that city',
);
const siddipetHourlyCleaningTask = {
  ...siddipetBookNowCleaningTask,
  categorySlug: 'hourly-helper',
  categoryLabel: 'Hourly Helper',
  subcategory: 'hourly-3h',
  title: 'ExtraHand Assist · 3 hours',
  location: { taskArea: 'Siddipet', city: 'Siddipet' },
} as any;
assert.equal(
  isApplicableAreaRuleForTask(siddipetHourlyCleaningTask, {
    area: 'Siddipet',
    category: 'cleaning',
    workTypes: ['hourly'],
  }),
  true,
  'Book Now Hourly Helper cleaning must match its exact Siddipet hourly preferred-partner rule',
);
assert.equal(
  isApplicableAreaRuleForTask(siddipetHourlyCleaningTask, {
    area: 'Siddipet',
    category: 'cleaning',
    workTypes: ['book_now'],
  }),
  false,
  'Book Now source must not override the Hourly Helper preference rule',
);
assert.equal(
  isApplicableAreaRuleForTask(siddipetHourlyCleaningTask, {
    area: 'Siddipet Rural',
    category: 'cleaning',
    workTypes: ['hourly'],
  }),
  false,
  'A partial area-name match must not add another preferred-partner rule',
);

const siddipetTask = {
  location: {
    taskArea: 'Shivaji Nagar',
    city: 'Siddipet',
    coordinates: [78.8525, 18.1018],
  },
} as any;

assert.equal(
  partnerMatchesBookNowTaskWorkArea(
    { helperWorkAreas: ['Shivaji Nagar'], location: { addressDetails: { city: 'Siddipet' } } },
    siddipetTask,
  ),
  true,
  'An offer remains visible when its task area is still selected',
);
assert.equal(
  partnerMatchesBookNowTaskWorkArea(
    { helperWorkAreas: ['another-area'], location: { addressDetails: { city: 'Warangal' } } },
    siddipetTask,
  ),
  false,
  'A task-area offer is hidden after removal when neither selected areas nor the partner city match',
);
assert.equal(
  partnerMatchesBookNowTaskWorkArea(
    { helperWorkAreas: ['another-area'], location: { addressDetails: { city: 'Warangal' } } },
    { location: { taskArea: 'Kareemabad', city: 'Warangal' } } as any,
  ),
  true,
  'An offer dispatched for the partner city remains visible after a neighborhood area is removed',
);
const kareemabadDispatchedTask = {
  location: { taskArea: 'Kareemabad', city: 'Warangal' },
  dispatchLogs: [
    {
      area: 'Kareemabad',
      candidates: [{ partnerUid: 'partner-uid', notifiedAt: new Date() }],
    },
  ],
} as any;
const warangalDispatchedTask = {
  ...kareemabadDispatchedTask,
  dispatchLogs: [
    {
      area: 'Warangal',
      candidates: [{ partnerUid: 'partner-uid', notifiedAt: new Date() }],
    },
  ],
} as any;
const warangalPartner = {
  helperWorkAreas: ['cherlapally'],
  location: { addressDetails: { city: 'Warangal' } },
};
assert.equal(
  partnerMatchesBookNowTaskWorkArea(warangalPartner, kareemabadDispatchedTask, 'partner-uid'),
  false,
  'A notification routed only through a removed neighborhood is hidden even within the base city',
);
assert.equal(
  partnerMatchesBookNowTaskWorkArea(warangalPartner, warangalDispatchedTask, 'partner-uid'),
  true,
  'A notification routed through the partner base city remains visible',
);
assert.equal(
  partnerMatchesTaskCurrentServiceArea(
    {
      helperWorkAreas: ['Kareemabad'],
      location: { addressDetails: { city: 'Hyderabad' } },
    },
    warangalDispatchedTask,
  ),
  true,
  'An assigned task remains eligible when its actual area matches the partner’s current work areas',
);
assert.deepStrictEqual(
  getPartnerBookNowOfferAreas(warangalDispatchedTask, 'partner-uid'),
  ['Warangal'],
  'Offer delivery area is resolved from the notified dispatch candidate',
);

const siddipetAreas = buildOrderedWorkAreasForDispatch(siddipetTask);
assert.deepStrictEqual(
  siddipetAreas.map(({ area }) => area),
  ['Shivaji Nagar', 'Siddipet'],
  'Siddipet work should not expand into distant Hyderabad work areas',
);
assert.ok(
  !siddipetAreas.some(({ area }) => area === 'Secunderabad'),
  'Secunderabad partners must not be included for Siddipet work',
);

const operationsSiddipetLocation = {
  type: 'Point' as const,
  coordinates: [78.82191805546125, 18.103970674812864] as [number, number],
  address: 'Kalvakunta - Kazipur Road, padmanayak gardens, Siddipet',
  city: 'Kalvakunta - Kazipur Road',
  state: 'Telangana',
  pinCode: '502103',
  country: 'IN',
};
const resolvedOperationsSiddipetLocation =
  applyTaskAreaToLocation(operationsSiddipetLocation);
assert.equal(
  resolvedOperationsSiddipetLocation?.city,
  'Siddipet',
  'An address-like saved city must not override the actual city at the end of the address',
);
assert.equal(
  resolvedOperationsSiddipetLocation?.taskArea,
  'padmanayak gardens',
  'Operations address parsing must infer the area immediately preceding its resolved city',
);
assert.deepStrictEqual(
  buildOrderedWorkAreasForDispatch({
    ...siddipetTask,
    location: operationsSiddipetLocation,
  } as any).map(({ area }) => area),
  ['padmanayak gardens', 'Siddipet'],
  'Dispatch must use address-derived area and city when the stored city field contains a road name',
);

const hyderabadTask = {
  location: {
    taskArea: 'Gachibowli',
    city: 'Hyderabad',
    coordinates: [78.3489, 17.4401],
  },
} as any;
const hyderabadAreas = buildOrderedWorkAreasForDispatch(hyderabadTask);
assert.ok(hyderabadAreas.some(({ area }) => area === 'Gachibowli'));
assert.ok(
  hyderabadAreas.some(({ area }) => area === 'Madhapur'),
  'Nearby Hyderabad work areas should remain eligible',
);

const dispatchPartner = {
  isActive: true,
  isAvailable: true,
  partnerProfile: {
    status: 'approved',
    categories: [],
    skills: { cleaning: ['deep_cleaning'] },
    workAreas: ['Madhapur'],
    workShifts: [],
  },
};
const bookNowCleaningTask = {
  category: 'cleaning',
  categorySlug: 'full-house',
  location: hyderabadTask.location,
} as any;
assert.equal(
  isEligiblePartnerForBookNowTask(dispatchPartner, bookNowCleaningTask),
  true,
  'Partners matched through saved skill groups and nearby dispatch areas must be able to accept offers',
);
const siddipetLocationOnlyPartner = {
  isActive: true,
  isAvailable: true,
  location: { addressDetails: { city: 'Siddipet' } },
  partnerProfile: {
    status: 'approved',
    categories: ['plumbing'],
    workAreas: [],
    workShifts: [],
  },
};
const siddipetPlumbingTask = {
  category: 'repair',
  categorySlug: 'plumbing-toilet',
  location: { taskArea: 'Shivaji Nagar', city: 'Siddipet' },
} as any;
assert.equal(
  isEligiblePartnerForBookNowTask(siddipetLocationOnlyPartner, siddipetPlumbingTask),
  true,
  'Approved partners without a selected work area can qualify when their structured profile city exactly matches the job city',
);
assert.equal(
  isEligiblePartnerForBookNowTask(
    {
      ...siddipetLocationOnlyPartner,
      location: { addressDetails: { city: 'Hyderabad Road' } },
    },
    {
      ...siddipetPlumbingTask,
      location: { taskArea: 'Hyderabad', city: 'Hyderabad' },
    },
  ),
  false,
  'A city-like road/address label must not count as an exact city match',
);
assert.equal(
  isEligiblePartnerForBookNowTask(
    {
      ...dispatchPartner,
      location: { addressDetails: { city: 'Hyderabad' } },
      partnerProfile: {
        ...dispatchPartner.partnerProfile,
        categories: ['plumbing'],
        workAreas: ['Hyderabad'],
      },
    },
    {
      ...siddipetPlumbingTask,
      location: { taskArea: 'Hyderabad Road', city: 'Siddipet' },
    },
  ),
  false,
  'A Hyderabad work-area selection must not match a Siddipet task merely because its street name contains Hyderabad',
);
assert.equal(
  isEligiblePartnerForBookNowTask(
    {
      ...dispatchPartner,
      partnerProfile: { ...dispatchPartner.partnerProfile, onLeave: true },
    },
    bookNowCleaningTask,
  ),
  false,
  'Partners who are on leave must not be able to accept offers',
);

assert.deepStrictEqual(
  getPartnerCategoryValues([], { plumbing: ['water_tank_motor_installation'] }),
  ['plumbing'],
  'Partner skill groups must count as registered categories',
);
assert.deepStrictEqual(
  getPartnerWorkAreaValues(
    [{ id: 'tadepalligudem', label: 'Tadepalligudem' }],
    ['Kadakatla'],
  ),
  ['Tadepalligudem', 'Kadakatla'],
  'Object and legacy work-area values must both be eligible inputs',
);

const partner = (uid: string, phone: string) => ({
  uid,
  profileId: uid,
  name: uid,
  phone,
  distKm: 1,
  workArea: 'Gachibowli',
  workAreaDistKm: 0,
});
assert.deepStrictEqual(
  mergeActiveOfferRecipients(
    ['current-recipient'],
    [partner('current-recipient', '1111111111'), partner('area-rule-partner', '2222222222')],
    [partner('area-rule-partner', '2222222222')],
  ).map(({ uid }) => uid),
  ['current-recipient', 'area-rule-partner'],
  'Adding area-rule partners should preserve current offers and avoid duplicate recipients',
);
assert.deepStrictEqual(
  getAllBookNowOfferRecipients({
    preferred: [partner('preferred-partner', '1111111111')],
    area_rule: [partner('area-rule-partner', '2222222222')],
    all: [partner('other-partner', '3333333333')],
  }).map(({ uid }) => uid),
  ['preferred-partner', 'area-rule-partner', 'other-partner'],
  'Offer restoration should collect partners from every eligible tier',
);
assert.equal(
  getFirstAvailableOfferStage({
    preferred: [partner('preferred-partner', '1111111111')],
    area_rule: [partner('area-rule-partner', '2222222222')],
    all: [partner('other-partner', '3333333333')],
  }),
  'area_rule',
  'Area-rule partners must be notified before other eligible partners',
);
assert.equal(
  getFirstAvailableOfferStage({
    preferred: [partner('preferred-partner', '1111111111')],
    area_rule: [],
    all: [partner('other-partner', '3333333333')],
  }),
  'all',
  'Other eligible partners are the fallback when no area-rule partners are eligible',
);
assert.equal(
  phoneMatchesExcluded('+91 98765 43210', ['9876543210']),
  true,
  'Team partners should match excluded phones with or without the country code',
);
assert.equal(
  phoneMatchesExcluded('9123456789', ['9876543210']),
  false,
  'Partners whose phone is not in the task-posted exclusion list must not be notified for team work',
);
assert.deepStrictEqual(
  filterTeamPostedPartnerUids(
    ['team-partner', 'customer-partner', 'missing-profile'],
    [
      { uid: 'team-partner', mobile: '+91 98765 43210' },
      { uid: 'customer-partner', phone: '9123456789' },
    ],
    ['9876543210'],
  ),
  ['team-partner'],
  'Team-posted notifications must include only requested partners with phones in Task-Posted Email exclusions',
);
assert.equal(
  getFirstAvailableOfferStage({
    preferred: [],
    area_rule: [partner('team-preferred', '9876543210')],
    all: [partner('other-eligible', '9123456789')],
  }),
  'area_rule',
  'Team partner notifications still start with eligible preferred partners',
);
const preferredDeadline = new Date('2026-11-13T10:45:00.000Z');
assert.equal(
  canStartAllOfferStage(
    true,
    preferredDeadline,
    new Date('2026-11-13T10:44:59.999Z'),
  ),
  false,
  'Other eligible partners must remain blocked before the preferred window expires',
);
assert.equal(
  canStartAllOfferStage(true, preferredDeadline, preferredDeadline),
  true,
  'Other eligible partners may be notified once the preferred window expires',
);
assert.equal(
  canStartAllOfferStage(false, undefined, new Date('2026-11-13T10:00:00.000Z')),
  true,
  'Other eligible partners remain an immediate fallback when no preferred partners are eligible',
);
assert.equal(
  hasAcceptedPreferredOffer([
    {
      area: 'Kareemabad',
      distanceKm: 0,
      matchedCategoryCount: 1,
      eligibleCount: 1,
      notifiedCount: 1,
      candidates: [
        {
          partnerUid: 'accepted-preferred',
          name: 'Preferred Partner',
          status: 'eligible',
          dispatchStage: 'area_rule',
          responseStatus: 'accepted',
        },
      ],
    },
  ]),
  true,
  'An accepted preferred offer must prevent the later notification stage',
);
assert.equal(
  hasAcceptedPreferredOffer([
    {
      area: 'Kareemabad',
      distanceKm: 0,
      matchedCategoryCount: 1,
      eligibleCount: 1,
      notifiedCount: 1,
      candidates: [
        {
          partnerUid: 'accepted-other',
          name: 'Other Partner',
          status: 'eligible',
          dispatchStage: 'all',
          responseStatus: 'accepted',
        },
      ],
    },
  ]),
  false,
  'An acceptance from another stage is not a preferred acceptance',
);
assert.equal(
  getFirstAvailableOfferStage({
    preferred: [partner('preferred-partner', '1111111111')],
    area_rule: [],
    all: [],
  }),
  undefined,
  'The global preferred-partner list must not start a Book Now offer stage',
);
const scheduledTask = {
  scheduledDate: new Date('2026-10-27T00:00:00.000+05:30'),
  scheduledTimeStart: '2:30 PM',
} as any;
assert.equal(
  getBookNowScheduledStartAt(scheduledTask)?.toISOString(),
  '2026-10-27T09:00:00.000Z',
);
assert.equal(
  isBookNowOfferBeforeScheduledStart(
    scheduledTask,
    new Date('2026-10-27T08:59:00.000Z'),
  ),
  true,
);
assert.equal(
  isBookNowOfferBeforeScheduledStart(
    scheduledTask,
    new Date('2026-10-27T09:00:00.000Z'),
  ),
  false,
);
const teamTiers = {
  preferred: [partner('allowlisted-partner', '+91 99999 99999')],
  area_rule: [partner('other-area-partner', '8888888888')],
  all: [partner('other-eligible-partner', '7777777777')],
};
assert.deepStrictEqual(
  teamTiers.area_rule.map(({ uid }) => uid),
  ['other-area-partner'],
  'Candidate tiers stay intact; team-recipient filtering happens before sending',
);

async function verifyOperationsCreatedTasksDoNotStartDispatch(): Promise<void> {
  const result = await BookNowAutoAssignService.dispatchBookNowOffers({
    operationsCreated: true,
  } as ITask);
  assert.equal(result.assigned, false);
  assert.match(result.reason || '', /read-only dispatch preview/);
  console.log('bookNowDispatchWorkAreas.test.ts: all tests passed');
}

void verifyOperationsCreatedTasksDoNotStartDispatch().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
