import assert from 'node:assert/strict';
import {
  buildQcOrderAssignmentSnapshotFilter,
  buildQcOrderUnassignmentFields,
  isQcOrderPastPickupOrHandover,
  qcFulfillmentStatusAfterPartnerAcceptance,
  qcFulfillmentStatusAfterPartnerAssignment,
} from '../utils/qcOrderTaskAdapter';

const now = new Date('2026-12-03T10:00:00.000Z');
const update = buildQcOrderUnassignmentFields(
  {
    partnerId: 'profile-1',
    partnerUid: 'partner-1',
    partnerName: 'Partner One',
    assigneeId: 'profile-1',
    assigneeUid: 'partner-1',
    assigneeName: 'Partner One',
    assignedHelperName: 'Partner One',
    assignedToName: 'Partner One',
    assignedTo: { userId: 'partner-1', profileId: 'profile-1', name: 'Partner One' },
    assignedAt: new Date('2026-12-03T09:00:00.000Z'),
    partnerAcceptedAt: new Date('2026-12-03T09:01:00.000Z'),
    assignmentStatus: 'assigned',
    status: 'assigned',
    confirmed: true,
    assignmentAttempts: [
      {
        attempt: 1,
        partnerId: 'profile-1',
        partnerUid: 'partner-1',
        partnerName: 'Partner One',
        status: 'accepted',
      },
    ],
  },
  'Admin reassignment',
  now,
  'admin-1',
);

for (const field of [
  'partnerId',
  'partnerUid',
  'partnerName',
  'partnerPhone',
  'assigneeId',
  'assigneeUid',
  'assigneeName',
  'assignedHelperName',
  'assignedToName',
  'assignedTo',
  'assignedAt',
  'partnerAcceptedAt',
  'confirmedAt',
  'confirmed_at',
]) {
  assert.equal(update[field], null, `${field} should be cleared`);
}

assert.equal(update.confirmed, false);
assert.equal(update.assignmentStatus, 'pending');
assert.equal(update.status, 'open');
assert.equal(update.fulfillmentStatus, 'PENDING_ACCEPT');
assert.deepEqual(update.assignmentAttempts[0], {
  attempt: 1,
  partnerId: 'profile-1',
  partnerUid: 'partner-1',
  partnerName: 'Partner One',
  status: 'unassigned',
  cancelledAt: now,
  cancellationReason: 'Admin reassignment',
  cancelledByUid: 'admin-1',
});

const alreadyUnassigned = buildQcOrderUnassignmentFields(
  { status: 'open', assignmentAttempts: [] },
  'Unassigned by admin',
  now,
);
assert.deepEqual(alreadyUnassigned.assignmentAttempts, []);

assert.equal(
  isQcOrderPastPickupOrHandover({
    status: 'assigned',
    fulfillmentStatus: 'ACCEPTED',
    partnerAcceptedAt: now,
  }),
  false,
);
assert.equal(
  isQcOrderPastPickupOrHandover({
    status: 'CONFIRMED',
    fulfillmentStatus: 'READY',
  }),
  false,
);
assert.equal(
  isQcOrderPastPickupOrHandover({
    status: 'CONFIRMED',
    fulfillmentStatus: 'HANDED_OVER',
  }),
  true,
);
assert.equal(
  isQcOrderPastPickupOrHandover({
    fulfillmentEvents: [{ action: 'PICKED_UP', at: now }],
  }),
  true,
);
assert.equal(
  isQcOrderPastPickupOrHandover({
    status: 'CONFIRMED',
    fulfillmentStatus: 'READY',
    onTheWayAt: now,
  }),
  true,
);
assert.equal(
  buildQcOrderUnassignmentFields(
    { status: 'assigned', fulfillmentStatus: 'READY', partnerId: 'profile-1' },
    'Support release',
    now,
  ).fulfillmentStatus,
  'READY',
);
assert.equal(
  buildQcOrderUnassignmentFields(
    {
      status: 'assigned',
      fulfillmentStatus: 'ACCEPTED',
      partnerId: 'profile-1',
      partnerAcceptedAt: now,
    },
    'Support release',
    now,
  ).fulfillmentStatus,
  'PENDING_ACCEPT',
);
assert.equal(qcFulfillmentStatusAfterPartnerAssignment({ fulfillmentStatus: 'READY' }), 'READY');
assert.equal(qcFulfillmentStatusAfterPartnerAssignment({ fulfillmentStatus: 'ACCEPTED' }), 'PENDING_ACCEPT');
assert.equal(qcFulfillmentStatusAfterPartnerAcceptance('PREPARING'), 'PREPARING');
assert.equal(qcFulfillmentStatusAfterPartnerAcceptance('PENDING_ACCEPT'), 'ACCEPTED');

const assignmentSnapshotFilter = buildQcOrderAssignmentSnapshotFilter({
  _id: 'order-1',
  status: 'assigned',
  assignmentStatus: 'assigned',
  updatedAt: now,
  assignedTo: { userId: 'partner-1', profileId: 'profile-1' },
  fulfillmentEvents: [{ action: 'PICKED_UP', at: now }],
});
assert.equal(assignmentSnapshotFilter._id, 'order-1');
assert.equal(assignmentSnapshotFilter['assignedTo.userId'], 'partner-1');
assert.equal(assignmentSnapshotFilter['assignedTo.profileId'], 'profile-1');
assert.deepEqual(assignmentSnapshotFilter.fulfillmentEvents, [
  { action: 'PICKED_UP', at: now },
]);
assert.deepEqual(assignmentSnapshotFilter.partnerUid, { $exists: false });
