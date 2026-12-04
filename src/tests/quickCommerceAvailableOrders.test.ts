import assert from 'node:assert/strict';
import {
  availableQcOrderFilter,
  isQcOrderAvailableForAssignment,
  isQcOrderAvailableForReassignment,
  isTerminalQcOrder,
  unassignedQcOrderFilter,
} from '../utils/qcOrderTaskAdapter';

const filter = unassignedQcOrderFilter();

const emptyAssignmentFilter = { $in: [null, ''] };
assert.deepEqual(filter.partnerId, emptyAssignmentFilter);
assert.deepEqual(filter.assigneeId, emptyAssignmentFilter);
assert.deepEqual(filter.partnerUid, emptyAssignmentFilter);
assert.deepEqual(filter.assigneeUid, emptyAssignmentFilter);
assert.deepEqual(filter['assignedTo.userId'], emptyAssignmentFilter);
assert.deepEqual(filter['assignedTo.profileId'], emptyAssignmentFilter);
assert.deepEqual(filter.assignmentStatus, { $in: ['pending', 'PENDING', '', null] });

const availableFilter = availableQcOrderFilter();
assert.deepEqual(availableFilter.status, {
  $in: ['PAID', 'PLACED', 'CONFIRMED', 'PENDING_ACCEPT', 'ACCEPTED', 'OPEN', 'open'],
});
assert.ok(
  (availableFilter.fulfillmentStatus as { $not: RegExp }).$not.test('REJECTED'),
);
assert.ok(
  (availableFilter.fulfillmentStatus as { $not: RegExp }).$not.test('HANDED_OVER'),
);
assert.ok(
  !(availableFilter.fulfillmentStatus as { $not: RegExp }).$not.test('PENDING_ACCEPT'),
);

assert.equal(
  isQcOrderAvailableForAssignment({
    status: 'OPEN',
    assignmentStatus: 'pending',
    fulfillmentStatus: 'PENDING_ACCEPT',
  }),
  true,
);
assert.equal(
  isQcOrderAvailableForAssignment({
    status: 'OPEN',
    assignmentStatus: 'pending',
    fulfillmentStatus: 'COMPLETED',
  }),
  false,
);
assert.equal(
  isQcOrderAvailableForAssignment({
    status: 'OPEN',
    assignmentStatus: 'pending',
    fulfillmentStatus: 'HANDED_OVER',
  }),
  false,
);
assert.equal(
  isQcOrderAvailableForReassignment({
    status: 'ASSIGNED',
    assignmentStatus: 'assigned',
    partnerUid: 'current-partner',
    fulfillmentStatus: 'REJECTED',
  }),
  false,
);
assert.equal(isTerminalQcOrder({ status: 'delivered' }), true);
assert.equal(isTerminalQcOrder({ fulfillmentStatus: 'cancelled' }), true);
